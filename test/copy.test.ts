import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

test('sender flow does not ask for relationship or purpose before payment', () => {
  const source = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
  const forbiddenSenderCopy = [
    'Recipient name, relationship, purpose',
    'Before payment, please tell me who is receiving the money and why',
    'Before payment, tell me who is receiving the money and why',
    'Ada Okafor, mother, family support',
  ];

  for (const copy of forbiddenSenderCopy) {
    assert.equal(source.includes(copy), false, `Unexpected sender hard-stop copy: ${copy}`);
  }
});

test('payment confirmation and payout paths do not use simulation/demo fallbacks', () => {
  const source = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
  const forbiddenFlowCopy = [
    '0xSIMULATED...',
    'Demo payout recorded.',
    'For demo purposes, simulate a successful payment detection',
  ];

  for (const copy of forbiddenFlowCopy) {
    assert.equal(source.includes(copy), false, `Unexpected simulated/demo flow copy: ${copy}`);
  }
});
