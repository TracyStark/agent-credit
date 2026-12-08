import { appendFileSync } from 'node:fs';
import { snapshot } from '../src/chain.mjs';

// Normal test runs produce no files. The evaluation command provides a fresh path.
export async function record(lab, scenario, details = {}) {
  if (!process.env.CREDIT_EVIDENCE) return;
  const s = await snapshot(lab);
  const row = {
    scenario, ...details, account: s.account, merchant: s.balances.merchant,
    agents: s.agents, payments: s.payments, checks: s.invariants
  };
  appendFileSync(process.env.CREDIT_EVIDENCE, JSON.stringify(row) + '\n');
}
