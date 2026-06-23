import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import solc from 'solc';

test('deposit factory contract compiles with sweep, refund, and rescue entrypoints', () => {
  const source = readFileSync(new URL('../contracts/DeterministicDepositFactory.sol', import.meta.url), 'utf8');
  const input = {
    language: 'Solidity',
    sources: { 'DeterministicDepositFactory.sol': { content: source } },
    settings: { outputSelection: { '*': { '*': ['abi', 'evm.bytecode.object'] } } },
  };

  const output = JSON.parse(solc.compile(JSON.stringify(input)));
  const errors = (output.errors || []).filter((error: { severity: string }) => error.severity === 'error');
  assert.deepEqual(errors, []);

  const factory = output.contracts['DeterministicDepositFactory.sol'].DeterministicDepositFactory;
  const names = factory.abi.map((item: { name?: string }) => item.name).filter(Boolean);
  assert.ok(names.includes('computeDepositAddress'));
  assert.ok(names.includes('sweep'));
  assert.ok(names.includes('refund'));
  assert.ok(names.includes('rescue'));
  assert.ok(factory.evm.bytecode.object.length > 0);
});
