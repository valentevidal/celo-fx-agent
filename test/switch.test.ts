import assert from 'node:assert/strict';
import test from 'node:test';
import { type Claim } from '../src/state';
import type { RequirementField } from '../src/switch';

const originalFetch = globalThis.fetch;
const originalSwitchKey = process.env.SWITCH_SERVICE_KEY;

process.env.SWITCH_SERVICE_KEY = 'switch_test_service_key';

test.after(() => {
  globalThis.fetch = originalFetch;
  if (originalSwitchKey === undefined) {
    delete process.env.SWITCH_SERVICE_KEY;
  } else {
    process.env.SWITCH_SERVICE_KEY = originalSwitchKey;
  }
});

const requirements: RequirementField[] = [
  {
    path: 'bank_code',
    option: [
      { code: '000013', name: 'Guaranty Trust Bank' },
      { code: '100004', name: 'Opay' },
      { code: '090405', name: 'Moniepoint Microfinance Bank' },
    ],
  },
];

test('resolveBankCode prefers live institutions before aliases', async () => {
  const { resolveBankCode } = await import('../src/switch');
  assert.equal(
    resolveBankCode('Guaranty Trust Bank Plc', requirements, [{ code: '058', name: 'Guaranty Trust Bank Plc', country: 'NG' }]),
    '058',
  );
  assert.equal(resolveBankCode('GTBank', requirements), '000013');
  assert.equal(resolveBankCode('Unknown Bank', requirements), undefined);
});

test('resolveBankCode does not apply Nigerian aliases to non-NGN corridors', async () => {
  const { resolveBankCode } = await import('../src/switch');
  // "GTBank" only resolves via the hardcoded NG alias table — for a KES claim it
  // must come from Switch's own institution list instead, not a Nigerian guess.
  assert.equal(resolveBankCode('GTBank', requirements, [], 'KES'), undefined);
  assert.equal(
    resolveBankCode('Equity Bank', requirements, [{ code: '68', name: 'Equity Bank', country: 'KE' }], 'KES'),
    '68',
  );
});

test('initiateSwitchBankPayout validates asset and applies institution lookup result', async () => {
  const { __resetSwitchCoverageCacheForTests } = await import('../src/switch');
  __resetSwitchCoverageCacheForTests();

  const calls: Array<{ url: string; init: RequestInit }> = [];
  globalThis.fetch = (async (input: URL | RequestInfo, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init: init || {} });

    if (url.endsWith('/asset')) {
      return new Response(JSON.stringify({
        success: true,
        data: [{ id: 'base:usdc', offramp_supported: true }],
      }), { status: 200 });
    }
    if (url.includes('/coverage?')) {
      return new Response(JSON.stringify({
        success: true,
        data: [{ country: 'NG', currency: 'NGN', channel: ['BANK'], onramp: true }],
      }), { status: 200 });
    }
    if (url.includes('/beneficiary/requirement?')) {
      return new Response(JSON.stringify({
        success: true,
        data: [{ path: 'bank_code', required: true }],
      }), { status: 200 });
    }
    if (url.includes('/institution?')) {
      return new Response(JSON.stringify({
        success: true,
        data: [{ code: '058', name: 'Guaranty Trust Bank Plc', country: 'NG' }],
      }), { status: 200 });
    }
    if (url.endsWith('/institution/lookup')) {
      return new Response(JSON.stringify({
        success: true,
        data: {
          bank_code: '058',
          account_number: '3048915627',
          account_name: 'Chinonso Adeyemi',
        },
      }), { status: 200 });
    }
    if (url.endsWith('/offramp/initiate')) {
      return new Response(JSON.stringify({
        success: true,
        data: {
          status: 'AWAITING_DEPOSIT',
          reference: 'switch-ref-1',
          deposit: {
            address: '0x3131b6f6a32751C9d99C1710e357A6C4297d17Bc',
            amount: 10,
            asset: 'base:usdc',
          },
        },
      }), { status: 200 });
    }
    return new Response(JSON.stringify({ message: 'not mocked' }), { status: 404 });
  }) as typeof fetch;

  const { initiateSwitchBankPayout } = await import('../src/switch');
  const claim: Claim = {
    id: 'STL-TEST123456',
    code: 'STL-TEST123456',
    senderChatId: 1001,
    senderName: 'Temisan',
    amountUsd: 10,
    sourceChain: 'celo',
    sourceToken: 'USDT',
    sourceTxHash: '0xtest',
    currency: 'NGN',
    country: 'Nigeria',
    status: 'funded',
    paymentLink: 'https://example.com/pay',
    createdAt: Date.now(),
    expiresAt: Date.now() + 60_000,
  };

  const payout = await initiateSwitchBankPayout(claim, {
    bank: 'Guaranty Trust Bank Plc',
    accountNumber: '3048915627',
    accountName: 'Unknown',
  });

  assert.equal(payout.reference, 'switch-ref-1');
  assert.equal(payout.depositAsset, 'base:usdc');

  const initiateRequest = calls.find((call) => call.url.endsWith('/offramp/initiate'));
  assert.ok(initiateRequest);
  const body = JSON.parse(String(initiateRequest?.init.body || '{}'));
  assert.equal(body.asset, 'base:usdc');
  assert.equal(body.beneficiary.bank_code, '058');
  assert.equal(body.beneficiary.account_number, '3048915627');
  assert.equal(body.beneficiary.holder_name, 'Chinonso Adeyemi');

  const headers = initiateRequest?.init.headers as Record<string, string>;
  assert.equal(headers['x-service-key'], 'switch_test_service_key');
});

