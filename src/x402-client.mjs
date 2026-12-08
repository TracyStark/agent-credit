import { mined, now, units } from './chain.mjs';
import { createOrderSecret, proveOrderSecret } from './order-proof.mjs';
import { decodePayment, encodePayment, HOST, SCHEME } from './x402-merchant.mjs';

const isHash = value => typeof value === 'string' && /^0x[0-9a-f]{64}$/.test(value);

export async function quotePurchase(lab, resourceUrl, agentName, maxPrice) {
  if (!lab.agentNames.includes(agentName)) throw new Error('Unknown Agent');
  const url = new URL(resourceUrl);
  if (url.hostname !== HOST || url.protocol !== 'http:' || url.username || url.password || url.hash) {
    throw new Error('The demo client requires a loopback merchant');
  }

  const { secret, publicKey } = createOrderSecret();
  const agent = lab.addresses[agentName];
  url.searchParams.set('key', publicKey);
  url.searchParams.set('agent', agent);
  const response = await fetch(url, { redirect: 'error' });
  await response.body?.cancel();
  if (response.status !== 402) throw new Error('Expected a 402 quote from merchant');
  const quote = decodePayment(response.headers.get('payment-required'));
  const network = 'eip155:' + (await lab.provider.getNetwork()).chainId;
  const asset = await lab.token.getAddress();
  const timestamp = await now(lab);
  const maxAmount = units(maxPrice);

  const accepted = quote.accepts?.find(option =>
    option?.scheme === SCHEME && option.network === network &&
    option.asset === asset && option.payTo === lab.addresses.merchant &&
    typeof option.amount === 'string' && /^[1-9][0-9]{0,28}$/.test(option.amount) &&
    BigInt(option.amount) <= maxAmount &&
    option.extra?.paymentFlow === 'upfront' && option.extra.contract === lab.creditAddress &&
    option.extra.agent === agent && option.extra.publicKey === publicKey &&
    isHash(option.extra.orderId) && Number.isSafeInteger(option.extra.expiresAt) &&
    option.extra.expiresAt > timestamp && option.extra.expiresAt <= timestamp + 120
  );
  if (quote.x402Version !== 2 || quote.resource?.url !== url.href || !accepted) {
    throw new Error('No supported x402 offer within the approved terms');
  }

  const { orderId, expiresAt } = accepted.extra;
  const payment = {
    x402Version: 2, resource: quote.resource, accepted,
    payload: { orderId, proof: proveOrderSecret(secret, url.href, accepted) }
  };

  return {
    url: url.href,
    payment,
    reserve: () => mined(lab.credit.connect(lab.actors[agentName]).reserve(
      orderId, accepted.payTo, BigInt(accepted.amount), expiresAt
    ))
  };
}

export function submitPayment(url, payment) {
  return fetch(url, {
    redirect: 'error',
    headers: { 'PAYMENT-SIGNATURE': encodePayment(payment) }
  });
}

export async function redeemPurchase(order) {
  const response = await submitPayment(order.url, order.payment);
  const data = await response.json();
  if (response.status !== 200) throw new Error(data.error ?? 'Merchant did not deliver data');
  const settlement = decodePayment(response.headers.get('payment-response'));
  if (settlement.success !== true || !isHash(settlement.transaction) ||
      settlement.amount !== order.payment.accepted.amount ||
      settlement.network !== order.payment.accepted.network) {
    throw new Error('Merchant returned an invalid settlement confirmation');
  }
  return { data, settlement };
}
