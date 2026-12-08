import assert from 'node:assert/strict';
import { hexlify, id, toUtf8Bytes, verifyMessage } from 'ethers';
import { now, requestId, units } from '../src/chain.mjs';

const RESERVED = 1n;
const PAID = 2n;

function matchesOrder(payment, order, status) {
  return payment.status === status && payment.agent === order.agent &&
    payment.merchant === order.merchant && payment.amount === units(order.amount);
}

function receiptMessage(order, hash) {
  return JSON.stringify([
    order.chainId, order.contract, order.id, order.agent, order.merchant,
    order.amount, order.digest, hash
  ]);
}

async function deliver(lab, order, payload) {
  assert(matchesOrder(await lab.credit.payments(order.id), order, PAID));
  const events = await lab.credit.queryFilter(lab.credit.filters.PaymentSettled(order.id));
  assert.equal(events.length, 1);
  const hash = events[0].transactionHash;
  const signature = await lab.rpc.request({
    method: 'eth_sign',
    params: [order.merchant, hexlify(toUtf8Bytes(receiptMessage(order, hash)))]
  });
  return { payload, hash, signature };
}

async function verify(lab, order, response) {
  if (id(response.payload) !== order.digest) return 'dispute-data';
  if (!response.signature) return 'dispute-receipt';

  let signer;
  try {
    signer = verifyMessage(receiptMessage(order, response.hash), response.signature);
  } catch {
    return 'dispute-receipt';
  }
  if (signer !== order.merchant) return 'dispute-receipt';
  if (!matchesOrder(await lab.credit.payments(order.id), order, PAID)) return 'dispute-payment';

  const receipt = await lab.provider.getTransactionReceipt(response.hash);
  if (!receipt || receipt.status !== 1 || receipt.to !== order.contract) return 'dispute-payment';
  const events = await lab.credit.queryFilter(
    lab.credit.filters.PaymentSettled(order.id), receipt.blockNumber, receipt.blockNumber
  );
  const transfers = await lab.token.queryFilter(
    lab.token.filters.Transfer(order.contract, order.merchant), receipt.blockNumber, receipt.blockNumber
  );
  const amount = units(order.amount);
  const settled = events.some(e => e.transactionHash === response.hash && e.args.amount === amount);
  const transferred = transfers.some(e => e.transactionHash === response.hash && e.args.value === amount);
  return settled && transferred ? 'verified' : 'dispute-payment';
}

class ReplyLost extends Error {}

// The local transport can lose the reply to an operation that executed on the chain.
async function confirm(operation, { loseReply, strategy, readState, trace }) {
  try {
    assert((await operation()).success);
    if (loseReply) throw new ReplyLost();
    return true;
  } catch (error) {
    if (!(error instanceof ReplyLost)) throw error;
    trace.push('reply-lost');
  }
  if (strategy === 'once') return false;
  if (strategy === 'retry') {
    trace.push('retry-original-id');
    assert.equal((await operation()).success, false);
  }
  trace.push('read-original-order');
  return readState();
}

