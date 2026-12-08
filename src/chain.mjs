import ganache from 'ganache';
import { BrowserProvider, ContractFactory, formatUnits, parseUnits, id, MaxUint256, TypedDataEncoder } from 'ethers';
import { compile } from './compile.mjs';

export const units = value => parseUnits(String(value), 6);
export const money = value => formatUnits(value, 6);
export const requestId = value => id(value);
export const mined = async promise => (await promise).wait();
export function explain(error) {
  return error.info?.error?.data?.reason || error.reason || error.shortMessage || error.message;
}

export async function createLab({ includeAgentC = false } = {}) {
  const agentNames = includeAgentC ? ['agentA', 'agentB', 'agentC'] : ['agentA', 'agentB'];
  const accountCount = includeAgentC ? 7 : 6;
  const rpc = ganache.provider({
    logging: { quiet: true }, chain: { chainId: 1337, hardfork: 'shanghai' },
    wallet: { totalAccounts: accountCount }, miner: { blockGasLimit: 15_000_000 }
  });
  const provider = new BrowserProvider(rpc, undefined, { cacheTimeout: -1 });
  provider.pollingInterval = 20;
  const signers = await Promise.all(Array.from({ length: accountCount }, (_, i) => provider.getSigner(i)));
  const [human, bank, agentA, agentB, merchant, outsider] = signers;
  const actors = { human, bank, agentA, agentB, merchant, outsider };
  if (includeAgentC) actors.agentC = signers[6];
  const addresses = Object.fromEntries(await Promise.all(Object.entries(actors).map(async ([k, s]) => [k, await s.getAddress()])));
  const artifacts = compile();
  const token = await new ContractFactory(artifacts.MockUSD.abi, artifacts.MockUSD.bytecode, human)
    .deploy(addresses.human, addresses.bank);
  await token.waitForDeployment();
  const credit = await new ContractFactory(artifacts.AgentCredit.abi, artifacts.AgentCredit.bytecode, human)
    .deploy(await token.getAddress(), addresses.human, addresses.bank);
  await credit.waitForDeployment();
  const creditAddress = await credit.getAddress();
  await mined(token.connect(human).approve(creditAddress, MaxUint256));
  await mined(token.connect(bank).approve(creditAddress, MaxUint256));
  const lab = { rpc, provider, actors, addresses, agentNames, token, credit, creditAddress,
    close: () => rpc.disconnect() };
  return lab;
}

export async function now(lab) { return Number((await lab.provider.getBlock('latest')).timestamp); }

export async function signDelegation(lab, agent, sublimit, perPayment, expiresAt, deadline) {
  const agentAddress = lab.addresses[agent];
  const nonce = await lab.credit.delegationNonces(agentAddress);
  const { chainId } = await lab.provider.getNetwork();
  const domain = { name: 'AgentCredit', version: '1', chainId, verifyingContract: lab.creditAddress };
  const types = { Delegation: [
    { name: 'agent', type: 'address' },
    { name: 'sublimit', type: 'uint256' },
    { name: 'perPayment', type: 'uint256' },
    { name: 'expiresAt', type: 'uint64' },
    { name: 'nonce', type: 'uint256' },
    { name: 'deadline', type: 'uint256' }
  ] };
  const payload = TypedDataEncoder.getPayload(domain, types, {
    agent: agentAddress, sublimit, perPayment, expiresAt, nonce, deadline
  });
  const signature = await lab.rpc.request({
    method: 'eth_signTypedData_v4', params: [lab.addresses.human, payload]
  });
  return [agentAddress, sublimit, perPayment, expiresAt, nonce, deadline, signature];
}

export async function bootstrap(lab) {
  const { credit: c, actors, addresses } = lab;
  await mined(c.depositCollateral(units(1000)));
  await mined(c.connect(actors.bank).fundBank(units(2000)));
  await mined(c.connect(actors.bank).issueCredit(units(800)));
  await mined(c.setMerchant(addresses.merchant, true));
  const expires = await now(lab) + 86_400;
  for (const name of lab.agentNames)
    await mined(c.configureAgent(addresses[name], units(600), units(500), expires));
}

export async function snapshot(lab) {
  const { credit: c, token, addresses } = lab;
  const block = await lab.provider.getBlock('latest');
  const names = ['collateral', 'liquidity', 'creditLimit', 'totalDebt', 'totalReserved'];
  const raw = Object.fromEntries(await Promise.all(names.map(async k => [k, await c[k]()])));
  const balances = Object.fromEntries(await Promise.all(Object.entries(addresses).map(async ([k, a]) => [k, money(await token.balanceOf(a))])));
  const contractBalance = await token.balanceOf(lab.creditAddress);
  const agents = await Promise.all(lab.agentNames.map(async name => {
    const [a, daily] = await Promise.all([c.agents(addresses[name]), c.dailyUsage(addresses[name])]);
    return { name, address: addresses[name], active: a.active, expired: Number(a.expiresAt) <= block.timestamp,
      expiresAt: Number(a.expiresAt), sublimit: money(a.sublimit), perPayment: money(a.perPayment),
      debt: money(a.debt), reserved: money(a.reserved), dailyLimit: money(daily.limit), dailyUsed: money(daily.used) };
  }));
  const logs = await c.queryFilter('*', 0, block.number);
  const events = logs.map(log => ({ block: log.blockNumber, tx: log.transactionHash, name: log.fragment.name,
    args: Object.fromEntries(log.fragment.inputs.map((input, i) => [input.name, String(log.args[i])])) }));
  const reservedEvents = events.filter(e => e.name === 'PaymentReserved');
  const payments = await Promise.all(reservedEvents.map(async e => {
    const p = await c.payments(e.args.id);
    return { id: e.args.id, agent: Object.keys(addresses).find(k => addresses[k] === p.agent) || p.agent,
      merchant: p.merchant, amount: money(p.amount), repaid: money(p.repaid),
      outstanding: money(p.status === 2n ? p.amount - p.repaid : 0n),
      status: ['none', 'reserved', 'paid', 'cancelled', 'expired'][Number(p.status)],
      deadline: Number(p.deadline), tx: e.tx };
  }));
  const paidDebt = payments.reduce((sum, p) => sum + units(p.outstanding), 0n);
  const reserved = payments.filter(p => p.status === 'reserved').reduce((sum, p) => sum + units(p.amount), 0n);
  const agentDebt = agents.reduce((sum, a) => sum + units(a.debt), 0n);
  const agentReserved = agents.reduce((sum, a) => sum + units(a.reserved), 0n);
  return { chainId: 1337, block: block.number, timestamp: block.timestamp, addresses,
    contracts: { credit: lab.creditAddress, token: await token.getAddress() },
    balances, agents, payments, events,
    account: { ...Object.fromEntries(names.map(k => [k, money(raw[k])])),
      available: money(raw.creditLimit - raw.totalDebt - raw.totalReserved), contractBalance: money(contractBalance), ltv: 80 },
    invariants: {
      sharedLimit: raw.totalDebt + raw.totalReserved <= raw.creditLimit,
      custody: contractBalance === raw.collateral + raw.liquidity,
      debtAttribution: paidDebt === raw.totalDebt && agentDebt === raw.totalDebt,
      reservations: reserved === raw.totalReserved && agentReserved === raw.totalReserved,
      fundedReservations: raw.totalReserved <= raw.liquidity,
      collateralCoverage: raw.creditLimit <= raw.collateral * 8000n / 10000n,
      agentLimits: agents.every(a => units(a.debt) + units(a.reserved) <= units(a.sublimit))
    }
  };
}
