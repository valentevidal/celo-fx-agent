import assert from 'node:assert/strict';
import test from 'node:test';
import { buildPaymentAddress, resolvePaymentAddressSelection } from '../src/payment-address';
import { type Claim } from '../src/state';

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

test('builds deterministic Base USDC deposit address response', () => {
  const result = buildPaymentAddress({
    claim: claim(),
    factoryAddress: '0x1234567890123456789012345678901234567890',
  });

  assert.equal(result.chain, 'base');
  assert.equal(result.token, 'USDC');
  assert.equal(result.amountUsd, 10);
  assert.equal(result.paymentReference, 'PAY-ABC');
  assert.match(result.depositAddress, /^0x[a-fA-F0-9]{40}$/);
});

test('builds deterministic Arbitrum USDC deposit address response', () => {
  const result = buildPaymentAddress({
    claim: claim({ sourceChain: 'arbitrum', sourceToken: 'USDC' }),
    factoryAddress: '0x1234567890123456789012345678901234567890',
  });

  assert.equal(result.chain, 'arbitrum');
  assert.equal(result.token, 'USDC');
  assert.equal(result.amountUsd, 10);
  assert.equal(result.paymentReference, 'PAY-ABC');
  assert.match(result.depositAddress, /^0x[a-fA-F0-9]{40}$/);
});

test('resolves a requested deterministic payment asset and returns claim updates', () => {
  const result = resolvePaymentAddressSelection({
    claim: claim(),
    requestedChain: 'arbitrum',
    requestedToken: 'USDC',
    factoryAddress: '0x1234567890123456789012345678901234567890',
  });

  assert.equal(result.response.chain, 'arbitrum');
  assert.equal(result.response.token, 'USDC');
  assert.deepEqual(result.claimUpdates, {
    sourceChain: 'arbitrum',
    sourceToken: 'USDC',
  });
});

test('does not return claim updates when requested asset already matches', () => {
  const result = resolvePaymentAddressSelection({
    claim: claim({ sourceChain: 'base', sourceToken: 'USDC' }),
    requestedChain: 'base',
    requestedToken: 'USDC',
    factoryAddress: '0x1234567890123456789012345678901234567890',
  });

  assert.equal(result.response.chain, 'base');
  assert.equal(result.response.token, 'USDC');
  assert.equal(result.claimUpdates, undefined);
});

test('rejects non-pending or expired payment claims', () => {
  assert.throws(() => buildPaymentAddress({
    claim: claim({ status: 'funded' }),
    factoryAddress: '0x1234567890123456789012345678901234567890',
  }), /not awaiting payment/);

  assert.throws(() => buildPaymentAddress({
    claim: claim({ expiresAt: Date.now() - 1 }),
    factoryAddress: '0x1234567890123456789012345678901234567890',
  }), /expired/);
});

test('rejects deterministic payment assets that are not enabled', () => {
  assert.throws(() => buildPaymentAddress({
    claim: claim({ sourceChain: 'celo', sourceToken: 'USDC' }),
    factoryAddress: '0x1234567890123456789012345678901234567890',
  }), /only active for Base or Arbitrum USDC/);

  assert.throws(() => resolvePaymentAddressSelection({
    claim: claim(),
    requestedChain: 'solana',
    requestedToken: 'USDC',
    factoryAddress: '0x1234567890123456789012345678901234567890',
  }), /only active for Base or Arbitrum USDC/);

  assert.throws(() => resolvePaymentAddressSelection({
    claim: claim(),
    requestedChain: 'base',
    requestedToken: 'USDT',
    factoryAddress: '0x1234567890123456789012345678901234567890',
  }), /only active for Base or Arbitrum USDC/);
});
