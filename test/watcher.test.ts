import assert from 'node:assert/strict';
import test from 'node:test';
import { parseUnits } from 'viem';
import { summarizeEvmTransfersForPayment } from '../src/watcher';

test('summarizes one exact EVM stablecoin transfer as paid', () => {
  const summary = summarizeEvmTransfersForPayment(2, [
    {
      txHash: '0xaaa',
      from: '0x1111111111111111111111111111111111111111',
      token: 'USDC',
      amount: parseUnits('2', 6),
      decimals: 6,
      blockNumber: 10n,
      logIndex: 0,
    },
  ]);

  assert.equal(summary.found, true);
  assert.equal(summary.txHash, '0xaaa');
  assert.equal(summary.token, 'USDC');
  assert.equal(summary.tokenSummary, 'USDC');
});

test('summarizes split USDC and USDT transfers from the same wallet as paid', () => {
  const summary = summarizeEvmTransfersForPayment(2, [
    {
      txHash: '0xaaa',
      from: '0x1111111111111111111111111111111111111111',
      token: 'USDC',
      amount: parseUnits('1', 6),
      decimals: 6,
      blockNumber: 10n,
      logIndex: 0,
    },
    {
      txHash: '0xbbb',
      from: '0x1111111111111111111111111111111111111111',
      token: 'USDT',
      amount: parseUnits('1', 6),
      decimals: 6,
      blockNumber: 11n,
      logIndex: 0,
    },
  ]);

  assert.equal(summary.found, true);
  assert.equal(summary.txHash, '0xaaa,0xbbb');
  assert.equal(summary.token, 'USDC');
  assert.equal(summary.tokenSummary, 'USDC+USDT');
});

test('does not combine transfers from different wallets', () => {
  const summary = summarizeEvmTransfersForPayment(2, [
    {
      txHash: '0xaaa',
      from: '0x1111111111111111111111111111111111111111',
      token: 'USDC',
      amount: parseUnits('1', 6),
      decimals: 6,
      blockNumber: 10n,
      logIndex: 0,
    },
    {
      txHash: '0xbbb',
      from: '0x2222222222222222222222222222222222222222',
      token: 'USDT',
      amount: parseUnits('1', 6),
      decimals: 6,
      blockNumber: 11n,
      logIndex: 0,
    },
  ]);

  assert.equal(summary.found, false);
});
