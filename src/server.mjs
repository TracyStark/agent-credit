import http from 'node:http';
import fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { root } from './compile.mjs';
import { createLab, units, requestId, mined, now, snapshot, explain } from './chain.mjs';

const port = Number(process.env.PORT || 4173);
const host = '127.0.0.1';
let lab = await createLab();
let queue = Promise.resolve();
const activity = [];
const messages = {
  'Shared credit exceeded': '共享额度不足：债务与预留之和不能超过总额度。',
  'Agent inactive or expired': 'Agent 已被撤销、尚未授权或授权已过期。',
  'Unsettled exposure': '还有债务或预留，不能释放抵押物。',
  'Insufficient Bank liquidity': 'Bank 付款资金不足，请先注入流动性。',
  'Payment not reserved': '该请求已处理，不能重复付款或取消。',
  'Agent sublimit exceeded': '超过该 Agent 的子额度。',
  'Per-payment limit': '超过单笔限额，或金额不是正数。',
  'Insufficient collateral': '信用额度超过抵押物的 80%。',
  'Invalid repayment': '还款金额必须为正，且不能超过该笔未偿债务。',
  'Request ID already used': '该请求编号已使用，不能重复提交。'
};
const log = (message, ok = true) => { activity.unshift({ time: new Date().toISOString(), message, ok }); activity.splice(100); };
const amount = value => {
  if (!/^\d{1,9}(\.\d{1,6})?$/.test(String(value))) throw new Error('请输入最多六位小数的非负金额。');
  return units(value);
};
const agentName = name => { if (!['agentA', 'agentB'].includes(name)) throw new Error('未知 Agent'); return name; };
async function action(body) {
  const { credit: c, actors, addresses } = lab;
  let receipt;
  switch (body.action) {
    case 'deposit': receipt = await mined(c.depositCollateral(amount(body.amount))); break;
    case 'fund': receipt = await mined(c.connect(actors.bank).fundBank(amount(body.amount))); break;
    case 'issue': receipt = await mined(c.connect(actors.bank).issueCredit(amount(body.amount))); break;
    case 'authorize': {
      const name = agentName(body.agent);
      const lifetime = Number(body.lifetime || 86400);
      if (!Number.isInteger(lifetime) || lifetime < 60 || lifetime > 604800) throw new Error('授权有效期应为 60 秒至 7 天。');
      receipt = await mined(c.configureAgent(addresses[name], amount(body.sublimit), amount(body.perPayment), await now(lab) + lifetime));
      break;
    }
    case 'merchant': receipt = await mined(c.setMerchant(addresses.merchant, Boolean(body.allowed))); break;
    case 'revoke': receipt = await mined(c.revokeAgent(addresses[agentName(body.agent)])); break;
    case 'reserve': {
      const name = agentName(body.agent);
      const a = await c.agents(addresses[name]);
      const deadline = Math.min(await now(lab) + 600, Number(a.expiresAt));
      const externalId = body.requestId || randomUUID();
      if (typeof externalId !== 'string' || externalId.length > 100) throw new Error('无效请求编号');
      receipt = await mined(c.connect(actors[name]).reserve(requestId(externalId), addresses.merchant, amount(body.amount), deadline));
      break;
    }
    case 'settle': receipt = await mined(c.connect(actors.bank).settle(body.id)); break;
    case 'cancel': receipt = await mined(c.connect(actors.bank).cancel(body.id)); break;
    case 'expire': receipt = await mined(c.expire(body.id)); break;
    case 'repay': receipt = await mined(c.repay(body.id, amount(body.amount))); break;
    case 'withdraw': receipt = await mined(c.closeAndWithdraw()); break;
    case 'reset': {
      const fresh = await createLab();
      await lab.close(); lab = fresh; activity.length = 0;
      log('新的本地链已创建；尚未抵押、注资或授信。'); return;
    }
    default: throw new Error('未知操作');
  }
  const labels = { deposit: 'Human 存入抵押', fund: 'Bank 注入付款资金', issue: 'Bank 设置总额度', authorize: 'Human 授权 Agent', merchant: 'Human 更新商户白名单', revoke: 'Human 撤销 Agent', reserve: 'Agent 预留额度', settle: 'Bank 付款并记债', cancel: 'Bank 取消待付款请求', expire: '释放过期预留', repay: 'Human 偿还账单', withdraw: '关闭账户并取回抵押' };
  log(`${labels[body.action]} · 区块 ${receipt.blockNumber}`);
}

function respond(res, status, value) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(value));
}
const server = http.createServer(async (req, res) => {
  try {
    if (req.headers.host !== `${host}:${port}` && req.headers.host !== `localhost:${port}`) return respond(res, 403, { error: 'Local host only' });
    if (req.method === 'GET' && req.url === '/api/state') {
      const task = queue.then(async () => ({ ...await snapshot(lab), activity }));
      queue = task.catch(() => {});
      return respond(res, 200, await task);
    }
    if (req.method === 'POST' && req.url === '/api/action') {
      if (![`http://${host}:${port}`, `http://localhost:${port}`].includes(req.headers.origin)) return respond(res, 403, { error: 'Same-origin requests only' });
      if (!req.headers['content-type']?.startsWith('application/json')) return respond(res, 415, { error: 'JSON required' });
      let input = '';
      for await (const chunk of req) { input += chunk; if (input.length > 8192) return respond(res, 413, { error: 'Request too large' }); }
      const body = JSON.parse(input);
      const task = queue.then(async () => {
        try { await action(body); }
        catch (error) { const reason = explain(error); log(messages[reason] || reason, false); throw new Error(messages[reason] || reason); }
        return { ...await snapshot(lab), activity };
      });
      queue = task.catch(() => {});
      return respond(res, 200, await task);
    }
    const files = { '/': ['index.html', 'text/html'], '/app.js': ['app.js', 'text/javascript'], '/style.css': ['style.css', 'text/css'] };
    if (req.method !== 'GET' || !files[req.url]) return respond(res, 404, { error: 'Not found' });
    const [file, type] = files[req.url];
    res.writeHead(200, { 'Content-Type': `${type}; charset=utf-8`, 'Cache-Control': 'no-store',
      'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'",
      'X-Content-Type-Options': 'nosniff' });
    res.end(await fs.readFile(`${root}/public/${file}`));
  } catch (error) { respond(res, 400, { error: explain(error) }); }
});
server.listen(port, host, () => console.log(`Agent Credit Lab ready: http://${host}:${port}\nLocal EVM / simulated role signers / no real funds. Restart creates a new chain.`));
async function stop() { server.close(); await lab.close(); process.exit(0); }
process.on('SIGTERM', stop); process.on('SIGINT', stop);
