import { createHash } from 'node:crypto';
import { schnorr } from '@noble/curves/secp256k1';
import { getBytes, hexlify } from 'ethers';

export const isOrderPublicKey = key => typeof key === 'string' && /^0x[0-9a-f]{64}$/.test(key);

export function createOrderSecret() {
  const secret = schnorr.utils.randomPrivateKey();
  return { secret, publicKey: hexlify(schnorr.getPublicKey(secret)) };
}

function challenge(resourceUrl, accepted) {
  const { scheme, network, amount, asset, payTo, maxTimeoutSeconds, extra } = accepted;
  const { orderId, agent, contract, expiresAt, publicKey, paymentFlow } = extra;
  return createHash('sha256').update(JSON.stringify([
    'agent-credit/order-redemption/v1', resourceUrl, scheme, network, amount, asset, payTo,
    maxTimeoutSeconds, orderId, agent, contract, expiresAt, publicKey, paymentFlow
  ])).digest();
}

export function proveOrderSecret(secret, resourceUrl, accepted) {
  if (hexlify(schnorr.getPublicKey(secret)) !== accepted.extra.publicKey) {
    throw new Error('Order commitment does not match secret');
  }
  return hexlify(schnorr.sign(challenge(resourceUrl, accepted), secret));
}

export function verifyOrderProof(proof, resourceUrl, accepted) {
  if (typeof proof !== 'string' || !/^0x[0-9a-f]{128}$/.test(proof)) return false;
  return schnorr.verify(
    getBytes(proof), challenge(resourceUrl, accepted), getBytes(accepted.extra.publicKey)
  );
}
