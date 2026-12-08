import { formatEther, formatUnits } from 'ethers';

const scenarios = [
  ['正常购买模拟行情', 'Bank 完成付款，商户返回签名回执和数据'],
  ['额度预留回复丢失', '按原请求 ID 找回已预留的额度'],
  ['付款后回复超时', '按原请求 ID 找回已结算的付款'],
  ['重复提交同一订单', '只有一次预留和一次付款'],
  ['两笔 500 同时竞争共享额度 800', '只批准一笔，商户收款 500'],
  ['额度预留后撤销 Agent 权限', '撤销后新请求失败，原预留可结算，债务仍归 Human'],
  ['掉线期间延迟结算 30 秒', '恢复后确认原结算，商户只收到一次付款'],
  ['行情数据截断或被修改', '检测到哈希不匹配，标记数据交付争议'],
  ['签名回执缺失或无效', '标记回执争议'],
  ['5 笔相同请求并发提交', '只有一次预留和一次付款']
];

function summarizeStrategy(delivery, strategy) {
  const runs = delivery.filter(run => run.strategy === strategy);
  const transactions = runs.flatMap(run => run.receipts);
  const feeWei = transactions.reduce((sum, tx) => sum + BigInt(tx.feeWei), 0n);
  return {
    verified: runs.filter(run => run.outcome === 'verified').length,
    unconfirmed: runs.filter(run => run.outcome === 'unconfirmed').length,
    disputed: runs.filter(run => run.outcome.startsWith('dispute-')).length,
    reverted: transactions.filter(tx => !tx.success).length,
    gas: transactions.reduce((sum, tx) => sum + tx.gas, 0),
    fee: formatEther(feeWei)
  };
}

const number = value => value === null ? '—' : value.toLocaleString('en-US');

export function renderReport({ network, gasPriceWei, gasLimit, preflight, gas, delivery }) {
  const price = formatUnits(gasPriceWei, 'gwei');
  const receipts = gas.flatMap(group => group.receipts);
  const reverted = receipts.filter(tx => !tx.success);
  const example = reverted[0];
  const scenarioRows = scenarios.map(([fault, expected], i) =>
    '| S' + (i + 1) + ' | ' + fault + ' | ' + expected + ' |');
  const strategyRows = [
    ['once', '只提交一次'],
    ['retry', '用原 ID 重试，再确认状态'],
    ['reconcile', '先读取原订单状态，已执行则直接恢复']
  ].map(([strategy, label]) => {
    const s = summarizeStrategy(delivery, strategy);
    return '| ' + [label, s.verified, s.unconfirmed, s.disputed, s.reverted, number(s.gas), s.fee].join(' | ') + ' |';
  });
  const gasRows = gas.map(group => {
    const rate = Math.round(100 * group.approved / group.receipts.length);
    return '| ' + [
      group.limit, group.approved, group.reverted, rate + '%',
      number(group.meanApproved), number(group.meanReverted), number(group.meanAttempt),
      number(group.gasPerApproval), group.totalTestETH
    ].join(' | ') + ' |';
  });

  return [
    '# 共享信用支付压力测试',
    '',
    '运行 `npm run stress` 生成本报告及逐笔[交易和场景记录](stress-results.json)。' +
      '环境为 ' + network + '，交易 Gas 单价固定为 ' + price + ' gwei。',
    '',
    '## 并发失败时如何计算 Gas',
    '',
    '每组独立运行 10 轮。每轮 3 个 Agent 同时提交各 200 的额度预留请求，从相同合约快照开始。' +
      '四组只调整共享额度。每笔预留的 Gas 上限为 ' + number(gasLimit) + '。统计范围为额度预留交易。',
    '',
    '| 共享额度 | 成功笔数 | 失败笔数 | 成功率 | 成功平均 Gas | 失败平均 Gas | 每次尝试平均 Gas | 每成功一笔分摊 Gas | 总费用（测试 ETH） |',
    '|---:|---:|---:|---:|---:|---:|---:|---:|---:|',
    ...gasRows,
    '',
    '- 已打包的失败交易按实际用量收费。样例使用了 ' + number(example.gas) +
      ' Gas，交易发送方的测试 ETH 余额减少了 ' + formatEther(example.balanceDeltaWei) +
      ' ETH，与回执费用一致。额度预留、债务、商户收款及业务事件均未因失败交易发生变化。' +
      ' [Ethereum Gas 规则](https://ethereum.org/developers/docs/gas/)、[EVM REVERT 规则](https://eips.ethereum.org/EIPS/eip-140)。',
    '- 提交前预估失败也做了对照。该请求未广播，区块高度与发送方 nonce 不变，费用为 ' +
      formatEther(preflight.balanceDeltaWei) + ' ETH。',
    '- 每次尝试平均 Gas = 总 Gas ÷ 尝试笔数。每成功一笔分摊 Gas = 总 Gas ÷ 成功笔数，' +
      '其中总 Gas 包含失败交易。成功率上升时，前者在本实验里升高，后者在有成功交易的组里下降。',
    '',
    '## 商户付款与交付',
    '',
    '各策略在相同的 10 个场景中各跑 3 轮，共 ' + delivery.length +
      ' 次场景运行。每轮恢复相同的初始快照。合约处理额度和付款，模拟商户返回行情及签名回执。',
    '',
    '| 场景 | 条件 | 检查点 |',
    '|---|---|---|',
    ...scenarioRows,
    '',
    '| 恢复策略 | 验证通过 | 客户端未确认 | 交付争议 | 回滚交易数 | 总 Gas | 总费用（测试 ETH） |',
    '|---|---:|---:|---:|---:|---:|---:|',
    ...strategyRows,
    '',
    '每轮断言商户只得到一笔付款，链上只产生一份账单，债务归属和信用额度不变量始终成立。' +
      '交付验证同时检查预期数据哈希、商户签名、结算事件和代币转账。' +
      '策略 Gas 包含测试中的预留、结算、撤销和重试交易，初始部署和配置开销单独排除。',
    '',
    '共享信用合约只有一套账户额度，S5 用独立账户快照代表单一任务预算，S6 测试 Agent 授权撤销。' +
      '行情、回执与掉线均由本地模拟，数据哈希来自实验固定输入。交付争议记录在实验输出，' +
      '自动退款、任务级授权树和真实商户 API 属于后续功能。测试 ETH 费用按固定单价计算。',
    ''
  ].join('\n');
}
