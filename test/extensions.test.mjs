import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { after, test } from 'node:test';
import { bootstrap, createLab, explain, mined, money, now, requestId, signDelegation, snapshot, units } from '../src/chain.mjs';

const evidence = {};
after(async () => {
  if (process.env.CREDIT_EXTENSION_EVIDENCE) {
    await writeFile(process.env.CREDIT_EXTENSION_EVIDENCE, JSON.stringify(evidence, null, 2) + '\n');
  }
});

async function withLab(run) {
  const lab = await createLab();
  try { await bootstrap(lab); await run(lab); }
  finally { await lab.close(); }
}

async function rejects(promise, reason) {
  await assert.rejects(promise, error => explain(error) === reason);
}

async function reserve(lab, agent, id, amount) {
  return mined(lab.credit.connect(lab.actors[agent]).reserve(
    requestId(id), lab.addresses.merchant, units(amount), await now(lab) + 300
  ));
}

test('Safe-inspired daily reservation budget survives cancellation and resets at UTC midnight', async () => {
  await withLab(async lab => {
    const { credit, addresses } = lab;
    const { agentA, agentB } = addresses;
    const initial = await now(lab);
    await mined(credit.configureAgent(agentA, units(600), units(500), initial + 172800));
    await mined(credit.setDailyLimit(agentA, units(300)));
    await reserve(lab, 'agentA', 'today', 200);
    await rejects(reserve(lab, 'agentA', 'above-cap', 150), 'Agent daily limit exceeded');
    await mined(credit.cancel(requestId('today')));
    await rejects(reserve(lab, 'agentA', 'above-cap', 150), 'Agent daily limit exceeded');
    const today = await credit.dailyUsage(agentA);
    assert.equal(today.used, units(200));
    assert.equal(await credit.totalReserved(), 0n);
    await reserve(lab, 'agentB', 'separate-agent', 150);
    assert.equal((await credit.dailyUsage(agentB)).used, units(150));

    const beforeMidnight = await now(lab);
    const secondsToTomorrow = 86400 - beforeMidnight % 86400 + 5;
    await lab.rpc.request({ method: 'evm_increaseTime', params: [secondsToTomorrow] });
    await lab.rpc.request({ method: 'evm_mine', params: [] });
    assert.equal((await credit.dailyUsage(agentA)).used, 0n);
    await reserve(lab, 'agentA', 'above-cap', 150);
    const tomorrow = await credit.dailyUsage(agentA);
    assert.equal(tomorrow.used, units(150));
    assert.ok(Object.values((await snapshot(lab)).invariants).every(Boolean));
    evidence.safe = {
      dailyLimit: money(today.limit),
      firstAccepted: 200,
      secondRequested: 150,
      sameDayDecision: 'rejected',
      usedAfterCancellation: money(today.used),
      otherAgentDecision: 'approved',
      nextDayDecision: 'approved',
      nextDayUsed: money(tomorrow.used)
    };
  });
});

test('Aave-inspired signed delegation can be relayed once and a revoke invalidates an unused grant', async () => {
  await withLab(async lab => {
    const { credit, actors, addresses } = lab;
    const relayed = credit.connect(actors.outsider);
    const timestamp = await now(lab);
    const unsigned = [units(250), units(150), timestamp + 3600, timestamp + 600];
    const permit = await signDelegation(lab, 'agentA', ...unsigned);
    const receipt = await mined(relayed.configureAgentWithSig(...permit));
    assert.equal(receipt.from, addresses.outsider);
    const grant = await credit.agents(addresses.agentA);
    assert.equal(grant.sublimit, units(250));
    assert.equal(grant.perPayment, units(150));
    assert.equal(grant.active, true);
    await reserve(lab, 'agentA', 'permitted', 150);
    await rejects(reserve(lab, 'agentA', 'above-signed-cap', 151), 'Per-payment limit');
    await rejects(relayed.configureAgentWithSig(...permit), 'Invalid delegation nonce');

    const unused = await signDelegation(lab, 'agentA', ...unsigned);
    const modified = [...unused];
    modified[2] = units(175);
    await rejects(relayed.configureAgentWithSig(...modified), 'Invalid Human signature');
    await mined(credit.revokeAgent(addresses.agentA));
    await rejects(relayed.configureAgentWithSig(...unused), 'Invalid delegation nonce');
    const finalGrant = await credit.agents(addresses.agentA);
    assert.equal(finalGrant.active, false);
    assert.ok(Object.values((await snapshot(lab)).invariants).every(Boolean));
    evidence.aave = {
      relayer: 'third-party test account',
      agentLimit: money(grant.sublimit),
      perPayment: money(grant.perPayment),
      validGrant: 'accepted',
      repeatedGrant: 'rejected',
      changedTerms: 'rejected',
      unusedGrantAfterRevocation: 'rejected',
      agentActiveAfterRevocation: finalGrant.active
    };
  });
});

