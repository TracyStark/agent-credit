import assert from 'node:assert/strict';
import test from 'node:test';
import { bootstrap, createLab, snapshot, units } from '../src/chain.mjs';
import { decodePayment, startMerchant } from '../src/x402-merchant.mjs';
import { quotePurchase, redeemPurchase, submitPayment } from '../src/x402-client.mjs';

async function checkRejection(response, status, reason) {
  assert.equal(response.status, status);
  assert.equal(response.headers.get('payment-response'), null);
  assert.equal((await response.json()).error, reason);
}

test('x402 order proof gates settlement, with one payment across concurrent retries', async () => {
  const lab = await createLab();
  try {
    await bootstrap(lab);
    const merchant = await startMerchant(lab);
    try {
      await assert.rejects(quotePurchase(lab, merchant.url, 'agentA', '24'), /within the approved terms/);
      const order = await quotePurchase(lab, merchant.url, 'agentA', '25');

      const quoteOnly = await fetch(order.url);
      assert.equal(quoteOnly.status, 402);
      assert.equal(decodePayment(quoteOnly.headers.get('payment-required')).x402Version, 2);
      assert.equal((await quoteOnly.json()).error, 'Payment required');

      await checkRejection(
        await submitPayment(order.url, order.payment), 402, 'Matching on-chain reservation is required'
      );
      await order.reserve();
      const badProof = structuredClone(order.payment);
      badProof.payload.proof = '0x' + '00'.repeat(64);
      await checkRejection(
        await submitPayment(order.url, badProof), 402, 'Payment terms or order proof are invalid'
      );
      const badAmount = structuredClone(order.payment);
      badAmount.accepted.amount = '1';
      await checkRejection(
        await submitPayment(order.url, badAmount), 402, 'Payment terms or order proof are invalid'
      );

      const otherOrder = await quotePurchase(lab, merchant.url, 'agentB', '25');
      const wrongOrderProof = structuredClone(otherOrder.payment);
      wrongOrderProof.payload.proof = order.payment.payload.proof;
      await checkRejection(
        await submitPayment(otherOrder.url, wrongOrderProof), 402, 'Payment terms or order proof are invalid'
      );
      assert.equal(await lab.token.balanceOf(lab.addresses.merchant), 0n);
      assert.equal(await lab.credit.totalDebt(), 0n);
      assert.equal(await lab.credit.totalReserved(), units(25));

      const deliveries = await Promise.all(Array.from({ length: 3 }, () => redeemPurchase(order)));
      const retried = await redeemPurchase(order);
      for (const delivery of deliveries) assert.deepEqual(delivery, retried);
      assert.deepEqual(retried.data, { symbol: 'DEMO', price: 101, simulated: true });

      const receipt = await lab.provider.getTransactionReceipt(retried.settlement.transaction);
      assert.equal(receipt.status, 1);
      assert.equal(receipt.from, lab.addresses.bank);
      const state = await snapshot(lab);
      assert.equal(units(state.balances.merchant), units(25));
      assert.equal(units(state.account.totalDebt), units(25));
      assert.equal(units(state.account.totalReserved), 0n);
      assert.equal(state.events.filter(event => event.name === 'PaymentSettled').length, 1);
      assert.equal(state.payments[0].agent, 'agentA');
      assert(Object.values(state.invariants).every(Boolean));

      await lab.rpc.request({ method: 'evm_increaseTime', params: [121] });
      await lab.rpc.request({ method: 'evm_mine', params: [] });
      await checkRejection(
        await submitPayment(otherOrder.url, otherOrder.payment), 400, 'Unknown or expired quote for this resource'
      );
    } finally {
      await merchant.close();
    }
  } finally {
    await lab.close();
  }
});
