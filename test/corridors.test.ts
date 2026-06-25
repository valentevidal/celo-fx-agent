import assert from 'node:assert/strict';
import test from 'node:test';
import { buildLiveCurrencies, supportedCurrencyList } from '../src/corridors';

test('live payout corridors default to Nigeria only', () => {
  assert.deepEqual(Object.keys(buildLiveCurrencies()), ['NGN']);
  const list = supportedCurrencyList();
  assert.match(list, /Nigeria \(NGN\)/);
  assert.doesNotMatch(list, /Australia|Eurozone/);
});

test('future corridors must be explicitly enabled', () => {
  assert.deepEqual(Object.keys(buildLiveCurrencies('NGN,EUR,AUD')), ['NGN', 'EUR', 'AUD']);
});
