import assert from 'node:assert/strict';
import { createLab, bootstrap, snapshot, units } from './chain.mjs';
import { startMerchant } from './x402-merchant.mjs';
import { quotePurchase, redeemPurchase } from './x402-client.mjs';

const lab = await createLab();
try {
  await bootstrap(lab);
  const merchant = await startMerchant(lab);
  try {
    const order = await quotePurchase(lab, merchant.url, 'agentA', '25');
    console.log('HTTP 402 · 商户报价 25 mUSD · Agent 为本订单生成 Schnorr 知识证明');
    await order.reserve();
    const paid = await redeemPurchase(order);
    const retried = await redeemPurchase(order);
    assert.deepEqual(retried, paid);
    const state = await snapshot(lab);
    assert.equal(units(state.account.totalDebt), units(25));
    assert.equal(units(state.balances.merchant), units(25));
    console.log('HTTP 200 · ZKP 验证通过 · Bank 已付款');
    console.log(JSON.stringify({
      orderId: order.payment.payload.orderId,
      ...paid,
      merchantReceived: state.balances.merchant,
      totalDebt: state.account.totalDebt,
      retryReusedSettlement: true
    }, null, 2));
  } finally {
    await merchant.close();
  }
} finally {
  await lab.close();
}
