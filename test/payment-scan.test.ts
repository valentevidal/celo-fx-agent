import assert from 'node:assert/strict';
import test from 'node:test';
import { getAddress } from 'viem';
import { scanForPaymentClaim } from '../src/payment-scan';
import { computeDepositAddress } from '../src/deposit-address';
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
    paymentLink: '',
    createdAt: 1,
    expiresAt: Date.now() + 60_000,
    ...overrides,
  };
}

test('scans deterministic deposit address and sweeps when matched', async () => {
  const factory = getAddress('0x1234567890123456789012345678901234567890');
  const expectedDepositAddress = computeDepositAddress({ factory, paymentReference: 'PAY-ABC' });
  const calls: string[] = [];

  const result = await scanForPaymentClaim(claim(), {
    getFactoryAddress: () => factory,
    scanDepositAddressForAmount: async (_amount, chainId, depositAddress, token) => {
      calls.push(`${chainId}:${depositAddress}:${token}`);
      return {
        chains: ['base'],
        match: {
          outcome: 'funded',
          payer: '0x1111111111111111111111111111111111111111',
          txHashes: ['0xpay'],
          token: 'USDC',
          tokenSummary: 'USDC',
          unmatchedDeposits: [],
          matchedTransfers: [],
        },
      };
    },
    scanForAmount: async () => {
      throw new Error('fallback scanner should not run');
    },
    sweepDepositAddress: async () => {
      calls.push('sweep');
      return { status: 'swept', txHash: '0xsweep' };
    },
  });

  assert.deepEqual(calls, [`base:${expectedDepositAddress}:USDC`, 'sweep']);
  assert.equal(result.scan.match.outcome, 'funded');
  assert.equal(result.depositAddress, expectedDepositAddress);
  assert.equal(result.sweep?.status, 'swept');
});

test('scans and sweeps Arbitrum deterministic deposit addresses when configured', async () => {
  const factory = getAddress('0x1234567890123456789012345678901234567890');
  const expectedDepositAddress = computeDepositAddress({ factory, paymentReference: 'PAY-ABC' });
  const calls: string[] = [];

  const result = await scanForPaymentClaim(claim({ sourceChain: 'arbitrum', sourceToken: 'USDC' }), {
    getFactoryAddress: (chainId) => chainId === 'arbitrum' ? factory : undefined,
    scanDepositAddressForAmount: async (_amount, chainId, depositAddress, token) => {
      calls.push(`${chainId}:${depositAddress}:${token}`);
      return {
        chains: ['arbitrum'],
        match: {
          outcome: 'funded',
          payer: '0x1111111111111111111111111111111111111111',
          txHashes: ['0xpay'],
          token: 'USDC',
          tokenSummary: 'USDC',
          unmatchedDeposits: [],
          matchedTransfers: [],
        },
      };
    },
    scanForAmount: async () => {
      throw new Error('fallback scanner should not run');
    },
    sweepDepositAddress: async (opts) => {
      calls.push(`sweep:${opts.chainId}:${opts.tokenSymbol}`);
      return { status: 'swept', txHash: '0xsweep' };
    },
  });

  assert.deepEqual(calls, [`arbitrum:${expectedDepositAddress}:USDC`, 'sweep:arbitrum:USDC']);
  assert.equal(result.scan.match.outcome, 'funded');
  assert.equal(result.depositAddress, expectedDepositAddress);
  assert.equal(result.sweep?.status, 'swept');
});

test('blocks deterministic deposit funding when sweep does not succeed', async () => {
  let fallbackRan = false;
  const result = await scanForPaymentClaim(claim(), {
    getFactoryAddress: () => getAddress('0x1234567890123456789012345678901234567890'),
    scanDepositAddressForAmount: async () => ({
      chains: ['base'],
      match: {
        outcome: 'funded',
        payer: '0x1111111111111111111111111111111111111111',
        txHashes: ['0xpay'],
        token: 'USDC',
        tokenSummary: 'USDC',
        unmatchedDeposits: [],
        matchedTransfers: [],
      },
    }),
    scanForAmount: async () => {
      fallbackRan = true;
      throw new Error('fallback scanner should not run after vault match');
    },
    sweepDepositAddress: async () => ({ status: 'skipped', reason: 'missing_operator_key' }),
  });

  assert.equal(result.scan.match.outcome, 'unmatched');
  assert.equal(result.sweep?.status, 'skipped');
  assert.equal(result.blockedReason, 'sweep_not_completed');
  assert.equal(fallbackRan, false);
});

test('falls back to shared-wallet scan when no deterministic address matches', async () => {
  const result = await scanForPaymentClaim(claim(), {
    getFactoryAddress: () => getAddress('0x1234567890123456789012345678901234567890'),
    scanDepositAddressForAmount: async () => ({
      chains: ['base'],
      match: {
        outcome: 'unmatched',
        txHashes: [],
        unmatchedDeposits: [],
        matchedTransfers: [],
      },
    }),
    scanForAmount: async () => ({
      chains: ['base'],
      match: {
        outcome: 'funded',
        payer: '0x2222222222222222222222222222222222222222',
        txHashes: ['0xfallback'],
        token: 'USDC',
        tokenSummary: 'USDC',
        unmatchedDeposits: [],
        matchedTransfers: [],
      },
    }),
    sweepDepositAddress: async () => {
      throw new Error('unmatched deposit address must not sweep');
    },
  });

  assert.equal(result.scan.match.outcome, 'funded');
  assert.equal(result.scan.match.txHashes[0], '0xfallback');
  assert.equal(result.sweep, undefined);
});
