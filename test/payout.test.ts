import assert from 'node:assert/strict';
import test from 'node:test';
import {
  parseCompletedRefundSourceTxHashes,
  parseWalletTransferPlan,
  pendingRefundTransfers,
} from '../src/payout';

test('parses mixed stablecoin transfer plan from claim metadata', () => {
  const transfers = parseWalletTransferPlan({
    refundTransfers: JSON.stringify([
      { token: 'USDC', amount: '1000000', decimals: 6, txHash: '0xaaa' },
      { token: 'USDT', amount: '1000000', decimals: 6, txHash: '0xbbb' },
    ]),
  });

  assert.deepEqual(transfers, [
    { token: 'USDC', amount: '1000000', decimals: 6, txHash: '0xaaa' },
    { token: 'USDT', amount: '1000000', decimals: 6, txHash: '0xbbb' },
  ]);
});

test('ignores malformed transfer plan metadata', () => {
  assert.deepEqual(parseWalletTransferPlan({ refundTransfers: 'not json' }), []);
  assert.deepEqual(parseWalletTransferPlan({ refundTransfers: JSON.stringify([{ token: 'USDC', amount: '1.5' }]) }), []);
});

test('filters already-refunded source transfers on retry', () => {
  const transfers = parseWalletTransferPlan({
    refundTransfers: JSON.stringify([
      { token: 'USDC', amount: '1000000', txHash: '0xaaa' },
      { token: 'USDT', amount: '1000000', txHash: '0xbbb' },
    ]),
    refundCompletedSourceTxHashes: '0xaaa',
  });
  const completed = parseCompletedRefundSourceTxHashes({ refundCompletedSourceTxHashes: '0xaaa' });

  assert.deepEqual(pendingRefundTransfers(transfers, completed), [
    { token: 'USDT', amount: '1000000', txHash: '0xbbb' },
  ]);
});
