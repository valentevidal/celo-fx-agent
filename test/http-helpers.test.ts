import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import test from 'node:test';

process.env.TELEGRAM_BOT_TOKEN ||= 'test-telegram-token';

test('readBody rejects bodies larger than the configured limit', async () => {
  const { RequestBodyTooLargeError, readBody } = await import('../src/http-helpers');
  const req = Readable.from([Buffer.from('abcdef')]) as any;

  await assert.rejects(
    readBody(req, 5),
    (error) => error instanceof RequestBodyTooLargeError && error.maxBytes === 5,
  );
});

test('sendJson marks API responses as non-cacheable JSON', async () => {
  const { sendJson } = await import('../src/http-helpers');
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

  sendJson(res, 200, { ok: true });

  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['content-type'], 'application/json');
  assert.equal(res.headers['cache-control'], 'no-store');
  assert.equal(res.headers['x-content-type-options'], 'nosniff');
  assert.equal(res.body, '{"ok":true}');
});

test('API CORS defaults are explicit and admin routes have separate headers', async () => {
  const { apiCorsHeaders, adminApiCorsHeaders } = await import('../src/config');

  assert.notEqual(apiCorsHeaders['access-control-allow-origin'], '*');
  assert.equal(adminApiCorsHeaders['access-control-allow-origin'], 'https://admin.settleysend.com');
  assert.equal(adminApiCorsHeaders['access-control-allow-headers'], 'content-type,authorization');
});

test('sendJson can write admin-specific CORS headers', async () => {
  const { adminApiCorsHeaders } = await import('../src/config');
  const { sendJson } = await import('../src/http-helpers');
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

  sendJson(res, 401, { error: 'Unauthorized' }, adminApiCorsHeaders);

  assert.equal(res.statusCode, 401);
  assert.equal(res.headers['access-control-allow-origin'], 'https://admin.settleysend.com');
});
