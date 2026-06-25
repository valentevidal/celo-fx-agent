import { mock } from 'node:test';
import { createFakeStateStore } from './fake-state';
import { createFakeBot } from './bot-harness';

const FAKE_FX_RATES: Record<string, number> = {
  NGN: 1500,
  KES: 129,
  GHS: 11.1,
  ZAR: 16.2,
};

/**
 * Controls the fake document scanner's result for KYC photo-upload tests.
 * Defaults to a match so flows that don't care about document scanning can
 * ignore it; tests covering the mismatch/retry path mutate `.result`.
 */
export const identityScanState: { result: { matched: boolean; confidence: number } } = {
  result: { matched: true, confidence: 1 },
};

const FAKE_TELEGRAM_FILE_PREFIX = 'https://fake-telegram-file.test/';
const originalFetch = globalThis.fetch;

/**
 * Wires every bot/*.ts handler module onto one fake Telegraf bot, the same
 * way src/index.ts wires the real one — backed by an in-memory state store
 * and a deterministic fake FX rate instead of Supabase / a live FX API.
 *
 * Must be called from a `before()` hook (not top-level await): this project
 * is "type": "commonjs", and tsx transpiles each test file to CJS, which
 * doesn't allow top-level await.
 */
export async function wireBot() {
  process.env.TELEGRAM_BOT_TOKEN ||= 'test-telegram-token';

  // The KYC document-upload handler downloads the photo via fetch() before
  // OCR-scanning it. Intercept just the fake Telegram file URL bot-harness
  // hands out; let every other URL fall through to the real fetch.
  globalThis.fetch = (async (url: any, init?: any) => {
    if (typeof url === 'string' && url.startsWith(FAKE_TELEGRAM_FILE_PREFIX)) {
      return new Response(new Uint8Array([0, 1, 2, 3]), { status: 200 });
    }
    return originalFetch(url, init);
  }) as typeof fetch;

  const store = createFakeStateStore();
  mock.module('../../src/state', { namedExports: store });
  mock.module('../../src/fx', {
    namedExports: {
      estimateUsdToCurrency: async (code: string) => ({
        rate: FAKE_FX_RATES[code] ?? 1500,
        source: 'fake-fx',
      }),
    },
  });
  mock.module('../../src/identity-scan', {
    namedExports: {
      scanDocumentAgainstName: async () => identityScanState.result,
    },
  });

  const { registerTextRouter } = await import('../../src/bot/text-router');
  const { processClaim, registerClaimHandlers } = await import('../../src/bot/claim');
  const { registerPayoutHandlers } = await import('../../src/bot/payout');
  const { processQuote, registerPaymentFlowHandlers } = await import('../../src/bot/payment-flow');
  const { registerOnboardingHandlers } = await import('../../src/bot/onboarding');

  const { bot, triggerText, triggerPhoto, triggerCommand, triggerAction, triggerStart } = createFakeBot();

  registerOnboardingHandlers(bot, { processQuote });
  registerClaimHandlers(bot);
  registerPayoutHandlers(bot);
  registerPaymentFlowHandlers(bot);
  registerTextRouter(bot, { processClaim, processQuote });

  return { store, bot, triggerText, triggerPhoto, triggerCommand, triggerAction, triggerStart, processClaim, processQuote };
}

export type WiredBot = ReturnType<typeof wireBot> extends Promise<infer T> ? T : never;
