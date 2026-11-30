import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import solc from 'solc';

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let compiled;
export function compile() {
  if (compiled) return compiled;
  const sources = Object.fromEntries(['MockUSD.sol', 'AgentCredit.sol'].map(name =>
    [name, { content: fs.readFileSync(path.join(root, 'contracts', name), 'utf8') }]));
  const result = JSON.parse(solc.compile(JSON.stringify({
    language: 'Solidity', sources,
    settings: { optimizer: { enabled: true, runs: 200 }, evmVersion: 'shanghai',
      outputSelection: { '*': { '*': ['abi', 'evm.bytecode.object'] } } }
  }), { import: name => {
    try { return { contents: fs.readFileSync(path.join(root, 'node_modules', name), 'utf8') }; }
    catch { return { error: `Import not found: ${name}` }; }
  } }));
  const errors = (result.errors || []).filter(e => e.severity === 'error');
  if (errors.length) throw new Error(errors.map(e => e.formattedMessage).join('\n'));
  compiled = Object.fromEntries(['MockUSD', 'AgentCredit'].map(name => {
    const c = result.contracts[`${name}.sol`][name];
    return [name, { abi: c.abi, bytecode: `0x${c.evm.bytecode.object}` }];
  }));
  return compiled;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  fs.mkdirSync(path.join(root, 'artifacts'), { recursive: true });
  for (const [name, artifact] of Object.entries(compile())) {
    fs.writeFileSync(path.join(root, 'artifacts', `${name}.json`), JSON.stringify(artifact, null, 2));
  }
  console.log('Compiled MockUSD and AgentCredit for Shanghai EVM.');
}
