import assert from 'node:assert/strict';
import test from 'node:test';
import { buildPaymentAddress, resolvePaymentAddressSelection } from '../src/payment-address';
import { type Claim } from '../src/state';

const factoryAddress = '0x1234567890123456789012345678901234567890' as const;
const factoryDepositAddress = '0x9876543210987654321098765432109876543210' as const;
const factoryClient = {
  readContract: async () => factoryDepositAddress,
};

function claim(overrides: Partial<Claim> = {}): Claim {
  return {
    id: 'PAY-ABC',
    code: 'PAY-ABC',
    senderChatId: 1,
    amountUsd: 10,
    sourceChain: 'base',
    sourceToken: 'USDC',
    sourceTxHash: '',
    currency: 'NGN',
    country: 'Nigeria',
    status: 'pending',
    paymentLink: 'https://example.com/pay',
    createdAt: 1,
    expiresAt: Date.now() + 60_000,
    ...overrides,
  };
}

test('builds deterministic Base USDC deposit address response', async () => {
  const result = await buildPaymentAddress({
    claim: claim(),
    factoryAddress,
    factoryClient,
  });

  assert.equal(result.chain, 'base');
  assert.equal(result.token, 'USDC');
  assert.equal(result.amountUsd, 10);
  assert.equal(result.paymentReference, 'PAY-ABC');
  assert.equal(result.depositAddress, factoryDepositAddress);
});

test('builds deterministic Arbitrum USDC deposit address response', async () => {
  const result = await buildPaymentAddress({
    claim: claim({ sourceChain: 'arbitrum', sourceToken: 'USDC' }),
    factoryAddress,
    factoryClient,
  });

  assert.equal(result.chain, 'arbitrum');
  assert.equal(result.token, 'USDC');
  assert.equal(result.amountUsd, 10);
  assert.equal(result.paymentReference, 'PAY-ABC');
  assert.equal(result.depositAddress, factoryDepositAddress);
});

test('resolves a requested deterministic payment asset and returns claim updates', async () => {
  const result = await resolvePaymentAddressSelection({
    claim: claim(),
    requestedChain: 'arbitrum',
    requestedToken: 'USDC',
    factoryAddress,
    factoryClient,
  });

  assert.equal(result.response.chain, 'arbitrum');
  assert.equal(result.response.token, 'USDC');
  assert.deepEqual(result.claimUpdates, {
    sourceChain: 'arbitrum',
    sourceToken: 'USDC',
  });
});

test('does not return claim updates when requested asset already matches', async () => {
  const result = await resolvePaymentAddressSelection({
    claim: claim({ sourceChain: 'base', sourceToken: 'USDC' }),
    requestedChain: 'base',
    requestedToken: 'USDC',
    factoryAddress,
    factoryClient,
  });

  assert.equal(result.response.chain, 'base');
  assert.equal(result.response.token, 'USDC');
  assert.equal(result.claimUpdates, undefined);
});

test('rejects non-pending or expired payment claims', async () => {
  await assert.rejects(() => buildPaymentAddress({
    claim: claim({ status: 'funded' }),
    factoryAddress,
    factoryClient,
  }), /not awaiting payment/);

  await assert.rejects(() => buildPaymentAddress({
    claim: claim({ expiresAt: Date.now() - 1 }),
    factoryAddress,
    factoryClient,
  }), /expired/);
});

test('rejects deterministic payment assets that are not enabled', async () => {
  await assert.rejects(() => buildPaymentAddress({
    claim: claim({ sourceChain: 'celo', sourceToken: 'USDC' }),
    factoryAddress,
    factoryClient,
  }), /only active for Base or Arbitrum USDC/);

  await assert.rejects(() => resolvePaymentAddressSelection({
    claim: claim(),
    requestedChain: 'solana',
    requestedToken: 'USDC',
    factoryAddress,
    factoryClient,
  }), /only active for Base or Arbitrum USDC/);

  await assert.rejects(() => resolvePaymentAddressSelection({
    claim: claim(),
    requestedChain: 'base',
    requestedToken: 'USDT',
    factoryAddress,
    factoryClient,
  }), /only active for Base or Arbitrum USDC/);
});
