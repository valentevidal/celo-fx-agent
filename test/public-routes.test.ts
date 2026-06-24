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

test('serves MoonPay on-ramp demo page from Fly public routes', async () => {
  process.env.TELEGRAM_BOT_TOKEN ||= 'test-telegram-token';
  const { handlePublicRoute } = await import('../src/http/public-routes');
  const req: any = { method: 'GET' };
  const res = createResponse();
  const handled = await handlePublicRoute(
    req,
    res,
    '/onramp-demo',
    new URL('https://celo-fx-agent.fly.dev/onramp-demo'),
  );

  assert.equal(handled, true);
  assert.equal(res.statusCode, 200);
  assert.match(res.headers['content-type'], /text\/html/);
  assert.match(res.body, /Continue to pay with MoonPay/);
});

test('serves env-driven EVM rail configuration from the public API', async () => {
  process.env.TELEGRAM_BOT_TOKEN ||= 'test-telegram-token';
  const { handlePublicRoute } = await import('../src/http/public-routes');
  const req: any = { method: 'GET' };
  const res = createResponse();
  const handled = await handlePublicRoute(
    req,
    res,
    '/api/pay-config',
    new URL('https://celo-fx-agent.fly.dev/api/pay-config'),
  );

  const body = JSON.parse(res.body);
  assert.equal(handled, true);
  assert.equal(res.statusCode, 200);
  assert.ok(body.chains.base.tokens.some((token: any) => token.symbol === 'USDC' && token.decimals === 6));
  assert.equal(body.chains.solana, undefined);
});
