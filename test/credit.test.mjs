import { before, after, beforeEach, afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createLab, bootstrap, units, mined, requestId, now, snapshot, explain } from '../src/chain.mjs';

import { record } from '../experiments/evidence.mjs';

let lab, saved;
before(async () => { lab = await createLab(); await bootstrap(lab); saved = await lab.rpc.request({ method:'evm_snapshot', params:[] }); });
beforeEach(async () => { await lab.rpc.request({ method:'evm_revert', params:[saved] }); saved = await lab.rpc.request({ method:'evm_snapshot', params:[] }); });
afterEach(async () => {
  const s = await snapshot(lab);
  for (const [name, value] of Object.entries(s.invariants)) assert.equal(value, true, name);
  const balances = await Promise.all([...Object.values(lab.addresses), lab.creditAddress].map(a => lab.token.balanceOf(a)));
  assert.equal(balances.reduce((a,b)=>a+b,0n), units(20000), 'test-token asset conservation');
});
after(async () => { await lab.close(); });

async function reserve(label, amount = 100, who = 'agentA', ttl = 600) {
  const id = requestId(label);
  await mined(lab.credit.connect(lab.actors[who]).reserve(id, lab.addresses.merchant, units(amount), await now(lab) + ttl));
  return id;
}
async function rejected(promise, reason) {
  await assert.rejects(promise, e => { assert.match(explain(e), new RegExp(reason)); return true; });
}

test('full lifecycle keeps collateral separate, moves Bank funds, attributes debt and releases collateral', async () => {
  const id = await reserve('lifecycle', 200);
  assert.equal(await lab.credit.totalReserved(), units(200));
  await mined(lab.credit.connect(lab.actors.bank).settle(id));
  assert.equal(await lab.token.balanceOf(lab.addresses.merchant), units(200));
  assert.equal(await lab.credit.collateral(), units(1000));
  assert.equal(await lab.credit.liquidity(), units(1800));
  assert.equal((await lab.credit.agents(lab.addresses.agentA)).debt, units(200));
  await mined(lab.credit.repay(id, units(200)));
  await mined(lab.credit.closeAndWithdraw());
  assert.equal(await lab.credit.creditLimit(), 0n);
  assert.equal(await lab.token.balanceOf(lab.addresses.human), units(9800));
  assert.equal(await lab.credit.liquidity(), units(2000));
});

test('concurrent Agents cannot reserve 500 + 500 against a shared 800', async () => {
  const deadline = await now(lab) + 600;
  const attempts = ['agentA','agentB'].map((who, i) => mined(lab.credit.connect(lab.actors[who]).reserve(
    requestId(`parallel-${i}`), lab.addresses.merchant, units(500), deadline, { gasLimit:500000 }
  )));
  const result = await Promise.allSettled(attempts);
  assert.equal(result.filter(x=>x.status==='fulfilled').length, 1);
  assert.equal(result.filter(x=>x.status==='rejected').length, 1);
  assert.equal(await lab.credit.totalReserved(), units(500));
  const receipts = result.map((attempt, i) => {
    const receipt = attempt.status === 'fulfilled' ? attempt.value : attempt.reason.receipt;
    assert.ok(receipt, 'both concurrent submissions produced transaction receipts');
    return { agent: ['agentA', 'agentB'][i], block: receipt.blockNumber, index: receipt.index,
      accepted: receipt.status === 1, hash: receipt.hash };
  }).sort((a, b) => a.block - b.block || a.index - b.index);
  await record(lab, 'Concurrent submissions', { receipts });
});

test('Agent requests cannot exceed its sublimit or per-payment limit', async () => {
  await rejected(reserve('too-large', 501), 'Per-payment limit');
  await reserve('first', 400);
  await rejected(reserve('second', 300), 'Agent sublimit exceeded');
});

test('request replay and duplicate settlement do not create duplicate advances', async () => {
  const id = await reserve('unique', 100);
  await rejected(reserve('unique', 100), 'Request ID already used');
  await mined(lab.credit.connect(lab.actors.bank).settle(id));
  await rejected(mined(lab.credit.connect(lab.actors.bank).settle(id)), 'Payment not reserved');
  assert.equal(await lab.token.balanceOf(lab.addresses.merchant), units(100));
  assert.equal(await lab.credit.totalDebt(), units(100));
  await record(lab, 'Repeat request and settlement');
});

test('revocation rejects new authorization, preserves attribution and repayment does not reactivate', async () => {
  const id = await reserve('old-debt', 200);
  await mined(lab.credit.connect(lab.actors.bank).settle(id));
  await mined(lab.credit.revokeAgent(lab.addresses.agentA));
  await rejected(reserve('new-after-revoke', 20), 'Agent inactive or expired');
  assert.equal((await lab.credit.agents(lab.addresses.agentA)).debt, units(200));
  await record(lab, 'Paid invoice after revocation');
  await mined(lab.credit.repay(id, units(200)));
  assert.equal((await lab.credit.agents(lab.addresses.agentA)).active, false);
  assert.equal((await lab.credit.payments(id)).repaid, units(200));
  await record(lab, 'Human repays revoked agent invoice');
});

test('a reservation authorized before revocation can settle, or be cancelled before payment', async () => {
  const one = await reserve('pending-one', 100);
  const two = await reserve('pending-two', 100);
  await mined(lab.credit.revokeAgent(lab.addresses.agentA));
  await mined(lab.credit.connect(lab.actors.bank).settle(one));
  await mined(lab.credit.cancel(two));
  await rejected(mined(lab.credit.connect(lab.actors.bank).settle(two)), 'Payment not reserved');
  assert.equal(await lab.credit.totalDebt(), units(100));
  assert.equal(await lab.credit.totalReserved(), 0n);
});

