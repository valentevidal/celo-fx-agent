import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';

process.env.TELEGRAM_BOT_TOKEN ||= 'test-telegram-token';
process.env.MOONPAY_SECRET_KEY ||= 'test-moonpay-secret';

function createResponse() {
  const res: any = {
    statusCode: 0,
    headers: {},
    body: '',
    writeHead(statusCode: number, headers: Record<string, string>) {
      this.statusCode = statusCode;
      this.headers = headers;
    },
    end(body = '') {
      this.body = String(body);
    },
  };
  return res;
}

test('MoonPay config follows the configured Arbitrum USDC settlement rail', async () => {
  const previousOnrampAsset = process.env.MOONPAY_SETTLEMENT_ASSET;
  const previousMoonpayCode = process.env.MOONPAY_CURRENCY_CODE;
  process.env.MOONPAY_SETTLEMENT_ASSET = 'arbitrum:usdc';
  delete process.env.MOONPAY_CURRENCY_CODE;
  try {
    const { handleMoonpayRoute } = await import('../src/http/moonpay-routes');
    const req: any = { method: 'GET' };
    const res = createResponse();
    const handled = await handleMoonpayRoute(
      req,
      res,
      '/api/moonpay/config',
      new URL('https://celo-fx-agent.fly.dev/api/moonpay/config'),
    );

    assert.equal(handled, true);
    assert.equal(res.statusCode, 200);
    const body = JSON.parse(res.body);
    assert.equal(body.settlementChain, 'arbitrum');
    assert.equal(body.settlementToken, 'USDC');
    assert.equal(body.currencyCode, 'usdc_arbitrum');
  } finally {
    if (previousOnrampAsset === undefined) {
      delete process.env.MOONPAY_SETTLEMENT_ASSET;
    } else {
      process.env.MOONPAY_SETTLEMENT_ASSET = previousOnrampAsset;
    }
    if (previousMoonpayCode === undefined) {
      delete process.env.MOONPAY_CURRENCY_CODE;
    } else {
      process.env.MOONPAY_CURRENCY_CODE = previousMoonpayCode;
    }
  }
});

test('MoonPay signer only signs supported MoonPay checkout hosts', async () => {
  const { handleMoonpayRoute } = await import('../src/http/moonpay-routes');
  const req: any = { method: 'GET' };
  const target = 'https://buy-sandbox.moonpay.com?apiKey=pk_test&currencyCode=usdc_base';
  const res = createResponse();
  const handled = await handleMoonpayRoute(
    req,
    res,
    '/api/moonpay/sign-url',
    new URL(`https://celo-fx-agent.fly.dev/api/moonpay/sign-url?url=${encodeURIComponent(target)}`),
  );

  assert.equal(handled, true);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(JSON.parse(res.body), {
    signature: createHmac('sha256', process.env.MOONPAY_SECRET_KEY!).update('?apiKey=pk_test&currencyCode=usdc_base').digest('base64'),
  });
});

test('MoonPay signer refuses arbitrary external URLs', async () => {
  const { handleMoonpayRoute } = await import('../src/http/moonpay-routes');
  const req: any = { method: 'GET' };
  const target = 'https://attacker.example/pay?apiKey=pk_test';
  const res = createResponse();
  const handled = await handleMoonpayRoute(
    req,
    res,
    '/api/moonpay/sign-url',
    new URL(`https://celo-fx-agent.fly.dev/api/moonpay/sign-url?url=${encodeURIComponent(target)}`),
  );

  assert.equal(handled, true);
  assert.equal(res.statusCode, 400);
  assert.match(res.body, /Unsupported MoonPay URL host/);
});
