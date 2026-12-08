import assert from 'node:assert/strict';
import { before, beforeEach, after, test } from 'node:test';
import { bootstrap, createLab, mined, now, requestId, snapshot, units } from '../src/chain.mjs';
import { record } from '../experiments/evidence.mjs';

let lab, checkpoint, deadline;
before(async () => {
  lab = await createLab({ includeAgentC: true });
  await bootstrap(lab);
  deadline = await now(lab) + 3600;
  checkpoint = await lab.rpc.request({ method: 'evm_snapshot', params: [] });
});
beforeEach(async () => {
  assert.equal(await lab.rpc.request({ method: 'evm_revert', params: [checkpoint] }), true);
  checkpoint = await lab.rpc.request({ method: 'evm_snapshot', params: [] });
});
after(async () => { await lab?.close(); });

// Submit one transaction at a time to fix the order. An explicit gas limit
// lets the lab read receipts for rejected transactions as well as approvals.
async function reserve(agent, amount) {
  const id = requestId(agent);
  const c = lab.credit.connect(lab.actors[agent]);
  const tx = await c.reserve(id, lab.addresses.merchant, units(amount), deadline, { gasLimit: 500000 });
  let receipt;
  try {
    receipt = await tx.wait();
  } catch (error) {
    if (error.receipt?.status !== 0) throw error;
    receipt = error.receipt;
  }
  return { agent, amount, block: receipt.blockNumber, index: receipt.index,
    accepted: receipt.status === 1, hash: receipt.hash };
}

async function verifyLedgers() {
  const state = await snapshot(lab);
  for (const [name, ok] of Object.entries(state.invariants)) assert.equal(ok, true, name);
  return state;
}

const cases = [
  ['Over limit AB', [['agentA', 500], ['agentB', 500]], [true, false]],
  ['Over limit BA', [['agentB', 500], ['agentA', 500]], [true, false]],
  ['Exact fit AB', [['agentA', 500], ['agentB', 300]], [true, true]],
  ['Exact fit BA', [['agentB', 300], ['agentA', 500]], [true, true]],
];
for (const order of ['ABC', 'ACB', 'BAC', 'BCA', 'CAB', 'CBA']) {
  cases.push(['Three agents ' + order, [...order].map(a => ['agent' + a, 300]), [true, true, false]]);
}
for (const [name, requests, expected] of cases) {
  test(name, async () => {
    const receipts = [];
    let total = 0;
    for (const [i, [agent, amount]] of requests.entries()) {
      const result = await reserve(agent, amount);
      assert.equal(result.accepted, expected[i]);
      receipts.push(result);
      if (result.accepted) total += amount;
      assert.equal(await lab.credit.totalReserved(), units(total));
      await verifyLedgers();
    }
    await record(lab, name, { comparison: true, receipts });
  });
}

for (const revokeFirst of [false, true]) {
  const name = revokeFirst ? 'Revoke then reserve' : 'Reserve then revoke';
  test(name, async () => {
    const revoke = () => mined(lab.credit.revokeAgent(lab.addresses.agentA));
    const firstRevoke = revokeFirst ? await revoke() : null;
    const reservation = await reserve('agentA', 200);
    const revoked = firstRevoke ?? await revoke();
    assert.equal(reservation.accepted, !revokeFirst);
    assert.ok(revokeFirst ? revoked.blockNumber < reservation.block : reservation.block < revoked.blockNumber);
    if (reservation.accepted) {
      await mined(lab.credit.connect(lab.actors.bank).settle(requestId('agentA')));
    }
    const expected = revokeFirst ? 0 : 200;
    assert.equal(await lab.credit.totalDebt(), units(expected));
    assert.equal(await lab.token.balanceOf(lab.addresses.merchant), units(expected));
    assert.equal((await lab.credit.agents(lab.addresses.agentA)).debt, units(expected));
    assert.equal((await lab.credit.agents(lab.addresses.agentA)).active, false);
    await verifyLedgers();
    await record(lab, name, { reservation, revokedBlock: revoked.blockNumber });
  });
}

function chainOrder(a, b) {
  return a.block - b.block || a.index - b.index;
}

test('three agents submit together against one shared account', async () => {
  const receipts = await Promise.all(lab.agentNames.map(agent => reserve(agent, 300)));
  receipts.sort(chainOrder);
  assert.deepEqual(receipts.map(tx => tx.accepted), [true, true, false]);
  for (const tx of receipts) {
    const account = await lab.credit.agents(lab.addresses[tx.agent]);
    assert.equal(account.reserved, units(tx.accepted ? 300 : 0));
  }
  assert.equal(await lab.credit.totalReserved(), units(600));
  const state = await verifyLedgers();
  assert.equal(units(state.balances.merchant), 0n);
  assert.equal(units(state.account.totalDebt), 0n);
  await record(lab, 'Three concurrent submissions', { receipts });
});

test('concurrent authorization withdrawal and purchase follow confirmed order', async () => {
  const [revoked, reservation] = await Promise.all([
    mined(lab.credit.revokeAgent(lab.addresses.agentA, { gasLimit: 500000 })),
    reserve('agentA', 200)
  ]);
  const withdrawal = { action: 'Revoke', block: revoked.blockNumber, index: revoked.index,
    accepted: revoked.status === 1, hash: revoked.hash };
  const ordered = [withdrawal, { ...reservation, action: 'Reserve' }].sort(chainOrder);
  assert.equal(withdrawal.accepted, true);
  assert.equal(reservation.accepted, ordered[0].action === 'Reserve');
  assert.equal(await lab.credit.totalReserved(), units(reservation.accepted ? 200 : 0));
  if (reservation.accepted) {
    await mined(lab.credit.connect(lab.actors.bank).settle(requestId('agentA')));
  }
  const expected = units(reservation.accepted ? 200 : 0);
  assert.equal(await lab.token.balanceOf(lab.addresses.merchant), expected);
  assert.equal(await lab.credit.totalDebt(), expected);
  const agent = await lab.credit.agents(lab.addresses.agentA);
  assert.equal(agent.debt, expected);
  assert.equal(agent.active, false);
  await verifyLedgers();
  await record(lab, 'Concurrent revocation and purchase', { receipts: ordered });
});
