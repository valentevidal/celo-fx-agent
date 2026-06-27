import { createServer } from 'http';
import type { Telegraf } from 'telegraf';
import { createHmac, timingSafeEqual } from 'crypto';
import {
  PORT, DOMAIN, WEBHOOK_URL, HOOK_PATH, adminApiCorsHeaders, apiCorsHeaders,
} from './config';
import { handlePublicRoute } from './http/public-routes';
import { handleMoonpayRoute } from './http/moonpay-routes';
import { handleAdminRoute } from './http/admin-routes';
import { processSwitchWebhook } from './http/switch-webhook';
import type { AdminEscrowBalance } from './admin';
import { RequestBodyTooLargeError, readBody } from './http-helpers';

/** Functions the server needs that live in the entry point (index.ts). */
export interface ServerDeps {
  fetchAdminEscrowBalances: () => Promise<AdminEscrowBalance[]>;
  getBotUsername: () => Promise<string>;
  botNotifySender?: (chatId: number, code: string, claimLink: string, amountUsd: number, chain: string) => Promise<void>;
}

/**
 * Create and start the HTTP server: Fly webhook + API. Wires the router
 * (CORS preflight → public → moonpay → admin → switch webhook → Telegram webhook → 404),
 * begins listening, configures the Telegram webhook + command menu, and
 * registers SIGINT/SIGTERM handlers for clean shutdown.
 */
export function startServer(bot: Telegraf, deps: ServerDeps): void {
  const webhookHandler = bot.webhookCallback(HOOK_PATH);
  const switchWebhookSecret = (process.env.SWITCH_WEBHOOK_SECRET || '').trim();

  const server = createServer(async (req, res) => {
    const path = req.url?.split('?')[0] || '/';
    const url = new URL(req.url || '/', 'http://localhost');

    // CORS preflight
    if (req.method === 'OPTIONS' && path.startsWith('/api/')) {
      res.writeHead(204, path.startsWith('/api/admin/') ? adminApiCorsHeaders : apiCorsHeaders);
      res.end();
      return;
    }

    if (await handlePublicRoute(req, res, path, url)) return;
    if (await handleMoonpayRoute(req, res, path, url)) return;
    if (await handleAdminRoute(req, res, path, url, deps)) return;

    // Switch payment webhook
    if (req.method === 'POST' && path === '/api/webhook/switch') {
      let rawBody: Buffer;
      try {
        rawBody = await readBody(req);
      } catch (error) {
        const status = error instanceof RequestBodyTooLargeError ? 413 : 400;
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: status === 413 ? 'Request body too large' : 'Invalid request body' }));
        return;
      }

      if (switchWebhookSecret) {
        const sig = parseSingleHeader(req.headers['x-switch-signature']);
        if (!sig) {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'Missing signature' }));
          return;
        }
        const expected = createHmac('sha256', switchWebhookSecret).update(rawBody).digest('hex');
        if (!/^[a-f0-9]{64}$/i.test(sig)) {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'Invalid signature format' }));
          return;
        }
        const sigBuf = Buffer.from(sig, 'hex');
        const expBuf = Buffer.from(expected, 'hex');
        if (sigBuf.length !== expBuf.length || !timingSafeEqual(sigBuf, expBuf)) {
          console.warn('Switch webhook signature mismatch');
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'Invalid signature' }));
          return;
        }
      }

      // Respond immediately — Switch retries on non-2xx
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));

      // Process asynchronously after responding
      (async () => {
        try {
          const payload = JSON.parse(rawBody.toString('utf-8'));
          await processSwitchWebhook(payload, bot);
        } catch (err) {
          console.error('Switch webhook processing error:', err);
        }
      })();
      return;
    }

    // Telegram webhook
    if (req.method === 'POST' && path === HOOK_PATH) {
      await webhookHandler(req, res);
      return;
    }

    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'not_found' }));
  });

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`SettleySend listening on port ${PORT}`);
    if (!process.env.SOLANA_ESCROW_WALLET) {
      console.warn('⚠️  SOLANA_ESCROW_WALLET is not set — Solana payment detection is disabled.');
    }
  });

  configureWebhook(bot);
  configureCommandMenu(bot);

  function shutdown(signal: 'SIGINT' | 'SIGTERM') {
    console.log(`Received ${signal}, shutting down`);
    server.close(() => process.exit(0));
  }

  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));
}

function parseSingleHeader(value: string | string[] | undefined): string | undefined {
  return typeof value === 'string' ? value.trim() : undefined;
}

async function configureWebhook(bot: Telegraf) {
  try {
    await bot.telegram.setWebhook(WEBHOOK_URL);
    console.log(`Telegram webhook configured for ${DOMAIN}`);
  } catch (err: any) {
    const retryAfter = err?.response?.parameters?.retry_after;
    const message = retryAfter
      ? `Telegram webhook setup rate-limited; retry after ${retryAfter}s. Server is still running.`
      : `Telegram webhook setup failed: ${err?.message || err}`;
    console.error(message);
  }
}

async function configureCommandMenu(bot: Telegraf) {
  try {
    await bot.telegram.setMyCommands([
      { command: 'start', description: 'Show the send / claim menu' },
      { command: 'claim', description: 'Claim a code, e.g. /claim STL-XXXXXXXX' },
      { command: 'mycodes', description: 'View the codes you have sent and their status' },
      { command: 'currencies', description: 'See which countries/currencies are supported' },
      { command: 'help', description: 'How sending and claiming works' },
      { command: 'cancel', description: 'Cancel the current action and start over' },
    ]);
    console.log('Telegram command menu configured');
  } catch (err: any) {
    console.error(`Telegram command menu setup failed: ${err?.message || err}`);
  }
}
