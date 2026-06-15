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

test('initiateSwitchBankPayout validates asset and applies institution lookup result', async () => {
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
