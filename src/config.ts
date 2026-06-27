// Centralised configuration read once from process.env at import time.
// dotenv.config() must run before this module is imported (the entry point
// does that). One place to see every knob the app exposes.

const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
if (!TELEGRAM_BOT_TOKEN) {
  throw new Error('TELEGRAM_BOT_TOKEN is required');
}

function originFromUrl(value: string, fallback: string): string {
  try {
    return new URL(value).origin;
  } catch {
    return fallback;
  }
}

const DAPP_URL = process.env.DAPP_URL || 'http://localhost:8080';
const DEFAULT_API_CORS_ORIGIN = originFromUrl(DAPP_URL, 'http://localhost:8080');

export const config = {
  TELEGRAM_BOT_TOKEN,
  SLIPPAGE_BPS: Number(process.env.SLIPPAGE_BPS || '100'),
  MAX_USD: Number(process.env.MAX_USD || '2000'),
  DAPP_URL,
  PAY_API_BASE_URL: process.env.PAY_API_BASE_URL || '',
  API_CORS_ORIGIN: process.env.API_CORS_ORIGIN || DEFAULT_API_CORS_ORIGIN,
  ADMIN_CORS_ORIGIN: process.env.ADMIN_CORS_ORIGIN || 'https://admin.settleysend.com',
  SWITCH_WEBHOOK_SECRET: (process.env.SWITCH_WEBHOOK_SECRET || '').trim(),
  ADMIN_USERNAME: (process.env.ADMIN_USERNAME || '').trim(),
  ADMIN_PASSWORD: (process.env.ADMIN_PASSWORD || '').trim(),
  // MoonPay on-ramp (GBP/EUR card/bank -> USDC). Publishable key is safe for
  // the frontend; the secret key signs widget URLs server-side only and must
  // never reach client code, mirroring the SWITCH_WEBHOOK_SECRET pattern.
  MOONPAY_API_KEY: (process.env.MOONPAY_API_KEY || '').trim(),
  MOONPAY_SECRET_KEY: (process.env.MOONPAY_SECRET_KEY || '').trim(),
  // 64-char hex (32-byte) key used to encrypt sender KYC PII (name/ID/phone/
  // email) at rest and to derive the one-way ID-number hash used for
  // deduplication. Never logged or sent to clients. Generate with:
  // openssl rand -hex 32. See src/crypto-util.ts.
  KYC_ENCRYPTION_KEY: (process.env.KYC_ENCRYPTION_KEY || '').trim(),
};

export const ADMIN_AUTH_CONFIGURED = Boolean(config.ADMIN_USERNAME && config.ADMIN_PASSWORD);

// HTTP server / webhook config. DOMAIN derives from FLY_APP_NAME in prod.
export const PORT = Number(process.env.PORT || 3000);
export const DOMAIN = process.env.FLY_APP_NAME ? `${process.env.FLY_APP_NAME}.fly.dev` : 'localhost';
export const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET || `bot${TELEGRAM_BOT_TOKEN}`;
export const HOOK_PATH = `/${WEBHOOK_SECRET}`;
export const WEBHOOK_URL = `https://${DOMAIN}${HOOK_PATH}`;

// CORS headers applied to every API response.
export const apiCorsHeaders = {
  'access-control-allow-origin': config.API_CORS_ORIGIN,
  'access-control-allow-methods': 'GET,POST,OPTIONS',
  'access-control-allow-headers': 'content-type,authorization',
};

export const adminApiCorsHeaders = {
  'access-control-allow-origin': config.ADMIN_CORS_ORIGIN,
  'access-control-allow-methods': 'GET,POST,OPTIONS',
  'access-control-allow-headers': 'content-type,authorization',
};

// ERC-20 balanceOf ABI (used for escrow balance reads).
export const ERC20_BALANCE_ABI = [
  {
    type: 'function',
    name: 'balanceOf',
    stateMutability: 'view',
    inputs: [{ name: 'account', type: 'address' }],
    outputs: [{ name: 'balance', type: 'uint256' }],
  },
] as const;