test('initiateSwitchBankPayout resolves a non-NGN claim to its own country/currency instead of the configured default', async () => {
  const { __resetSwitchCoverageCacheForTests } = await import('../src/switch');
  __resetSwitchCoverageCacheForTests();

  const calls: Array<{ url: string; init: RequestInit }> = [];
  globalThis.fetch = (async (input: URL | RequestInfo, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init: init || {} });

    if (url.endsWith('/asset')) {
      return new Response(JSON.stringify({
        success: true,
        data: [{ id: 'base:usdc', offramp_supported: true }],
      }), { status: 200 });
    }
    if (url.includes('/coverage?')) {
      return new Response(JSON.stringify({
        success: true,
        data: [{ country: 'KE', currency: 'KES', channel: ['MOBILEMONEY', 'BANK'], onramp: true }],
      }), { status: 200 });
    }
    if (url.includes('/beneficiary/requirement?')) {
      return new Response(JSON.stringify({ success: true, data: [] }), { status: 200 });
    }
    if (url.includes('/institution?')) {
      return new Response(JSON.stringify({
        success: true,
        data: [{ code: '68', name: 'Equity Bank', country: 'KE' }],
      }), { status: 200 });
    }
    if (url.endsWith('/institution/lookup')) {
      return new Response(JSON.stringify({
        success: true,
        data: { bank_code: '68', account_number: '0123456789', account_name: 'Wanjiru Kamau' },
      }), { status: 200 });
    }
    if (url.endsWith('/offramp/initiate')) {
      return new Response(JSON.stringify({
        success: true,
        data: {
          status: 'AWAITING_DEPOSIT',
          reference: 'switch-ref-ke-1',
          deposit: { address: '0x3131b6f6a32751C9d99C1710e357A6C4297d17Bc', amount: 10, asset: 'base:usdc' },
        },
      }), { status: 200 });
    }
    return new Response(JSON.stringify({ message: 'not mocked' }), { status: 404 });
  }) as typeof fetch;

  const { initiateSwitchBankPayout } = await import('../src/switch');
  const claim: Claim = {
    id: 'STL-KE0001',
    code: 'STL-KE0001',
    senderChatId: 1002,
    senderName: 'Temisan',
    amountUsd: 10,
    sourceChain: 'celo',
    sourceToken: 'USDT',
    sourceTxHash: '0xtest2',
    currency: 'KES',
    country: 'Kenya',
    status: 'funded',
    paymentLink: 'https://example.com/pay',
    createdAt: Date.now(),
    expiresAt: Date.now() + 60_000,
  };

  const payout = await initiateSwitchBankPayout(claim, {
    bank: 'Equity Bank',
    accountNumber: '0123456789',
    accountName: 'Unknown',
  });

  assert.equal(payout.reference, 'switch-ref-ke-1');

  const institutionRequest = calls.find((call) => call.url.includes('/institution?'));
  assert.ok(institutionRequest);
  const institutionUrl = new URL(institutionRequest!.url);
  assert.equal(institutionUrl.searchParams.get('country'), 'KE');
  assert.equal(institutionUrl.searchParams.get('currency'), 'KES');

  const initiateRequest = calls.find((call) => call.url.endsWith('/offramp/initiate'));
  const body = JSON.parse(String(initiateRequest?.init.body || '{}'));
  assert.equal(body.country, 'KE');
  assert.equal(body.currency, 'KES');
  assert.equal(body.beneficiary.bank_code, '68');
});

test('fetchSwitchCoverage parses live coverage data and caches it', async () => {
  const { fetchSwitchCoverage, __resetSwitchCoverageCacheForTests } = await import('../src/switch');
  __resetSwitchCoverageCacheForTests();

  let callCount = 0;
  globalThis.fetch = (async (input: URL | RequestInfo) => {
    callCount += 1;
    assert.ok(String(input).includes('/coverage?direction=offramp'));
    return new Response(JSON.stringify({
      success: true,
      data: [
        { country: 'ng', currency: 'ngn', channel: 'BANK', onramp: true },
        { country: 'GH', currency: 'GHS', channels: ['MOBILEMONEY'], onramp: true },
        { country: 'ZZ' }, // missing currency — should be dropped
      ],
    }), { status: 200 });
  }) as typeof fetch;

  const first = await fetchSwitchCoverage();
  assert.equal(first.length, 2);
  assert.deepEqual(first[0], { country: 'NG', currency: 'NGN', channel: ['BANK'], onramp: true });
  assert.deepEqual(first[1], { country: 'GH', currency: 'GHS', channel: ['MOBILEMONEY'], onramp: true });

  const second = await fetchSwitchCoverage();
  assert.equal(second.length, 2);
  assert.equal(callCount, 1, 'second call should be served from cache, not refetched');
});

test('fetchSwitchCoverage serves stale cache instead of throwing on a transient Switch outage', async () => {
  const { fetchSwitchCoverage, __resetSwitchCoverageCacheForTests, __expireSwitchCoverageCacheForTests } = await import('../src/switch');
  __resetSwitchCoverageCacheForTests();

  globalThis.fetch = (async () => new Response(JSON.stringify({
    success: true,
    data: [{ country: 'KE', currency: 'KES', channel: ['BANK'], onramp: true }],
  }), { status: 200 })) as typeof fetch;
  const first = await fetchSwitchCoverage();
  assert.equal(first.length, 1);

  __expireSwitchCoverageCacheForTests();
  globalThis.fetch = (async () => { throw new Error('network down'); }) as typeof fetch;
  const stale = await fetchSwitchCoverage();
  assert.deepEqual(stale, first);
});
