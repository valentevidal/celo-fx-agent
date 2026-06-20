import { mock } from 'node:test';
import { createFakeStateStore } from './fake-state';
import { createFakeComplianceStore } from './fake-compliance-store';
import { createFakeBot } from './bot-harness';

const FAKE_FX_RATES: Record<string, number> = {
  NGN: 1500,
  KES: 129,
  GHS: 11.1,
  ZAR: 16.2,
};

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

  const store = createFakeStateStore();
  mock.module('../../src/state', { namedExports: store });
  const complianceStore = createFakeComplianceStore();
  mock.module('../../src/compliance/store', { namedExports: complianceStore });
  mock.module('../../src/fx', {
    namedExports: {
      estimateUsdToCurrency: async (code: string) => ({
        rate: FAKE_FX_RATES[code] ?? 1500,
        source: 'fake-fx',
      }),
    },
  });

  const { registerTextRouter } = await import('../../src/bot/text-router');
  const { processClaim, registerClaimHandlers } = await import('../../src/bot/claim');
  const { registerPayoutHandlers } = await import('../../src/bot/payout');
  const { processQuote, registerPaymentFlowHandlers } = await import('../../src/bot/payment-flow');
  const { registerOnboardingHandlers } = await import('../../src/bot/onboarding');

  const { bot, triggerText, triggerCommand, triggerAction, triggerStart } = createFakeBot();

  registerOnboardingHandlers(bot, { processQuote });
  registerClaimHandlers(bot);
  registerPayoutHandlers(bot);
  registerPaymentFlowHandlers(bot);
  registerTextRouter(bot, { processClaim, processQuote });

  return { store, complianceStore, bot, triggerText, triggerCommand, triggerAction, triggerStart, processClaim, processQuote };
}

export type WiredBot = ReturnType<typeof wireBot> extends Promise<infer T> ? T : never;
