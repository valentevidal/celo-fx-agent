import assert from 'node:assert/strict';
import test from 'node:test';

const originalFetch = globalThis.fetch;
const originalSwitchKey = process.env.SWITCH_SERVICE_KEY;
const originalLiveCurrencies = process.env.LIVE_PAYOUT_CURRENCIES;
const originalSettleyLiveCurrencies = process.env.SETTLEY_LIVE_PAYOUT_CURRENCIES;
const originalSwitchChannel = process.env.SWITCH_CHANNEL;

process.env.SWITCH_SERVICE_KEY = 'switch_test_service_key';

test.after(() => {
  globalThis.fetch = originalFetch;
  if (originalSwitchKey === undefined) {
    delete process.env.SWITCH_SERVICE_KEY;
  } else {
    process.env.SWITCH_SERVICE_KEY = originalSwitchKey;
  }
  if (originalLiveCurrencies === undefined) delete process.env.LIVE_PAYOUT_CURRENCIES;
  else process.env.LIVE_PAYOUT_CURRENCIES = originalLiveCurrencies;
  if (originalSettleyLiveCurrencies === undefined) delete process.env.SETTLEY_LIVE_PAYOUT_CURRENCIES;
  else process.env.SETTLEY_LIVE_PAYOUT_CURRENCIES = originalSettleyLiveCurrencies;
  if (originalSwitchChannel === undefined) delete process.env.SWITCH_CHANNEL;
  else process.env.SWITCH_CHANNEL = originalSwitchChannel;
});

test('refreshCurrencies repopulates CURRENCIES only for approved live Switch bank coverage', async () => {
  const { __resetSwitchCoverageCacheForTests } = await import('../src/switch');
  __resetSwitchCoverageCacheForTests();
  delete process.env.LIVE_PAYOUT_CURRENCIES;
  delete process.env.SETTLEY_LIVE_PAYOUT_CURRENCIES;
  process.env.SWITCH_CHANNEL = 'BANK';

  globalThis.fetch = (async () => new Response(JSON.stringify({
    success: true,
    data: [
      { country: 'NG', currency: 'NGN', channel: ['BANK'], onramp: true },
      { country: 'GH', currency: 'GHS', channel: ['MOBILEMONEY'], onramp: true },
      { country: 'UG', currency: 'UGX', channel: ['MOBILEMONEY'], onramp: true },
      { country: 'AU', currency: 'AUD', channel: ['BANK'], onramp: true },
    ],
  }), { status: 200 })) as typeof fetch;

  const { CURRENCIES, refreshCurrencies } = await import('../src/corridors');
  await refreshCurrencies();

  assert.deepEqual(Object.keys(CURRENCIES).sort(), ['NGN']);
  assert.equal(CURRENCIES.NGN.country, 'Nigeria');
});

test('refreshCurrencies leaves existing data untouched when Switch coverage is unreachable', async () => {
  const { __resetSwitchCoverageCacheForTests } = await import('../src/switch');
  __resetSwitchCoverageCacheForTests();
  process.env.LIVE_PAYOUT_CURRENCIES = 'KES';
  process.env.SWITCH_CHANNEL = 'BANK';

  globalThis.fetch = (async () => new Response(JSON.stringify({
    success: true,
    data: [{ country: 'KE', currency: 'KES', channel: ['BANK'], onramp: true }],
  }), { status: 200 })) as typeof fetch;

  const { CURRENCIES, refreshCurrencies } = await import('../src/corridors');
  await refreshCurrencies();
  assert.deepEqual(Object.keys(CURRENCIES), ['KES']);

  __resetSwitchCoverageCacheForTests();
  globalThis.fetch = (async () => { throw new Error('network down'); }) as typeof fetch;
  await refreshCurrencies();
  assert.deepEqual(Object.keys(CURRENCIES), ['KES'], 'unreachable Switch should not wipe existing currencies');
});

test('minPayoutUsd applies per-corridor overrides with a $10 default', async () => {
  const { minPayoutUsd } = await import('../src/corridors');

  assert.equal(minPayoutUsd('NGN'), 1);
  assert.equal(minPayoutUsd('ngn'), 1, 'lowercase currency code should still match');
  assert.equal(minPayoutUsd('ZAR'), 100);
  assert.equal(minPayoutUsd('KES'), 10);
  assert.equal(minPayoutUsd('GHS'), 10);
});
