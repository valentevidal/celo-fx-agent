import assert from 'node:assert/strict';
import test from 'node:test';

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
  process.env.TELEGRAM_BOT_TOKEN ||= 'test-telegram-token';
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