test('Stripe-inspired request retry returns the same invoice after the first response is lost', async () => {
  const { handleRequest, closeLab } = await import('../src/server.mjs');
  const origin = 'http://127.0.0.1:' + (process.env.PORT || '4173');
  async function post(body, key, { loseResponse = false } = {}) {
    const request = Readable.from([JSON.stringify(body)]);
    request.method = 'POST';
    request.url = '/api/action';
    request.headers = {
      host: new URL(origin).host, origin, 'content-type': 'application/json', 'idempotency-key': key
    };
    let status, response;
    await handleRequest(request, {
      writeHead(value) { status = value; },
      end(data) { if (!loseResponse) response = JSON.parse(data); }
    });
    if (loseResponse) return;
    return { status, response };
  }

  try {
    for (const body of [
      { action: 'deposit', amount: '1000' }, { action: 'fund', amount: '2000' },
      { action: 'issue', amount: '800' }, { action: 'merchant', allowed: true },
      { action: 'authorize-signed', agent: 'agentA', sublimit: '600', perPayment: '500' },
      { action: 'daily-limit', agent: 'agentA', limit: '300' }
    ]) {
      const reply = await post(body);
      assert.equal(reply.status, 200, JSON.stringify(reply.response));
    }
    const purchase = { action: 'reserve', agent: 'agentA', amount: '100' };
    const key = 'one-purchase';
    assert.equal(await post(purchase, key, { loseResponse: true }), undefined);
    const retry = await post(purchase, key);
    assert.equal(retry.status, 200);
    assert.equal(retry.response.operation.replayed, true);
    assert.equal(retry.response.operation.paymentId, requestId(key));
    assert.equal(retry.response.payments.length, 1);
    assert.equal(retry.response.account.totalReserved, '100.0');
    assert.equal(retry.response.agents[0].dailyUsed, '100.0');
    const conflict = await post({ ...purchase, amount: '110' }, key);
    assert.equal(conflict.status, 409);
    const payment = await post({ action: 'settle', id: retry.response.operation.paymentId });
    assert.equal(payment.status, 200);
    const final = await post(purchase, key);
    assert.equal(final.status, 200);
    assert.equal(final.response.payments[0].status, 'paid');
    assert.equal(final.response.payments.length, 1);
    assert.equal(final.response.account.totalReserved, '0.0');
    assert.equal(final.response.account.totalDebt, '100.0');
    assert.equal(final.response.balances.merchant, '100.0');
    assert.equal(final.response.events.filter(({ name }) => name === 'PaymentReserved').length, 1);
    assert.equal(final.response.events.filter(({ name }) => name === 'PaymentSettled').length, 1);
    assert.ok(Object.values(final.response.invariants).every(Boolean));
    evidence.stripe = {
      firstResponse: 'discarded by the test caller',
      retryHttpStatus: retry.status,
      reusedOriginalInvoice: retry.response.operation.replayed,
      reservationEvents: final.response.events.filter(({ name }) => name === 'PaymentReserved').length,
      conflictHttpStatus: conflict.status,
      settlementEvents: final.response.events.filter(({ name }) => name === 'PaymentSettled').length,
      merchantReceived: final.response.balances.merchant,
      humanDebt: final.response.account.totalDebt
    };
  } finally {
    await closeLab();
  }
});
