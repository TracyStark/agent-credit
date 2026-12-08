import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { isDeepStrictEqual } from 'node:util';
import { getAddress } from 'ethers';
import { mined, now, requestId, units } from './chain.mjs';
import { isOrderPublicKey, verifyOrderProof } from './order-proof.mjs';

export const SCHEME = 'agent-credit';
export const HOST = '127.0.0.1';
const TIMEOUT = 120;
const MAX_QUOTES = 512;
const PATH = '/market-data';
const RESERVED = 1n;
const PAID = 2n;
const DATA = { symbol: 'DEMO', price: 101, simulated: true };

export function encodePayment(value) {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64');
}

export function decodePayment(value) {
  if (typeof value !== 'string' || value.length > 4096 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) {
    throw new Error('Invalid x402 header encoding');
  }
  const bytes = Buffer.from(value, 'base64');
  if (bytes.toString('base64') !== value) throw new Error('Invalid x402 header encoding');
  return JSON.parse(bytes.toString('utf8'));
}

function respond(res, status, value, headers = {}) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...headers
  });
  res.end(JSON.stringify(value));
}

async function settleOrder(lab, accepted) {
  const { orderId, agent, expiresAt } = accepted.extra;
  const amount = BigInt(accepted.amount);
  const payment = await lab.credit.payments(orderId);
  if (![RESERVED, PAID].includes(payment.status) || payment.agent !== agent ||
      payment.merchant !== accepted.payTo || payment.amount !== amount ||
      payment.deadline !== BigInt(expiresAt)) return null;

  if (payment.status === RESERVED) {
    await mined(lab.credit.connect(lab.actors.bank).settle(orderId));
  }

  const [event, ...extra] = await lab.credit.queryFilter(lab.credit.filters.PaymentSettled(orderId));
  if (!event || extra.length || event.args.amount !== amount) {
    throw new Error('Expected one matching settlement');
  }
  const transfers = await lab.token.queryFilter(
    lab.token.filters.Transfer(lab.creditAddress, accepted.payTo), event.blockNumber, event.blockNumber
  );
  if (!transfers.some(transfer =>
    transfer.transactionHash === event.transactionHash && transfer.args.value === amount
  )) throw new Error('Expected matching merchant transfer');

  return { success: true, transaction: event.transactionHash, network: accepted.network, amount: accepted.amount };
}

export async function startMerchant(lab, { price = '25' } = {}) {
  const amount = units(price);
  if (amount <= 0n) throw new Error('Quote amount must be positive');
  const asset = await lab.token.getAddress();
  const network = 'eip155:' + (await lab.provider.getNetwork()).chainId;
  const allowedAgents = new Set(lab.agentNames.map(name => lab.addresses[name]));
  const quotes = new Map();
  const inflight = new Map();

  function required(res, quote, error) {
    return respond(res, 402, { error }, {
      'PAYMENT-REQUIRED': encodePayment({
        x402Version: 2, error, resource: quote.resource, accepts: [quote.accepted]
      })
    });
  }

  const server = createServer(async (req, res) => {
    if (req.headers.host !== host) return respond(res, 403, { error: 'Local host only' });
    if (!URL.canParse(req.url, origin)) return respond(res, 400, { error: 'Invalid resource URL' });
    const url = new URL(req.url, origin);
    if (url.origin !== origin || req.method !== 'GET' || url.pathname !== PATH) {
      return respond(res, 404, { error: 'Unknown resource' });
    }

    try {
      const timestamp = await now(lab);
      const header = req.headers['payment-signature'];
      if (header === undefined) {
        const publicKey = url.searchParams.get('key');
        const requestedAgent = url.searchParams.get('agent');
        if (!isOrderPublicKey(publicKey) || !/^0x[0-9a-f]{40}$/i.test(requestedAgent ?? '')) {
          return respond(res, 400, { error: 'An order public key and a demo Agent address are required' });
        }
        const agent = getAddress(requestedAgent.toLowerCase());
        if (!allowedAgents.has(agent)) return respond(res, 403, { error: 'Unknown demo Agent' });
        const auth = await lab.credit.agents(agent);
        if (!auth.active || auth.expiresAt <= BigInt(timestamp)) {
          return respond(res, 403, { error: 'Agent is not authorized' });
        }
        for (const [id, quote] of quotes) {
          if (quote.accepted.extra.expiresAt <= timestamp && !inflight.has(id)) quotes.delete(id);
        }
        if (quotes.size >= MAX_QUOTES) return respond(res, 503, { error: 'Too many open quotes' });
        const expiresAt = Math.min(timestamp + TIMEOUT, Number(auth.expiresAt));
        const resource = { url: url.href, description: 'Simulated market quote', mimeType: 'application/json' };
        const accepted = {
          scheme: SCHEME, network, amount: String(amount), asset, payTo: lab.addresses.merchant,
          maxTimeoutSeconds: expiresAt - timestamp,
          extra: {
            paymentFlow: 'upfront', agent, contract: lab.creditAddress, expiresAt, publicKey,
            orderId: requestId(JSON.stringify([randomBytes(32).toString('hex'), resource.url,
              network, lab.creditAddress, asset, lab.addresses.merchant, String(amount), expiresAt]))
          }
        };
        quotes.set(accepted.extra.orderId, { resource, accepted });
        return required(res, { resource, accepted }, 'Payment required');
      }

      let submitted;
      try { submitted = decodePayment(header); } catch {
        return respond(res, 400, { error: 'Malformed PAYMENT-SIGNATURE' });
      }
      const orderId = submitted?.payload?.orderId;
      const quote = quotes.get(orderId);
      if (!quote || quote.resource.url !== url.href || quote.accepted.extra.expiresAt <= timestamp) {
        return respond(res, 400, { error: 'Unknown or expired quote for this resource' });
      }
      if (submitted.x402Version !== 2 || !isDeepStrictEqual(submitted.accepted, quote.accepted) ||
          !isDeepStrictEqual(submitted.resource, quote.resource) ||
          !verifyOrderProof(submitted.payload.proof, quote.resource.url, quote.accepted)) {
        return required(res, quote, 'Payment terms or order proof are invalid');
      }

      // All valid concurrent retries for this quote share the same settlement.
      let pending = inflight.get(orderId);
      if (!pending) {
        pending = settleOrder(lab, quote.accepted).finally(() => inflight.delete(orderId));
        inflight.set(orderId, pending);
      }
      const settlement = await pending;
      if (!settlement) return required(res, quote, 'Matching on-chain reservation is required');
      return respond(res, 200, DATA, { 'PAYMENT-RESPONSE': encodePayment(settlement) });
    } catch {
      return respond(res, 500, { error: 'Payment processing failed' });
    }
  });

  server.listen(0, HOST);
  await once(server, 'listening');
  const host = HOST + ':' + server.address().port;
  const origin = 'http://' + host;
  return {
    url: origin + PATH,
    close: () => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  };
}