test('failed merchant approval retains reservation until explicit safe cancellation; no funds move', async () => {
  const id = await reserve('merchant-failed');
  await mined(lab.credit.setMerchant(lab.addresses.merchant, false));
  await rejected(mined(lab.credit.connect(lab.actors.bank).settle(id)), 'Merchant no longer allowed');
  assert.equal(await lab.credit.totalReserved(), units(100));
  assert.equal(await lab.token.balanceOf(lab.addresses.merchant), 0n);
  await mined(lab.credit.connect(lab.actors.bank).cancel(id));
  assert.equal(await lab.credit.totalReserved(), 0n);
  await rejected(reserve('merchant-new'), 'Merchant not allowed');
});

test('expired payment cannot settle and permissionless expiry safely releases credit', async () => {
  const id = await reserve('expired', 100, 'agentA', 60);
  await lab.rpc.request({ method:'evm_increaseTime', params:[61] });
  await lab.rpc.request({ method:'evm_mine', params:[] });
  await rejected(mined(lab.credit.connect(lab.actors.bank).settle(id)), 'Payment expired');
  await mined(lab.credit.connect(lab.actors.outsider).expire(id));
  assert.equal((await lab.credit.payments(id)).status, 4n);
  assert.equal(await lab.credit.totalReserved(), 0n);
});

test('Agent expiry rejects newly authorized spending', async () => {
  await lab.rpc.request({ method:'evm_increaseTime', params:[86401] });
  await lab.rpc.request({ method:'evm_mine', params:[] });
  await rejected(reserve('expired-agent'), 'Agent inactive or expired');
});

test('role boundaries prevent Agent or outsider from granting credit, revoking or paying', async () => {
  const c = lab.credit.connect(lab.actors.agentA);
  await rejected(mined(c.issueCredit(units(800))), 'Only Bank');
  await rejected(mined(c.configureAgent(lab.addresses.agentA, units(9999), units(500), await now(lab)+1000)), 'Only Human');
  await rejected(mined(c.revokeAgent(lab.addresses.agentB)), 'Only Human');
  await rejected(mined(c.closeAndWithdraw()), 'Only Human');
  const id = await reserve('roles');
  await rejected(mined(c.settle(id)), 'Only Bank');
  await rejected(mined(c.cancel(id)), 'Only Human or Bank');
  await rejected(reserve('outsider', 10, 'outsider'), 'Agent inactive or expired');
});

test('cannot release collateral or shrink credit while exposures remain', async () => {
  const id = await reserve('exposure', 200);
  await rejected(mined(lab.credit.closeAndWithdraw()), 'Unsettled exposure');
  await rejected(mined(lab.credit.connect(lab.actors.bank).issueCredit(units(100))), 'Existing exposure exceeds limit');
  await rejected(mined(lab.credit.connect(lab.actors.bank).issueCredit(units(801))), 'Insufficient collateral');
  await mined(lab.credit.connect(lab.actors.bank).settle(id));
  await rejected(mined(lab.credit.closeAndWithdraw()), 'Unsettled exposure');
});

test('partial repayments remain tied to invoices and cannot overpay or double repay', async () => {
  const a = await reserve('invoice-a', 200);
  const b = await reserve('invoice-b', 100, 'agentB');
  await mined(lab.credit.connect(lab.actors.bank).settle(a));
  await mined(lab.credit.connect(lab.actors.bank).settle(b));
  await mined(lab.credit.repay(a, units(50)));
  assert.equal((await lab.credit.agents(lab.addresses.agentA)).debt, units(150));
  assert.equal((await lab.credit.agents(lab.addresses.agentB)).debt, units(100));
  await rejected(mined(lab.credit.repay(a, units(151))), 'Invalid repayment');
  await mined(lab.credit.repay(a, units(150)));
  await rejected(mined(lab.credit.repay(a, units(1))), 'Invalid repayment');
  assert.equal(await lab.credit.totalDebt(), units(100));
});

test('credit availability alone does not allow unfunded Bank advances', async () => {
  const empty = await createLab();
  try {
    await mined(empty.credit.depositCollateral(units(1000)));
    await mined(empty.credit.connect(empty.actors.bank).issueCredit(units(800)));
    await mined(empty.credit.setMerchant(empty.addresses.merchant,true));
    await mined(empty.credit.configureAgent(empty.addresses.agentA, units(600), units(500), await now(empty)+1000));
    await rejected(mined(empty.credit.connect(empty.actors.agentA).reserve(requestId('unfunded'), empty.addresses.merchant, units(100), await now(empty)+600)), 'Insufficient Bank liquidity');
  } finally { await empty.close(); }
});

test('mixed requests, cancellations, settlement and repayment preserve both ledgers', async () => {
  for (let i=0;i<12;i++) {
    const id = await reserve(`mixed-${i}`, 10+i, i%2 ? 'agentA':'agentB');
    if (i%3 === 0) await mined(lab.credit.cancel(id));
    else {
      await mined(lab.credit.connect(lab.actors.bank).settle(id));
      if (i%2 === 0) await mined(lab.credit.repay(id, units(10+i)));
    }
    assert.ok(Object.values((await snapshot(lab)).invariants).every(Boolean));
  }
});
