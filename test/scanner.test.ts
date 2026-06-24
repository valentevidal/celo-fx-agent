import assert from 'node:assert/strict';
import test from 'node:test';
import { parseUnits } from 'viem';
import { getEvmChain } from '../src/chains';
import {
  classifyTreasuryTopupDeposit,
  matchPayment,
  scanEvmChain,
  TREASURY_TOPUP_MATCH_CODE,
  type DepositCandidate,
} from '../src/scanner';

// Helpers
function cand(
  from: string,
  amount: number,
  opts: { txHash?: string; token?: string; blockNumber?: number; logIndex?: number } = {},
): DepositCandidate {
  return {
    txHash: opts.txHash ?? '0xaaa',
    from,
    token: opts.token ?? 'USDC',
    amount: parseUnits(String(amount), 6),
    decimals: 6,
    blockNumber: BigInt(opts.blockNumber ?? 10),
    logIndex: opts.logIndex ?? 0,
  };
}

const WALLET_A = '0x1111111111111111111111111111111111111111';
const WALLET_B = '0x2222222222222222222222222222222222222222';

test('classifies allowlisted treasury deposits with the reserved non-claim marker', () => {
  assert.equal(
    classifyTreasuryTopupDeposit(
      { from_address: WALLET_A },
      WALLET_A,
    ),
    TREASURY_TOPUP_MATCH_CODE,
  );
});

test('never classifies customer deposits or an empty treasury allowlist as top-ups', () => {
  assert.equal(classifyTreasuryTopupDeposit({ from_address: WALLET_B }, WALLET_A), undefined);
  assert.equal(classifyTreasuryTopupDeposit({ from_address: WALLET_A }, ''), undefined);
  assert.equal(classifyTreasuryTopupDeposit({ from_address: WALLET_A }, undefined), undefined);
});

test('shared-wallet scanner fails closed before RPC access when escrow is not configured', async () => {
  const chain = getEvmChain('base')!;
  const originalGetBlockNumber = chain.client.getBlockNumber;
  let rpcCalled = false;
  (chain.client as any).getBlockNumber = async () => {
    rpcCalled = true;
    throw new Error('RPC must not be called');
  };

  try {
    assert.equal(await scanEvmChain('base'), null);
    assert.equal(rpcCalled, false);
  } finally {
    (chain.client as any).getBlockNumber = originalGetBlockNumber;
  }
});

// ─── Exact match (backward compatible) ───────────────────────────────

test('exact amount funds the claim', () => {
  const result = matchPayment(10, [cand(WALLET_A, 10)]);
  assert.equal(result.outcome, 'funded');
  assert.equal(result.payer, WALLET_A);
});

test('split transfers from the same wallet summing to exact funds the claim', () => {
  const result = matchPayment(10, [
    cand(WALLET_A, 4, { txHash: '0x1' }),
    cand(WALLET_A, 6, { txHash: '0x2' }),
  ]);
  assert.equal(result.outcome, 'funded');
  assert.equal(result.txHashes.join(','), '0x1,0x2');
});

test('transfers from different wallets do not combine', () => {
  const result = matchPayment(10, [
    cand(WALLET_A, 5),
    cand(WALLET_B, 5),
  ]);
  assert.equal(result.outcome, 'unmatched');
});

test('payment reference deterministically selects the intended transfer from the same wallet', () => {
  const first = cand(WALLET_A, 10, { txHash: '0xpay1', blockNumber: 10, logIndex: 0 });
  const second = cand(WALLET_A, 10, { txHash: '0xpay2', blockNumber: 11, logIndex: 0 });
  first.paymentReference = 'PAY-FIRST';
  second.paymentReference = 'PAY-SECOND';

  const result = matchPayment(10, [first, second], undefined, 'PAY-SECOND');

  assert.equal(result.outcome, 'funded');
  assert.equal(result.txHashes.join(','), '0xpay2');
  assert.equal(result.matchedTransfers.length, 1);
  assert.equal(result.matchedTransfers[0].paymentReference, 'PAY-SECOND');
});

// ─── Tolerance / near match ──────────────────────────────────────────

test('within ±$0.01 tolerance funds the claim (over by a fraction)', () => {
  const result = matchPayment(10, [cand(WALLET_A, 10.005)]);
  assert.equal(result.outcome, 'funded');
});

test('within ±$0.01 tolerance funds the claim (under by a fraction)', () => {
  const result = matchPayment(10, [cand(WALLET_A, 9.996)]);
  assert.equal(result.outcome, 'funded');
});

test('exactly at tolerance boundary funds the claim', () => {
  const result = matchPayment(10, [cand(WALLET_A, 10.01)]);
  assert.equal(result.outcome, 'funded');
});

// ─── Overpayment ─────────────────────────────────────────────────────
// Overpayments are only accepted when expectedPayer matches. Without it
// (unattended scan), overpay is rejected to avoid consuming unrelated transfers.

test('overpay beyond tolerance is caught as overpayment when expectedPayer matches', () => {
  const result = matchPayment(10, [cand(WALLET_A, 11)], WALLET_A);
  assert.equal(result.outcome, 'overpayment');
  assert.equal(result.payer, WALLET_A);
  assert.equal(result.overpayUsd, 1);
});

test('overpay from a larger amount is caught when expectedPayer matches', () => {
  const result = matchPayment(5, [cand(WALLET_A, 50)], WALLET_A);
  assert.equal(result.outcome, 'overpayment');
  assert.equal(result.overpayUsd, 45);
});

test('split transfers that overshoot are caught as overpayment with expectedPayer', () => {
  const result = matchPayment(10, [
    cand(WALLET_A, 6, { txHash: '0x1' }),
    cand(WALLET_A, 7, { txHash: '0x2' }),
  ], WALLET_A);
  assert.equal(result.outcome, 'overpayment');
  assert.equal(result.overpayUsd, 3);
});

test('overpay without expectedPayer is rejected (not consumed by unattended scan)', () => {
  const result = matchPayment(5, [cand(WALLET_A, 50)]);
  assert.equal(result.outcome, 'unmatched');
});

test('overpay from wrong wallet is rejected even with expectedPayer', () => {
  const result = matchPayment(10, [cand(WALLET_B, 50)], WALLET_A);
  assert.equal(result.outcome, 'unmatched');
});

// ─── Underpayment ────────────────────────────────────────────────────

test('underpay below tolerance is unmatched (partial, waiting for more)', () => {
  const result = matchPayment(10, [cand(WALLET_A, 3)]);
  assert.equal(result.outcome, 'unmatched');
});

// ─── Unmatched deposits surface for ledger ───────────────────────────

test('all candidates returned for the ledger regardless of match outcome', () => {
  const result = matchPayment(10, [
    cand(WALLET_A, 10),
    cand(WALLET_B, 7),
  ]);
  // Wallet A funds; wallet B is an unmatched deposit to be ledgered.
  assert.equal(result.outcome, 'funded');
  assert.equal(result.unmatchedDeposits.length, 1);
  assert.equal(result.unmatchedDeposits[0].from, WALLET_B);
});

test('overpay still returns unmatched deposits from other wallets', () => {
  const result = matchPayment(10, [
    cand(WALLET_A, 11),
    cand(WALLET_B, 5),
  ], WALLET_A);
  assert.equal(result.outcome, 'overpayment');
  assert.equal(result.unmatchedDeposits.length, 1);
  assert.equal(result.unmatchedDeposits[0].from, WALLET_B);
});

test('empty candidates is unmatched', () => {
  const result = matchPayment(10, []);
  assert.equal(result.outcome, 'unmatched');
  assert.equal(result.unmatchedDeposits.length, 0);
});
