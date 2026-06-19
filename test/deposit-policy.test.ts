import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEPOSIT_REFUND_DELAY_MS,
  classifyDepositAction,
  deriveDepositSalt,
} from '../src/deposit-policy';

test('derives stable salts for payment deposit addresses', () => {
  assert.equal(deriveDepositSalt('PAY-ABC'), deriveDepositSalt(' pay-abc '));
  assert.match(deriveDepositSalt('PAY-ABC'), /^0x[a-f0-9]{64}$/);
});

test('credits exact Base USDC deposits to the expected payment address', () => {
  const action = classifyDepositAction({
    expectedChain: 'base',
    observedChain: 'base',
    expectedToken: 'USDC',
    observedToken: 'USDC',
    expectedAmountUsd: 25,
    observedAmountUsd: 25,
    expectedDepositAddress: '0x1111111111111111111111111111111111111111',
    observedToAddress: '0x1111111111111111111111111111111111111111',
    senderKind: 'eoa',
    detectedAt: 1_000,
    now: 2_000,
  });

  assert.equal(action.kind, 'credit');
});

test('sends wrong chain or token to manual review', () => {
  const action = classifyDepositAction({
    expectedChain: 'base',
    observedChain: 'arbitrum',
    expectedToken: 'USDC',
    observedToken: 'USDT',
    expectedAmountUsd: 25,
    observedAmountUsd: 25,
    expectedDepositAddress: '0x1111111111111111111111111111111111111111',
    observedToAddress: '0x1111111111111111111111111111111111111111',
    senderKind: 'eoa',
    detectedAt: 1_000,
    now: 2_000,
  });

  assert.equal(action.kind, 'manual_review');
  assert.match(action.reason, /wrong_chain/);
  assert.match(action.reason, /wrong_token/);
});

test('does not auto-refund before the 20 minute refund delay', () => {
  const action = classifyDepositAction({
    expectedChain: 'base',
    observedChain: 'base',
    expectedToken: 'USDC',
    observedToken: 'USDC',
    expectedAmountUsd: 25,
    observedAmountUsd: 20,
    expectedDepositAddress: '0x1111111111111111111111111111111111111111',
    observedToAddress: '0x1111111111111111111111111111111111111111',
    senderKind: 'eoa',
    detectedAt: 1_000,
    now: 1_000 + DEPOSIT_REFUND_DELAY_MS - 1,
  });

  assert.equal(action.kind, 'wait');
});

test('allows auto-refund only for aged EOA deposits', () => {
  const action = classifyDepositAction({
    expectedChain: 'base',
    observedChain: 'base',
    expectedToken: 'USDC',
    observedToken: 'USDC',
    expectedAmountUsd: 25,
    observedAmountUsd: 20,
    expectedDepositAddress: '0x1111111111111111111111111111111111111111',
    observedToAddress: '0x1111111111111111111111111111111111111111',
    senderKind: 'eoa',
    detectedAt: 1_000,
    now: 1_000 + DEPOSIT_REFUND_DELAY_MS,
  });

  assert.equal(action.kind, 'auto_refund');
});

test('keeps contract and custodial senders in manual review instead of auto-refund', () => {
  for (const senderKind of ['contract', 'custodial'] as const) {
    const action = classifyDepositAction({
      expectedChain: 'base',
      observedChain: 'base',
      expectedToken: 'USDC',
      observedToken: 'USDC',
      expectedAmountUsd: 25,
      observedAmountUsd: 20,
      expectedDepositAddress: '0x1111111111111111111111111111111111111111',
      observedToAddress: '0x1111111111111111111111111111111111111111',
      senderKind,
      detectedAt: 1_000,
      now: 1_000 + DEPOSIT_REFUND_DELAY_MS,
    });

    assert.equal(action.kind, 'manual_review');
    assert.equal(action.reason, `unsafe_refund_sender:${senderKind}`);
  }
});
