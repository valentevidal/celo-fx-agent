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

function makeClaim(currency: string, country: string): Claim {
  return {
    id: 'STL-TEST123456',
    code: 'STL-TEST123456',
    senderChatId: 1001,
    senderName: 'Temisan',
    amountUsd: 10,
    sourceChain: 'celo',
    sourceToken: 'USDT',
    sourceTxHash: '0xtest',
    currency,
    country,
    status: 'funded',
    paymentLink: 'https://example.com/pay',
    createdAt: Date.now(),
    expiresAt: Date.now() + 60_000,
  };
}

function mockSwitchFetch(coverage: Array<{ country: string; currency: string | string[]; channel: string[]; onramp: boolean }>) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  globalThis.fetch = (async (input: URL | RequestInfo, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init: init || {} });

    if (url.includes('/coverage?')) {
      return new Response(JSON.stringify({ success: true, data: coverage }), { status: 200 });
    }
    if (url.endsWith('/asset')) {
      return new Response(JSON.stringify({
        success: true,
        data: [{ id: 'base:usdc', offramp_supported: true }],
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
  return calls;
}

test('initiateSwitchBankPayout resolves the live country/currency for the claim corridor', async () => {
  const { __resetSwitchCoverageCacheForTests } = await import('../src/switch');
  __resetSwitchCoverageCacheForTests();
  const calls = mockSwitchFetch([
    { country: 'NG', currency: 'NGN', channel: ['BANK'], onramp: true },
  ]);

  const { initiateSwitchBankPayout } = await import('../src/switch');
  const payout = await initiateSwitchBankPayout(makeClaim('NGN', 'Nigeria'), {
    bank: 'Guaranty Trust Bank Plc',
    accountNumber: '3048915627',
    accountName: 'Unknown',
  });

  assert.equal(payout.reference, 'switch-ref-1');
  assert.equal(payout.depositAsset, 'base:usdc');

  const initiateRequest = calls.find((call) => call.url.endsWith('/offramp/initiate'));
  assert.ok(initiateRequest);
  const body = JSON.parse(String(initiateRequest?.init.body || '{}'));
  assert.equal(body.country, 'NG');
  assert.equal(body.currency, 'NGN');
  assert.equal(body.asset, 'base:usdc');
  assert.equal(body.beneficiary.bank_code, '058');
  assert.equal(body.beneficiary.account_number, '3048915627');
  assert.equal(body.beneficiary.holder_name, 'Chinonso Adeyemi');

  const headers = initiateRequest?.init.headers as Record<string, string>;
  assert.equal(headers['x-service-key'], 'switch_test_service_key');
});

test('initiateSwitchBankPayout works for a non-NGN corridor reported by live Switch coverage', async () => {
  const { __resetSwitchCoverageCacheForTests } = await import('../src/switch');
  __resetSwitchCoverageCacheForTests();
  const calls = mockSwitchFetch([
    { country: 'KE', currency: 'KES', channel: ['BANK', 'MOBILEMONEY'], onramp: true },
  ]);

  const { initiateSwitchBankPayout } = await import('../src/switch');
  const payout = await initiateSwitchBankPayout(makeClaim('KES', 'Kenya'), {
    bank: 'Guaranty Trust Bank Plc',
    accountNumber: '3048915627',
    accountName: 'Unknown',
  });

  assert.equal(payout.reference, 'switch-ref-1');

  const initiateRequest = calls.find((call) => call.url.endsWith('/offramp/initiate'));
  const body = JSON.parse(String(initiateRequest?.init.body || '{}'));
  assert.equal(body.country, 'KE');
  assert.equal(body.currency, 'KES');
});

test('initiateSwitchBankPayout rejects a currency Switch does not pay out via BANK', async () => {
  const { __resetSwitchCoverageCacheForTests } = await import('../src/switch');
  __resetSwitchCoverageCacheForTests();
  mockSwitchFetch([
    { country: 'GH', currency: 'GHS', channel: ['MOBILEMONEY'], onramp: true },
  ]);

  const { initiateSwitchBankPayout } = await import('../src/switch');
  await assert.rejects(
    () => initiateSwitchBankPayout(makeClaim('GHS', 'Ghana'), {
      bank: 'GTBank', accountNumber: '3048915627', accountName: 'Unknown',
    }),
    /does not support BANK payouts for GHS/,
  );
});

test('supportsPayoutChannel reflects live Switch coverage per currency', async () => {
  const { __resetSwitchCoverageCacheForTests, supportsPayoutChannel } = await import('../src/switch');
  __resetSwitchCoverageCacheForTests();
  mockSwitchFetch([
    { country: 'NG', currency: 'NGN', channel: ['BANK'], onramp: true },
    { country: 'GH', currency: 'GHS', channel: ['MOBILEMONEY'], onramp: true },
  ]);

  assert.equal(await supportsPayoutChannel('NGN', 'BANK'), true);
  assert.equal(await supportsPayoutChannel('GHS', 'BANK'), false);
  assert.equal(await supportsPayoutChannel('GHS', 'MOBILEMONEY'), true);
  assert.equal(await supportsPayoutChannel('ZZZ', 'BANK'), false);
});

test('supportsPayoutChannel accepts Switch coverage rows with currency arrays', async () => {
  const { __resetSwitchCoverageCacheForTests, supportsPayoutChannel } = await import('../src/switch');
  __resetSwitchCoverageCacheForTests();
  mockSwitchFetch([
    { country: 'NG', currency: ['NGN'], channel: ['BANK'], onramp: true },
    { country: 'KE', currency: ['KES'], channel: ['MOBILEMONEY', 'BANK'], onramp: true },
  ]);

  assert.equal(await supportsPayoutChannel('NGN', 'BANK'), true);
  assert.equal(await supportsPayoutChannel('KES', 'BANK'), true);
  assert.equal(await supportsPayoutChannel('KES', 'MOBILEMONEY'), true);
});
