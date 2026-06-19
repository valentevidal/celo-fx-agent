import assert from 'node:assert/strict';
import test from 'node:test';
import { getAddress } from 'viem';
import {
  computeDepositAddress,
  depositSalt,
  getDepositFactoryAddress,
} from '../src/deposit-address';

test('deposit salt is stable per payment reference', () => {
  assert.equal(depositSalt('PAY-ABC'), depositSalt(' pay-abc '));
  assert.match(depositSalt('PAY-ABC'), /^0x[a-f0-9]{64}$/);
});

test('computes deterministic deposit address from factory and payment reference', () => {
  const factory = getAddress('0x1234567890123456789012345678901234567890');
  const first = computeDepositAddress({
    factory,
    paymentReference: 'PAY-ABC',
    token: getAddress('0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'),
    settlementWallet: getAddress('0x39E0248AfCE7021396CA604f18f3B47Affa25c06'),
  });
  const second = computeDepositAddress({
    factory,
    paymentReference: ' pay-abc ',
    token: getAddress('0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'),
    settlementWallet: getAddress('0x39E0248AfCE7021396CA604f18f3B47Affa25c06'),
  });

  assert.equal(first, second);
  assert.match(first, /^0x[a-fA-F0-9]{40}$/);
});

test('factory address is disabled until configured for a chain', () => {
  assert.equal(getDepositFactoryAddress('arbitrum'), undefined);
});
