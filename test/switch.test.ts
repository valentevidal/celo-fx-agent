import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveBankCode, type RequirementField } from '../src/switch';

const requirements: RequirementField[] = [
  {
    path: 'bank_code',
    option: [
      { code: '000013', name: 'Guaranty Trust Bank' },
      { code: '100004', name: 'Opay' },
      { code: '090405', name: 'Moniepoint Microfinance Bank' },
    ],
  },
];

test('resolves Nigerian bank aliases to Switch bank codes', () => {
  assert.equal(resolveBankCode('GTBank', requirements), '000013');
  assert.equal(resolveBankCode('OPay', requirements), '100004');
  assert.equal(resolveBankCode('Moniepoint', requirements), '090405');
});

test('returns undefined for unsupported banks', () => {
  assert.equal(resolveBankCode('Unknown Bank', requirements), undefined);
});