async function runTrial({ lab, reset, checkedState, recorder, options }, strategy, scenario, trial) {
  const { credit, actors, addresses } = lab;
  await reset();
  const receipts = [];
  const trace = [];
  const send = recorder(receipts);
  const deadline = await now(lab) + 600;
  const payload = JSON.stringify({ symbol: 'DEMO', price: 100 + trial, trial });
  const amount = scenario === 5 ? 500 : trial * 100;
  const order = {
    chainId: Number((await lab.provider.getNetwork()).chainId),
    contract: lab.creditAddress, id: requestId('S' + scenario + '-' + trial),
    merchant: addresses.merchant, agent: addresses.agentA, amount, digest: id(payload)
  };
  const reserve = (agent = 'agentA', key = order.id, nonce) => send(
    'reserve', credit.connect(actors[agent]).reserve(
      key, order.merchant, units(amount), deadline, { ...options, nonce }
    )
  );
  const settle = () => send('settle', credit.connect(actors.bank).settle(order.id, options));
  const readOriginal = async status => matchesOrder(await credit.payments(order.id), order, status);

  let fault = 'none';
  let reservationConfirmed = true;
  switch (scenario) {
    case 5: {
      // A clean shared account represents a single task budget in this fixture.
      fault = 'shared-cap';
      const other = requestId(order.id + 'B');
      const [a, b] = await Promise.all([reserve(), reserve('agentB', other)]);
      assert.equal(Number(a.success) + Number(b.success), 1);
      if (b.success) {
        order.id = other;
        order.agent = addresses.agentB;
      }
      break;
    }
    case 10: {
      fault = 'concurrent-duplicates';
      const nonce = await actors.agentA.getNonce();
      const attempts = await Promise.all(
        Array.from({ length: 5 }, (_, i) => reserve('agentA', order.id, nonce + i))
      );
      assert.equal(attempts.filter(r => r.success).length, 1);
      break;
    }
    default:
      if (scenario === 2) fault = 'reservation-reply-lost';
      reservationConfirmed = await confirm(reserve, {
        loseReply: scenario === 2, strategy, trace, readState: () => readOriginal(RESERVED)
      });
  }

  if (scenario === 4) {
    fault = 'duplicate-request';
    assert.equal((await reserve()).success, false);
  }
  if (scenario === 6) {
    fault = 'revoke-in-flight';
    assert((await send('revoke', credit.revokeAgent(order.agent, options))).success);
    assert.equal((await reserve('agentA', requestId(order.id + 'new'))).success, false);
  }

  if (scenario === 7) {
    fault = 'disconnect-before-settlement';
    trace.push('client-disconnected');
    assert(await readOriginal(RESERVED));
    await lab.rpc.request({ method: 'evm_increaseTime', params: [30] });
    await lab.rpc.request({ method: 'evm_mine', params: [] });
    trace.push('settlement-delayed-30s');
  }
  if (scenario === 3) fault = 'timeout-after-payment';
  const settlementConfirmed = await confirm(settle, {
    loseReply: scenario === 3 || scenario === 7, strategy, trace,
    readState: () => readOriginal(PAID)
  });

  const response = await deliver(lab, order, payload);
  if (scenario === 8) {
    fault = trial === 1 ? 'partial-data' : 'altered-data';
    response.payload = trial === 1 ? payload.slice(0, 8) : payload.replace('DEMO', 'FAKE');
  }
  if (scenario === 9) {
    fault = trial === 1 ? 'missing-receipt' : 'invalid-receipt';
    response.signature = trial === 1 ? null : '0xdead';
  }
  const visible = reservationConfirmed && settlementConfirmed;
  const outcome = visible ? await verify(lab, order, response) : 'unconfirmed';
  let expected = 'verified';
  if (strategy === 'once' && [2, 3, 7].includes(scenario)) expected = 'unconfirmed';
  if (scenario === 8) expected = 'dispute-data';
  if (scenario === 9) expected = 'dispute-receipt';
  assert.equal(outcome, expected);

  const state = await checkedState();
  assert.equal(units(state.balances.merchant), units(amount));
  assert.equal(units(state.account.totalDebt), units(amount));
  assert.equal(units(state.account.totalReserved), 0n);
  assert.equal(state.payments.length, 1);
  assert.equal(state.events.filter(e => e.name === 'PaymentSettled').length, 1);
  assert.equal((await credit.agents(order.agent)).debt, units(amount));
  return {
    scenario: 'S' + scenario, trial, strategy, fault, outcome, trace, order,
    response: visible ? response : null, merchantReceived: state.balances.merchant,
    debt: state.account.totalDebt, receipts
  };
}

export async function runDelivery(labContext) {
  const results = [];
  for (const strategy of ['once', 'retry', 'reconcile']) {
    for (let scenario = 1; scenario <= 10; scenario++) {
      for (let trial = 1; trial <= 3; trial++) {
        results.push(await runTrial(labContext, strategy, scenario, trial));
      }
    }
  }
  return results;
}
