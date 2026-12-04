import http from 'node:http';
import fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { root } from './compile.mjs';
import { createLab, units, requestId, mined, now, snapshot, explain, signDelegation } from './chain.mjs';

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
  'Agent daily limit exceeded': '超过该 Agent 的 UTC 当日消费申请额度。',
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
  let operation;
  switch (body.action) {
    case 'deposit': receipt = await mined(c.depositCollateral(amount(body.amount))); break;
    case 'fund': receipt = await mined(c.connect(actors.bank).fundBank(amount(body.amount))); break;
    case 'issue': receipt = await mined(c.connect(actors.bank).issueCredit(amount(body.amount))); break;
    case 'authorize':
    case 'authorize-signed': {
      const name = agentName(body.agent);
      const lifetime = Number(body.lifetime || 86400);
      if (!Number.isInteger(lifetime) || lifetime < 60 || lifetime > 604800) throw new Error('授权有效期应为 60 秒至 7 天。');
      const timestamp = await now(lab);
      const sublimit = amount(body.sublimit);
      const perPayment = amount(body.perPayment);
      if (body.action === 'authorize-signed') {
        const permit = await signDelegation(lab, name, sublimit, perPayment, timestamp + lifetime, timestamp + 300);
        receipt = await mined(c.connect(actors.outsider).configureAgentWithSig(...permit));
      } else {
        receipt = await mined(c.configureAgent(addresses[name], sublimit, perPayment, timestamp + lifetime));
      }
      break;
    }
    case 'daily-limit':
      receipt = await mined(c.setDailyLimit(addresses[agentName(body.agent)], amount(body.limit)));
      break;
    case 'merchant': receipt = await mined(c.setMerchant(addresses.merchant, Boolean(body.allowed))); break;
    case 'revoke': receipt = await mined(c.revokeAgent(addresses[agentName(body.agent)])); break;
    case 'reserve': {
      const name = agentName(body.agent);
      const externalId = body.requestId ?? randomUUID();
      if (typeof externalId !== 'string' || !externalId.trim() || externalId.length > 100) throw new Error('无效请求编号');
      const paymentId = requestId(externalId);
      const value = amount(body.amount);
      const existing = await c.payments(paymentId);
      if (existing.status !== 0n) {
        if (existing.agent !== addresses[name] || existing.merchant !== addresses.merchant || existing.amount !== value) {
          throw Object.assign(new Error('请求编号已绑定到不同的购买参数。'), { status: 409 });
        }
        return { requestId: externalId, paymentId, replayed: true };
      }
      const a = await c.agents(addresses[name]);
      const deadline = Math.min(await now(lab) + 600, Number(a.expiresAt));
      receipt = await mined(c.connect(actors[name]).reserve(paymentId, addresses.merchant, value, deadline));
      operation = { requestId: externalId, paymentId, replayed: false };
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
  const labels = { deposit: 'Human 存入抵押', fund: 'Bank 注入付款资金', issue: 'Bank 设置总额度', authorize: 'Human 授权 Agent', 'authorize-signed': '转发 Human 签名授权', 'daily-limit': 'Human 更新 Agent 当日额度', merchant: 'Human 更新商户白名单', revoke: 'Human 撤销 Agent', reserve: 'Agent 预留额度', settle: 'Bank 付款并记债', cancel: 'Bank 取消待付款请求', expire: '释放过期预留', repay: 'Human 偿还账单', withdraw: '关闭账户并取回抵押' };
  log(`${labels[body.action]} · 区块 ${receipt.blockNumber}`);
  return operation;
}

function respond(res, status, value) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(value));
}
export async function handleRequest(req, res) {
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
      const key = req.headers['idempotency-key'];
      if (body.action === 'reserve' && key !== undefined) {
        if (typeof key !== 'string' || (body.requestId !== undefined && body.requestId !== key)) {
          return respond(res, 409, { error: '请求编号与幂等键不一致。' });
        }
        body.requestId = key;
      }
      const task = queue.then(async () => {
        let operation;
        try { operation = await action(body); }
        catch (error) {
          const reason = explain(error);
          log(messages[reason] || reason, false);
          throw Object.assign(new Error(messages[reason] || reason), { status: error.status });
        }
        try { return { ...await snapshot(lab), activity, operation }; }
        catch (error) { throw Object.assign(error, { status: 500 }); }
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
  } catch (error) { respond(res, error.status ?? 400, { error: explain(error) }); }
}

export async function closeLab() { await lab.close(); }

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const server = http.createServer(handleRequest);
  server.listen(port, host, () => console.log(`Agent Credit Lab ready: http://${host}:${port}\nLocal EVM / simulated role signers / no real funds. Restart creates a new chain.`));
  async function stop() { server.close(); await closeLab(); }
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}
