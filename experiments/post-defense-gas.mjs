import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { toQuantity } from 'ethers';
import { bootstrap, createLab, now, requestId, units } from '../src/chain.mjs';

const lab = await createLab({ includeAgentC: true });
const rpc = (method, params = []) => lab.rpc.request({ method, params });
const cases = [
  { name: 'Headroom', amount: 200, approvals: 3 },
  { name: 'Moderate contention', amount: 300, approvals: 2 },
  { name: 'High contention', amount: 500, approvals: 1 },
  { name: 'Request ID collision', amount: 200, approvals: 1 },
  { name: 'Per-payment rejection', amount: 501, approvals: 0 }
];
const trials = [];
const gasPrice = 2_000_000_000n;
async function run(scenario, strategy, order, deadline) {
  const before = {};
  const rows = [];
  for (const agent of order) {
    const from = lab.addresses[agent];
    before[agent] = await lab.provider.getBalance(from);
    const id = requestId(scenario.name === 'Request ID collision' ? 'common' : agent);
    const data = lab.credit.interface.encodeFunctionData('reserve',
      [id, lab.addresses.merchant, units(scenario.amount), deadline]);
    rows.push({ agent, id, from, data });
  }
  async function submit(row) {
    const call = { from: row.from, to: lab.creditAddress, data: row.data };
    if (strategy !== 'Direct') {
      try { await rpc('eth_call', [call, 'latest']); }
      catch (error) {
        if (!/revert/i.test(error.message)) throw error;
        row.screened = error.message;
        return;
      }
    }
    row.hash = await rpc('eth_sendTransaction', [{ ...call, gas: toQuantity(500000), gasPrice: toQuantity(gasPrice) }]);
  }
  // All burst submissions are pending before a single block is mined.
  if (strategy === 'Coordinated') {
    for (const row of rows) {
      await submit(row);
      if (row.hash) await rpc('evm_mine');
    }
  } else {
    await Promise.all(rows.map(submit));
    await rpc('evm_mine');
  }
  let reserved = 0;
  for (const row of rows) {
    const balanceDelta = before[row.agent] - await lab.provider.getBalance(row.from);
    delete row.data;
    row.balanceDeltaWei = String(balanceDelta);
    if (row.screened) { assert.equal(balanceDelta, 0n); continue; }
    const r = await rpc('eth_getTransactionReceipt', [row.hash]);
    const fee = BigInt(r.gasUsed) * BigInt(r.effectiveGasPrice);
    assert.equal(balanceDelta, fee);
    assert.equal(BigInt(r.effectiveGasPrice), gasPrice);
    Object.assign(row, { block: Number(r.blockNumber), index: Number(r.transactionIndex),
      status: Number(r.status), gasUsed: Number(r.gasUsed), priceWei: String(gasPrice), feeWei: String(fee) });
    assert.equal(r.logs.length, row.status);
    const amount = row.status * scenario.amount;
    assert.equal((await lab.credit.agents(row.from)).reserved, units(amount));
    reserved += amount;
  }
  const mined = rows.filter(r => r.hash);
  if (strategy !== 'Coordinated' && mined.length) assert.equal(new Set(mined.map(r => r.block)).size, 1);
  assert.equal(reserved, scenario.amount * scenario.approvals);
  assert.equal(await lab.credit.totalReserved(), units(reserved));
  assert.equal(await lab.credit.totalDebt(), 0n);
  assert.equal(await lab.token.balanceOf(lab.addresses.merchant), 0n);
  trials.push({ scenario: scenario.name, strategy, order, amount: scenario.amount, reserved, rows });
}

try {
  await bootstrap(lab);
  const deadline = await now(lab) + 3600;
  await rpc('miner_stop');
  let base = await rpc('evm_snapshot');
  for (const scenario of cases) {
    for (const strategy of ['Direct', 'Batch preflight', 'Coordinated']) {
      for (let rotation = 0; rotation < 3; rotation++) {
        assert.equal(await rpc('evm_revert', [base]), true);
        base = await rpc('evm_snapshot');
        const names = lab.agentNames;
        await run(scenario, strategy, names.slice(rotation).concat(names.slice(0, rotation)), deadline);
      }
    }
  }
  writeFileSync(new URL('./post-defense-receipts.json', import.meta.url), JSON.stringify(trials, null, 2));
  console.log('Verified', trials.length, 'batches');
} finally { await lab.close(); }
