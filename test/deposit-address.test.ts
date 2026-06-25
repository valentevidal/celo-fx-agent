import assert from 'node:assert/strict';
import test from 'node:test';
import { getAddress } from 'viem';
import {
  depositSalt,
  readDepositAddress,
  getDepositFactoryAddress,
} from '../src/deposit-address';

test('deposit salt is stable per payment reference', () => {
  assert.equal(depositSalt('PAY-ABC'), depositSalt(' pay-abc '));
  assert.match(depositSalt('PAY-ABC'), /^0x[a-f0-9]{64}$/);
});

test('reads the deterministic deposit address from the deployed factory', async () => {
  const factory = getAddress('0x1234567890123456789012345678901234567890');
  const expected = getAddress('0x9876543210987654321098765432109876543210');
  const calls: unknown[] = [];
  const result = await readDepositAddress({
    chainId: 'base',
    factory,
    paymentReference: 'PAY-ABC',
    client: {
      readContract: async (request: unknown) => {
        calls.push(request);
        return expected;
      },
    },
  });

  assert.equal(result, expected);
  assert.equal(calls.length, 1);
  assert.deepEqual((calls[0] as any).args, [depositSalt('PAY-ABC')]);
});

test('factory address is disabled until configured for a chain', () => {
  assert.equal(getDepositFactoryAddress('arbitrum'), undefined);
});

test('factory address does not fall back across chains', () => {
  const previousGeneric = process.env.DEPOSIT_FACTORY_ADDRESS;
  const previousArbitrum = process.env.DEPOSIT_FACTORY_ARBITRUM_ADDRESS;
  process.env.DEPOSIT_FACTORY_ADDRESS = '0x1234567890123456789012345678901234567890';
  delete process.env.DEPOSIT_FACTORY_ARBITRUM_ADDRESS;

  try {
    assert.equal(getDepositFactoryAddress('arbitrum'), undefined);
  } finally {
    if (previousGeneric === undefined) {
      delete process.env.DEPOSIT_FACTORY_ADDRESS;
    } else {
      process.env.DEPOSIT_FACTORY_ADDRESS = previousGeneric;
    }
    if (previousArbitrum === undefined) {
      delete process.env.DEPOSIT_FACTORY_ARBITRUM_ADDRESS;
    } else {
      process.env.DEPOSIT_FACTORY_ARBITRUM_ADDRESS = previousArbitrum;
    }
  }
});
