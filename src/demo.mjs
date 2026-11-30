import { createLab, bootstrap, units, requestId, mined, now, snapshot, explain } from './chain.mjs';

export async function runScenario(lab, record = () => {}) {
  const { credit: c, actors, addresses } = lab;
  const first = requestId('demo-a-500');
  await mined(c.connect(actors.agentA).reserve(first, addresses.merchant, units(500), await now(lab) + 600));
  record('Agent A 预留 500，总额度 800 剩余 300。');
  try {
    await mined(c.connect(actors.agentB).reserve(requestId('demo-b-500'), addresses.merchant, units(500), await now(lab) + 600));
    throw new Error('Expected shared limit rejection');
  } catch (error) {
    if (!explain(error).includes('Shared credit exceeded')) throw error;
    record('Agent B 申请 500 被拒绝：共享额度不足。');
  }
  await mined(c.connect(actors.bank).settle(first));
  record('Bank 付款 500，A 的预留转为债务；抵押物未被用于付款。');
  await mined(c.revokeAgent(addresses.agentA));
  try {
    await mined(c.connect(actors.agentA).reserve(requestId('demo-a-revoked'), addresses.merchant, units(20), await now(lab) + 600));
    throw new Error('Expected revocation rejection');
  } catch (error) {
    if (!explain(error).includes('Agent inactive or expired')) throw error;
    record('撤销后 A 的新请求被拒绝，原有 500 债务仍归属于 A。');
  }
  await mined(c.repay(first, units(500)));
  record('Human 还款 500，总可用额度恢复 800，A 仍处于撤销状态。');
  const pending = requestId('demo-b-pending');
  await mined(c.connect(actors.agentB).reserve(pending, addresses.merchant, units(100), await now(lab) + 600));
  record('留下 B 的 100 预留，可在界面继续付款或模拟失败取消。');
}

if (process.argv[1]?.endsWith('/demo.mjs')) {
  const lab = await createLab();
  try {
    await bootstrap(lab);
    await runScenario(lab, console.log);
    const state = await snapshot(lab);
    console.log(JSON.stringify({ account: state.account, invariants: state.invariants }, null, 2));
    if (!Object.values(state.invariants).every(Boolean)) throw new Error('Invariant violated');
  } finally { await lab.close(); }
}
