import assert from 'node:assert/strict';
import { writeFile, rename, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { formatEther } from 'ethers';
import { bootstrap, createLab, mined, now, requestId, snapshot, units } from '../src/chain.mjs';
import { runDelivery } from './delivery.mjs';
import { renderReport } from './stress-report.mjs';

const lab = await createLab({ includeAgentC: true });
const { rpc, credit, actors, addresses, provider } = lab;
const options = { gasLimit: 500_000, gasPrice: 2_000_000_000n, type: 0 };
let checkpoint;
async function reset() {
  if (checkpoint) assert(await rpc.request({ method: 'evm_revert', params: [checkpoint] }));
  checkpoint = await rpc.request({ method: 'evm_snapshot', params: [] });
}
async function checkedState() {
  const state = await snapshot(lab);
  for (const [key, ok] of Object.entries(state.invariants)) assert.ok(ok, key);
  return state;
}
function recorder(rows) {
  return async function send(operation, transaction) {
    const tx = await transaction;
    let receipt;
    try {
      receipt = await tx.wait();
    } catch (error) {
      if (error.receipt?.status !== 0) throw error;
      receipt = error.receipt;
    }
    assert.equal(receipt.gasPrice, options.gasPrice);
    assert.equal(receipt.fee, receipt.gasUsed * receipt.gasPrice);
    if (!receipt.status) assert.equal(receipt.logs.length, 0);
    const row = {
      operation, sender: receipt.from, hash: receipt.hash, block: receipt.blockNumber,
      index: receipt.index, success: Boolean(receipt.status), gas: Number(receipt.gasUsed),
      priceWei: String(receipt.gasPrice), feeWei: String(receipt.fee)
    };
    rows.push(row);
    return row;
  };
}
const sum = rows => rows.reduce((total, row) => total + row.gas, 0);

async function checkPreflight() {
  await reset();
  await mined(credit.connect(actors.bank).issueCredit(0n));
  const address = addresses.agentA;
  const before = await provider.getBalance(address);
  const nonce = await actors.agentA.getNonce();
  const block = await provider.getBlockNumber();
  const deadline = await now(lab) + 600;
  await assert.rejects(
    credit.connect(actors.agentA).reserve.estimateGas(
      requestId('gas-preflight'), addresses.merchant, units(200), deadline
    ),
    error => error.code === 'CALL_EXCEPTION'
  );
  const delta = before - await provider.getBalance(address);
  assert.equal(delta, 0n);
  assert.equal(await actors.agentA.getNonce(), nonce);
  assert.equal(await provider.getBlockNumber(), block);
  return { balanceDeltaWei: String(delta), broadcast: false, reason: 'Shared credit exceeded' };
}

async function gasSweep() {
  const groups = [];
  for (const limit of [0, 200, 400, 600]) {
    const receipts = [];
    for (let round = 0; round < 10; round++) {
      await reset();
      await mined(credit.connect(actors.bank).issueCredit(units(limit)));
      const deadline = await now(lab) + 600;
      const batch = [];
      const send = recorder(batch);
      await Promise.all(lab.agentNames.map(async agent => {
        const address = addresses[agent];
        const before = await provider.getBalance(address);
        const id = requestId('gas-' + round + agent);
        const row = await send('reserve', credit.connect(actors[agent]).reserve(
          id, addresses.merchant, units(200), deadline, options
        ));
        const after = await provider.getBalance(address);
        Object.assign(row, { round, agent, id, balanceDeltaWei: String(before - after) });
        assert.equal(before - after, BigInt(row.feeWei));
        assert.equal((await credit.payments(id)).status, row.success ? 1n : 0n);
        assert.equal((await credit.agents(address)).reserved, row.success ? units(200) : 0n);
      }));
      batch.sort((a, b) => a.block - b.block || a.index - b.index);
      assert.deepEqual(batch.map(r => r.success), [0, 200, 400].map(previous => previous < limit));
      const state = await checkedState();
      assert.equal(units(state.account.totalReserved), units(limit));
      assert.equal(units(state.account.totalDebt), 0n);
      assert.equal(units(state.balances.merchant), 0n);
      receipts.push(...batch);
    }
    const passed = receipts.filter(r => r.success);
    const failed = receipts.filter(r => !r.success);
    const mean = rows => rows.length ? Math.round(sum(rows) / rows.length) : null;
    const totalFee = receipts.reduce((n, r) => n + BigInt(r.feeWei), 0n);
    groups.push({
      limit, approved: passed.length, reverted: failed.length,
      meanApproved: mean(passed), meanReverted: mean(failed), meanAttempt: mean(receipts),
      gasPerApproval: passed.length ? Math.round(sum(receipts) / passed.length) : null,
      totalTestETH: formatEther(totalFee), receipts
    });
  }
  return groups;
}

async function writeResult(filename, contents) {
  const output = new URL(filename, import.meta.url);
  const temp = new URL(randomUUID() + '.tmp', output);
  try {
    await writeFile(temp, contents);
    await rename(temp, output);
  } finally {
    await rm(temp, { force: true });
  }
}

try {
  await bootstrap(lab);
  const preflight = await checkPreflight();
  const gas = await gasSweep();
  console.table(gas.map(({ receipts, ...summary }) => summary));
  const delivery = await runDelivery({ lab, reset, checkedState, recorder, options });
  const result = {
    network: 'Ganache Shanghai', gasPriceWei: String(options.gasPrice),
    gasLimit: options.gasLimit, preflight, gas, delivery
  };
  await writeResult('stress-results.json', JSON.stringify(result, null, 2) + '\n');
  await writeResult('stress-report.md', renderReport(result));
  console.log('Verified', delivery.length, 'scenario runs. Saved experiments/stress-report.md and stress-results.json.');
} finally {
  await lab.close();
}
