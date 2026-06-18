import { Telegraf, Markup } from 'telegraf';
import { randomBytes, createHmac, timingSafeEqual } from 'crypto';
import * as dotenv from 'dotenv';
import { formatUnits } from 'viem';
import { CURRENCIES, supportedCurrencyList } from './corridors';
import {
  cleanName, extractIntent, mergeIntentDraft, composeMissingDetailsPrompt,
  senderNameReply, transferDetailsReply,
  type SendIntentDraft,
} from './llm';
import { ALL_CHAINS, chainLabel, type ChainId } from './chains';
import { scanForAmount, reconcileDeposits } from './scanner';
import { initiateSwitchBankPayout, lookupBankAccount, type ParsedBankDetails } from './switch';
import {
  executeWalletPayout,
  executeWalletPayoutPlan,
  executeWalletRefundPlan,
  executeEscrowTransferTo,
  parseCompletedRefundSourceTxHashes,
  parseWalletTransferPlan,
  pendingRefundTransfers,
} from './payout';
import { buildAdminDashboard, isValidClaimStatus, type AdminEscrowBalance } from './admin';
import {
  refundClaimToPayer, refundDepositToSender, issueClaimFromDeposit,
  findUnmatchedDeposit, RefundValidationError,
} from './recovery';
import {
  getSession, deleteSession, saveSession, setClaim, getClaim, generateClaimCode,
  updateClaimStatus, getPendingClaims, getAllClaims, getClaimBySourceTxHash, getClaimByProviderReference,
  markClaimFundedFromPending, lockClaimForPayout, getSenderClaims,
  getExpiredUnmatchedClaims, reviveExpiredToFunded, getUnmatchedDeposits, matchDeposit,
  supabase,
  type Claim, type PayoutMethod, type ClaimStatus
} from './state';
import { createServer } from 'http';

dotenv.config();

const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
if (!TELEGRAM_BOT_TOKEN) {
  throw new Error('TELEGRAM_BOT_TOKEN is required');
}

function txExplorerUrl(chain: ChainId, txHash: string): string {
  if (chain === 'celo') return `https://celoscan.io/tx/${txHash}`;
  if (chain === 'arbitrum') return `https://arbiscan.io/tx/${txHash}`;
  if (chain === 'base') return `https://basescan.org/tx/${txHash}`;
  return `https://solscan.io/tx/${txHash}`;
}

async function fetchAdminEscrowBalances(): Promise<AdminEscrowBalance[]> {
  const balances: AdminEscrowBalance[] = [];
  for (const chain of ALL_CHAINS) {
    if (!chain.escrowWallet) continue;
    if (chain.id === 'solana' || !('client' in chain)) {
      for (const token of chain.tokens) {
        balances.push({
          chainId: chain.id,
          chainName: chain.name,
          token: token.symbol,
          balanceUsd: 0,
          balanceUnits: '0',
          status: 'unavailable',
          error: 'Balance reader not configured for this chain',
        });
      }
      continue;
    }

    for (const token of chain.tokens) {
      try {
        const balance = await chain.client.readContract({
          address: token.address,
          abi: ERC20_BALANCE_ABI,
          functionName: 'balanceOf',
          args: [chain.escrowWallet],
        });
        balances.push({
          chainId: chain.id,
          chainName: chain.name,
          token: token.symbol,
          balanceUsd: Number(formatUnits(balance, token.decimals)),
          balanceUnits: balance.toString(),
          status: 'ok',
        });
      } catch (error) {
        balances.push({
          chainId: chain.id,
          chainName: chain.name,
          token: token.symbol,
          balanceUsd: 0,
          balanceUnits: '0',
          status: 'unavailable',
          error: error instanceof Error ? error.message : 'Unknown balance read error',
        });
      }
    }
  }
  return balances;
}

const bot = new Telegraf(TELEGRAM_BOT_TOKEN);

let cachedBotUsername = '';
async function getBotUsername(): Promise<string> {
  if (!cachedBotUsername) {
    const me = await bot.telegram.getMe();
    cachedBotUsername = me.username;
  }
  return cachedBotUsername;
}

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

const SLIPPAGE_BPS = Number(process.env.SLIPPAGE_BPS || '100');
const MAX_USD = Number(process.env.MAX_USD || '2000');
const DAPP_URL = process.env.DAPP_URL || 'http://localhost:8080';
const PAY_API_BASE_URL = process.env.PAY_API_BASE_URL || '';
const FX_API_URL = process.env.FX_API_URL || 'https://open.er-api.com/v6/latest/USD';
const FX_CACHE_MS = Number(process.env.FX_CACHE_MS || 30 * 60 * 1000);
const API_CORS_ORIGIN = process.env.API_CORS_ORIGIN || '*';
const SWITCH_PAYOUT_CURRENCY = process.env.SWITCH_CURRENCY || 'NGN';
const SWITCH_WEBHOOK_SECRET = (process.env.SWITCH_WEBHOOK_SECRET || '').trim();
const ADMIN_USERNAME = (process.env.ADMIN_USERNAME || '').trim();
const ADMIN_PASSWORD = (process.env.ADMIN_PASSWORD || '').trim();
const ADMIN_AUTH_CONFIGURED = Boolean(ADMIN_USERNAME && ADMIN_PASSWORD);
// Email config (Resend)
const EMAIL_API_URL = process.env.EMAIL_API_URL || 'https://api.resend.com/emails';
const EMAIL_API_KEY = process.env.RESEND_API_KEY || process.env.EMAIL_API_KEY || '';
const EMAIL_FROM = process.env.EMAIL_FROM || process.env.RESEND_FROM || 'claims@settley.co';

const ERC20_BALANCE_ABI = [
  {
    type: 'function',
    name: 'balanceOf',
    stateMutability: 'view',
    inputs: [{ name: 'account', type: 'address' }],
    outputs: [{ name: 'balance', type: 'uint256' }],
  },
] as const;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const fmt = (n: number) =>
  n.toLocaleString('en-US', { maximumFractionDigits: n < 1000 ? 2 : 0 });

function onboardingKeyboard() {
  return Markup.inlineKeyboard([
    [Markup.button.callback('Send money', 'role_send')],
    [Markup.button.callback('Claim money', 'role_claim')],
    [Markup.button.callback('See supported countries', 'show_currencies')],
  ]);
}

function payoutMethodKeyboard() {
  return Markup.inlineKeyboard([
    [
      Markup.button.callback('🏦 Bank account', 'payout_bank'),
      Markup.button.callback('📱 Airtime & data', 'payout_airtime'),
    ],
    [
      Markup.button.callback('💳 Virtual card', 'payout_card'),
      Markup.button.callback('🪙 Crypto wallet', 'payout_wallet'),
    ],
  ]);
}

// ---------------------------------------------------------------------------
// Inline transfer form
// ---------------------------------------------------------------------------

function renderTransferFormSVG(draft: SendIntentDraft): string {
  const countryLabel = draft.toCurrency
    ? CURRENCIES[draft.toCurrency.toUpperCase()]?.country || 'Select country'
    : 'Select a country';
  const amountLabel = draft.amountUsd ? `$${draft.amountUsd}` : 'Enter amount';
  const recipientLabel = draft.recipientName || 'Enter name';
  
  const countryFilled = !!draft.toCurrency;
  const amountFilled = !!draft.amountUsd;
  const recipientFilled = !!draft.recipientName;

  return `<svg width="400" height="280" viewBox="0 0 400 280" xmlns="http://www.w3.org/2000/svg">
  <style>
    .title { font: 600 18px -apple-system, system-ui, sans-serif; fill: #1a1a1a; }
    .label { font: 500 14px -apple-system, system-ui, sans-serif; fill: #666; }
    .value { font: 400 15px -apple-system, system-ui, sans-serif; fill: #1a1a1a; }
    .placeholder { font: 400 15px -apple-system, system-ui, sans-serif; fill: #999; font-style: italic; }
    .icon { stroke: #666; fill: none; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; }
    .icon-filled { stroke: #0066ff; fill: none; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; }
    .row { fill: #f8f9fa; rx: 8; }
    .row-filled { fill: #f0f7ff; rx: 8; }
    .hint { font: 400 12px -apple-system, system-ui, sans-serif; fill: #999; }
  </style>
  
  <rect width="400" height="280" fill="white" rx="12"/>
  
  <text x="24" y="36" class="title">New Transfer</text>
  
  <!-- To row -->
  <rect x="16" y="56" width="368" height="52" class="${countryFilled ? 'row-filled' : 'row'}"/>
  <g transform="translate(28, 74)" class="icon ${countryFilled ? 'icon-filled' : ''}">
    <circle cx="8" cy="8" r="7"/>
    <path d="M1 8H15"/>
    <path d="M8 1C9.5 3 10 5.5 10 8C10 10.5 9.5 13 8 15C6.5 13 6 10.5 6 8C6 5.5 6.5 3 8 1Z"/>
  </g>
  <text x="56" y="76" class="label">To</text>
  <text x="56" y="96" class="${countryFilled ? 'value' : 'placeholder'}">${countryLabel}</text>
  
  <!-- Amount row -->
  <rect x="16" y="116" width="368" height="52" class="${amountFilled ? 'row-filled' : 'row'}"/>
  <g transform="translate(28, 134)" class="icon ${amountFilled ? 'icon-filled' : ''}">
    <path d="M8 1V15"/>
    <path d="M11 4H6.5C5.67 4 5 4.67 5 5.5C5 6.33 5.67 7 6.5 7H9.5C10.33 7 11 7.67 11 8.5C11 9.33 10.33 10 9.5 10H5"/>
  </g>
  <text x="56" y="136" class="label">Amount</text>
  <text x="56" y="156" class="${amountFilled ? 'value' : 'placeholder'}">${amountLabel}</text>
  
  <!-- Recipient row -->
  <rect x="16" y="176" width="368" height="52" class="${recipientFilled ? 'row-filled' : 'row'}"/>
  <g transform="translate(28, 194)" class="icon ${recipientFilled ? 'icon-filled' : ''}">
    <path d="M13 15V13.5C13 12.7 12.68 11.93 12.12 11.37C11.56 10.81 10.8 10.5 10 10.5H4C3.2 10.5 2.44 10.81 1.88 11.37C1.32 11.93 1 12.7 1 13.5V15"/>
    <circle cx="7" cy="5" r="3"/>
  </g>
  <text x="56" y="196" class="label">Recipient</text>
  <text x="56" y="216" class="${recipientFilled ? 'value' : 'placeholder'}">${recipientLabel}</text>
  
  <text x="200" y="256" text-anchor="middle" class="hint">Tap each field to fill it in</text>
</svg>`;
}

function transferFormKeyboard(draft: SendIntentDraft) {
  const countryLabel = draft.toCurrency
    ? CURRENCIES[draft.toCurrency.toUpperCase()]?.country || 'Select country'
    : 'Select country';
  const amountLabel = draft.amountUsd ? `$${draft.amountUsd}` : 'Enter amount';
  const recipientLabel = draft.recipientName || 'Enter name';

  const isComplete = draft.amountUsd && draft.toCurrency && draft.recipientName;

  return Markup.inlineKeyboard([
    [Markup.button.callback(`→ To: ${countryLabel}`, 'form_country')],
    [Markup.button.callback(`$ Amount: ${amountLabel}`, 'form_amount')],
    [Markup.button.callback(`@ Recipient: ${recipientLabel}`, 'form_recipient')],
    ...(isComplete ? [[Markup.button.callback('✓ Send Transfer', 'form_submit')]] : []),
  ]);
}

async function showTransferForm(ctx: any, draft: SendIntentDraft = {}) {
  const s = await getSession(ctx.chat!.id);
  s.pendingIntentData = draft;
  s.stage = 'idle';
  await saveSession(ctx.chat!.id, s);

  const svg = renderTransferFormSVG(draft);
  const svgBuffer = Buffer.from(svg, 'utf-8');

  await ctx.replyWithDocument(
    { source: svgBuffer, filename: 'transfer-form.svg' },
    { caption: 'Tap a field below to fill it in.', ...transferFormKeyboard(draft) }
  );
}

function paymentUrl(code: string, amount: number, opts: { apiBase?: string; botUsername?: string } = {}): string {
  const params = new URLSearchParams({ code, amount: String(amount) });
  if (opts.apiBase) params.set('api', opts.apiBase);
  if (opts.botUsername) params.set('bot', opts.botUsername);
  const baseUrl = DAPP_URL.endsWith('/') ? DAPP_URL.slice(0, -1) : DAPP_URL;
  return `${baseUrl}/pay?${params.toString()}`;
}

function createPaymentReference(): string {
  return `PAY-${randomBytes(8).toString('hex').toUpperCase()}`;
}

function parseBasicAuthHeader(header?: string): { username: string; password: string } | undefined {
  if (!header || !header.startsWith('Basic ')) return undefined;
  const encoded = header.slice('Basic '.length).trim();
  if (!encoded) return undefined;
  try {
    const decoded = Buffer.from(encoded, 'base64').toString('utf8');
    const sepIndex = decoded.indexOf(':');
    if (sepIndex < 0) return undefined;
    return {
      username: decoded.slice(0, sepIndex),
      password: decoded.slice(sepIndex + 1),
    };
  } catch {
    return undefined;
  }
}

function isAuthorizedAdminRequest(authHeader?: string): boolean {
  if (!ADMIN_AUTH_CONFIGURED) return false;
  const parsed = parseBasicAuthHeader(authHeader);
  if (!parsed) return false;
  return parsed.username === ADMIN_USERNAME && parsed.password === ADMIN_PASSWORD;
}

const staticFallbackRates: Record<string, number> = {
  AUD: 1.42,
  BRL: 5.08,
  CAD: 1.4,
  COP: 3500,
  EUR: 0.86,
  GHS: 11.1,
  KES: 129,
  MWK: 1735,
  NAD: 18,
  NGN: 1360,
  PHP: 60.8,
  RWF: 1445,
  SZL: 18,
  TZS: 2600,
  UGX: 3600,
  XOF: 566,
  ZAR: 16.2,
  ZMW: 22.6,
};

let fxCache: { fetchedAt: number; rates: Record<string, number> } | undefined;

async function getUsdRate(code: string): Promise<{ rate: number; source: string }> {
  const now = Date.now();
  if (!fxCache || now - fxCache.fetchedAt > FX_CACHE_MS) {
    const response = await fetch(FX_API_URL);
    if (!response.ok) throw new Error(`FX API HTTP ${response.status}`);

    const payload = await response.json() as {
      result?: string;
      conversion_rates?: Record<string, number>;
      rates?: Record<string, number>;
    };
    const rates = payload.conversion_rates || payload.rates;
    if (payload.result && payload.result !== 'success') throw new Error(`FX API result ${payload.result}`);
    if (!rates || typeof rates !== 'object') throw new Error('FX API response missing rates');

    fxCache = { fetchedAt: now, rates };
  }

  const rate = fxCache.rates[code];
  if (!Number.isFinite(rate) || rate <= 0) throw new Error(`FX API missing ${code}`);
  return { rate, source: 'ExchangeRate-API (https://www.exchangerate-api.com)' };
}

async function estimateUsdToCurrency(code: string): Promise<{ rate: number; source: string }> {
  try {
    return await getUsdRate(code);
  } catch (error) {
    console.warn('FX API quote failed, using static fallback:', error);
    const rate = staticFallbackRates[code];
    if (!Number.isFinite(rate) || rate <= 0) throw new Error(`No fallback FX rate for ${code}`);
    return { rate, source: 'fallback estimate' };
  }
}

async function sendEmail(to: string, subject: string, text: string, html?: string): Promise<boolean> {
  if (!EMAIL_API_KEY) {
    console.warn('EMAIL_API_KEY not set. Email delivery skipped.');
    return false;
  }
  try {
    const res = await fetch(EMAIL_API_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${EMAIL_API_KEY}`,
      },
      body: JSON.stringify({ from: EMAIL_FROM, to, subject, text, ...(html ? { html } : {}) }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return true;
  } catch (error) {
    console.error('Email send error:', error);
    return false;
  }
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function buildClaimEmail(payload: {
  claimCode: string;
  amountUsd: number;
  senderName?: string;
  botUsername: string;
  expectedLocalAmount?: number;
  currency?: string;
}): { subject: string; text: string; html: string } {
  const senderName = payload.senderName || 'Someone';
  const senderLine = payload.senderName ? `${payload.senderName} sent you` : 'You have received';
  const claimUrl = `https://t.me/${payload.botUsername}?start=claim_${payload.claimCode}`;
  const localLine = payload.expectedLocalAmount && payload.currency
    ? `Estimated local amount: ~${fmt(payload.expectedLocalAmount)} ${payload.currency}\n`
    : '';
  const safeCode = escapeHtml(payload.claimCode);
  const safeSender = escapeHtml(senderName);
  const safeClaimUrl = escapeHtml(claimUrl);
  const localHtml = payload.expectedLocalAmount && payload.currency
    ? `<tr><td style="padding:10px 0;color:#475569;">Estimated local amount</td><td align="right" style="padding:10px 0;color:#0f172a;font-weight:700;">~${fmt(payload.expectedLocalAmount)} ${escapeHtml(payload.currency)}</td></tr>`
    : '';

  const amountLine = payload.expectedLocalAmount && payload.currency
    ? `$${payload.amountUsd} USD (≈ ${fmt(payload.expectedLocalAmount)} ${payload.currency})`
    : `$${payload.amountUsd} USD`;

  return {
    subject: payload.senderName
      ? `${payload.senderName} sent you money — ready to claim`
      : `You have $${payload.amountUsd} waiting — claim it now`,
    text:
      `${senderLine} ${amountLine} through Settley Send.\n\n` +
      `Your claim code: ${payload.claimCode}\n\n` +
      `Open Telegram to collect:\n${claimUrl}\n\n` +
      `You pick where it lands — bank account, airtime, card, or crypto wallet. No fees to claim.`,
    html: `<!doctype html>
<html>
  <body style="margin:0;background:#f0fdf4;font-family:Inter,Segoe UI,Arial,sans-serif;color:#0f172a;">
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f0fdf4;padding:32px 12px;">
      <tr>
        <td align="center">
          <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;background:#ffffff;border:1px solid #d1fae5;border-radius:12px;overflow:hidden;box-shadow:0 4px 24px rgba(0,0,0,0.06);">
            <tr>
              <td style="padding:24px 28px 20px;border-bottom:1px solid #f0fdf4;background:#f9fafb;">
                <img src="https://settleysend.com/assets/settleysend-logo.svg" alt="Settley Send" width="140" style="display:block;max-width:140px;height:auto;" />
              </td>
            </tr>
            <tr>
              <td style="padding:32px 28px 16px;">
                <p style="margin:0 0 10px;color:#0f6b4b;font-size:12px;font-weight:800;letter-spacing:.1em;text-transform:uppercase;">You have money waiting</p>
                <h1 style="margin:0 0 14px;font-size:28px;line-height:1.2;color:#111111;font-weight:800;">${safeSender} sent you ${amountLine}</h1>
                <p style="margin:0;color:#6b7280;font-size:15px;line-height:1.6;">Use your claim code to collect the funds in Telegram. You choose how it's paid out — bank account, airtime, card, or crypto wallet.</p>
              </td>
            </tr>
            <tr>
              <td style="padding:8px 28px 24px;">
                <div style="background:#ecfdf5;border:1.5px solid #6ee7b7;border-radius:12px;padding:22px;text-align:center;">
                  <div style="color:#6b7280;font-size:11px;font-weight:800;text-transform:uppercase;letter-spacing:.1em;margin-bottom:8px;">Your claim code</div>
                  <div style="font-family:SFMono-Regular,Consolas,monospace;font-size:30px;font-weight:900;letter-spacing:.06em;color:#111111;">${safeCode}</div>
                </div>
              </td>
            </tr>
            <tr>
              <td style="padding:0 28px 24px;">
                <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-top:1px solid #f0f0f0;border-bottom:1px solid #f0f0f0;font-size:14px;">
                  <tr><td style="padding:11px 0;color:#6b7280;">Amount</td><td align="right" style="padding:11px 0;color:#111111;font-weight:700;">$${payload.amountUsd} USD</td></tr>
                  ${localHtml}
                  <tr><td style="padding:11px 0;color:#6b7280;">Payout options</td><td align="right" style="padding:11px 0;color:#111111;font-weight:700;">Bank · Airtime · Card · Crypto</td></tr>
                  <tr><td style="padding:11px 0;color:#6b7280;">Claim fees</td><td align="right" style="padding:11px 0;color:#0f6b4b;font-weight:700;">None</td></tr>
                </table>
              </td>
            </tr>
            <tr>
              <td style="padding:0 28px 32px;">
                <a href="${safeClaimUrl}" style="display:block;background:#0f6b4b;color:#ffffff;text-decoration:none;text-align:center;border-radius:10px;padding:15px 16px;font-weight:800;font-size:15px;letter-spacing:-.01em;">Collect my money in Telegram →</a>
                <p style="margin:16px 0 0;color:#9ca3af;font-size:12px;line-height:1.6;text-align:center;">This link opens Settley Send on Telegram. Your money is held securely until you claim it. No gas required — we cover the transfer fee.</p>
              </td>
            </tr>
            <tr>
              <td style="padding:16px 28px;border-top:1px solid #f0f0f0;background:#f9fafb;">
                <p style="margin:0;color:#9ca3af;font-size:11px;line-height:1.5;text-align:center;">Settley Send — instant cross-border transfers via Telegram. If you didn't expect this, you can safely ignore this email.</p>
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
  </body>
</html>`,
  };
}

// ---------------------------------------------------------------------------
// Bot handlers
// ---------------------------------------------------------------------------

bot.start(async (ctx) => {
  await deleteSession(ctx.chat.id);
  const payload = (ctx as any).startPayload;
  const s = await getSession(ctx.chat.id);

  // Referral tracking: ?start=ref_REF-XXXX — lightweight, no rewards yet.
  // Stored on session so attribution is wired when rewards launch later.
  if (typeof payload === 'string' && payload.startsWith('ref_')) {
    s.referredBy = payload.slice('ref_'.length).toUpperCase();
    await saveSession(ctx.chat.id, s);
  }

  // Receiver onboarding (via deep link)
  if (typeof payload === 'string' && payload.startsWith('claim_')) {
    const code = payload.slice('claim_'.length).toUpperCase();
    ctx.reply(
      "👋 Welcome to Settley Send!\n\n" +
      "Someone sent you money. You choose where it lands: bank, airtime, card, or wallet.\n\n" +
      "Tap below to check the claim and choose your payout.",
      Markup.inlineKeyboard([
        [Markup.button.callback('Claim my money', `claim_btn_${code}`)],
      ])
    );
    return;
  }


  if (payload === 'send') {
    s.stage = 'idle';
    await showTransferForm(ctx, {});
    return;
  }

  // Default onboarding (first-time or no payload)
  ctx.reply(
    "👋 Welcome to Settley Send.\n\n" +
    "Send money without needing the receiver's account number upfront. They choose where it lands when they claim.\n\n" +
    "What would you like to do?",
    onboardingKeyboard()
  );
});

bot.command('cancel', async (ctx) => {
  await deleteSession(ctx.chat.id);
  ctx.reply("All cleared. When you're ready, choose what you want to do.", onboardingKeyboard());
});

bot.command('currencies', (ctx) => ctx.reply(`I can send dollars to:\n\n${supportedCurrencyList()}.`));

bot.command('help', (ctx) => {
  ctx.reply(
    "I can help you send money to a person, then let them choose bank, airtime, card, or wallet.\n\n" +
    "To send: tap Send money, add your name, then tell me the amount and country.\n" +
    "To claim: tap Claim money and paste your claim code.",
    onboardingKeyboard()
  );
});

// ---- Role selection --------------------------------------------------------

bot.action('role_send', async (ctx) => {
  await ctx.answerCbQuery();
  const s = await getSession((ctx as any).chat.id);
  s.stage = 'idle';
  await showTransferForm(ctx, {});
});

// ---- Inline form callbacks ----

bot.action('form_country', async (ctx) => {
  await ctx.answerCbQuery();
  const buttons: any[][] = [];
  const entries = Object.entries(CURRENCIES);
  for (let i = 0; i < entries.length; i += 2) {
    const row: any[] = [];
    for (let j = i; j < Math.min(i + 2, entries.length); j++) {
      const [code, currency] = entries[j];
      row.push(Markup.button.callback(currency.country, `form_set_country_${code}`));
    }
    buttons.push(row);
  }
  buttons.push([Markup.button.callback('Back', 'form_back')]);
  ctx.reply('Select destination country:', Markup.inlineKeyboard(buttons));
});

async function updateTransferForm(ctx: any, draft: SendIntentDraft) {
  const svg = renderTransferFormSVG(draft);
  const svgBuffer = Buffer.from(svg, 'utf-8');
  
  try {
    await ctx.editMessageMedia({
      type: 'document',
      media: { source: svgBuffer, filename: 'transfer-form.svg' },
      caption: 'Tap a field below to fill it in.',
      ...transferFormKeyboard(draft)
    });
  } catch {
    // If edit fails, send a new message
    await ctx.replyWithDocument(
      { source: svgBuffer, filename: 'transfer-form.svg' },
      { caption: 'Tap a field below to fill it in.', ...transferFormKeyboard(draft) }
    );
  }
}

for (const [code, currency] of Object.entries(CURRENCIES)) {
  bot.action(`form_set_country_${code}`, async (ctx) => {
    await ctx.answerCbQuery();
    const s = await getSession(ctx.chat!.id);
    const draft = s.pendingIntentData || {};
    draft.toCurrency = code;
    s.pendingIntentData = draft;
    await saveSession(ctx.chat!.id, s);

    await updateTransferForm(ctx, draft);
  });
}

bot.action('form_amount', async (ctx) => {
  await ctx.answerCbQuery();
  const s = await getSession(ctx.chat!.id);
  s.stage = 'awaiting_form_amount';
  await saveSession(ctx.chat!.id, s);
  ctx.reply('How much would you like to send (in USD)?\n\nExample: 50');
});

bot.action('form_recipient', async (ctx) => {
  await ctx.answerCbQuery();
  const s = await getSession(ctx.chat!.id);
  s.stage = 'awaiting_form_recipient';
  await saveSession(ctx.chat!.id, s);
  ctx.reply('What\'s the recipient\'s name?\n\nJust their first name or nickname is fine.');
});

bot.action('form_back', async (ctx) => {
  await ctx.answerCbQuery();
  const s = await getSession(ctx.chat!.id);
  const draft = s.pendingIntentData || {};
  s.stage = 'idle';
  await saveSession(ctx.chat!.id, s);

  await updateTransferForm(ctx, draft);
});

bot.action('form_submit', async (ctx) => {
  await ctx.answerCbQuery();
  const s = await getSession(ctx.chat!.id);
  const draft = s.pendingIntentData;

  if (!draft?.amountUsd || !draft.toCurrency || !draft.recipientName) {
    ctx.reply('Please fill in all fields first.');
    return;
  }

  const code = draft.toCurrency.toUpperCase();
  const currency = CURRENCIES[code];
  if (!currency) {
    ctx.reply('Invalid currency selected. Please start over.');
    s.pendingIntentData = undefined;
    await saveSession(ctx.chat!.id, s);
    return;
  }

  // Check if sender name is set
  if (!s.senderName) {
    // Transition to sender name prompt, preserving the draft
    s.stage = 'awaiting_sender_name';
    await saveSession(ctx.chat!.id, s);
    ctx.reply(await senderNameReply({ capturedTransferDraft: draft }));
    return;
  }

  // Clear form state
  s.pendingIntentData = undefined;
  s.stage = 'idle';
  await saveSession(ctx.chat!.id, s);

  await processQuote(ctx, draft.amountUsd, code, draft.recipientName);
});

bot.action('role_claim', async (ctx) => {
  await ctx.answerCbQuery();
  const s = await getSession((ctx as any).chat.id);
  s.stage = 'idle';
  await saveSession((ctx as any).chat.id, s);
  ctx.reply(
    "Got it! Let's get your funds to you. 🎫\n\n" +
    "Please type your claim code below, or use the command:\n" +
    "`/claim STL-XXXXXXXXXXXX`\n\n" +
    "(The code looks like STL- followed by letters/numbers, e.g., STL-1A2B3C4D5E6F)"
  );
});

bot.action('show_currencies', async (ctx) => {
  await ctx.answerCbQuery();
  ctx.reply(`I can send dollars to:\n\n${supportedCurrencyList()}.`);
});

// ---- Claim processing (reusable for both command and deep-link button) -----

async function processClaim(ctx: any, code: string) {
  if (!code || !code.startsWith('STL-')) {
    ctx.reply('Please provide a valid claim code. Example: /claim STL-8F29');
    return;
  }

  let claim = await getClaim(code);
  if (!claim) {
    ctx.reply("❌ Invalid code. Please check with the sender and try again.");
    return;
  }

  // Expiration check
  if (claim.expiresAt < Date.now()) {
    await updateClaimStatus(code, 'expired');
    ctx.reply("❌ This claim code has expired. Please ask the sender to generate a new one.");
    return;
  }

  if (claim.status === 'claimed' || claim.status === 'settled') {
    ctx.reply("❌ This code has already been claimed.");
    return;
  }

  // Stale payout: order was created but USDC was never deposited to the provider.
  // Reset to funded so the receiver can choose a payout method and retry.
  if (claim.status === 'paying' && !claim.payoutDetails?.depositTxHash) {
    await updateClaimStatus(code, 'funded', {
      payoutMethod: undefined,
      payoutDetails: {
        ...(claim.payoutDetails || {}),
        priorStaleRef: claim.payoutDetails?.providerReference || '',
        staleResetAt: new Date().toISOString(),
      },
    });
    claim = (await getClaim(code))!;
    await ctx.reply('⚠️ Your previous payout did not complete. Please choose a payout method to try again.');
  }

  if (claim.status === 'paying') {
    ctx.reply('⏳ This payout is already in progress. Please wait for confirmation.');
    return;
  }

  if (claim.status !== 'funded' && claim.status !== 'delivering') {
    ctx.reply('This claim is not ready for payout yet. Please ask the sender to confirm payment first.');
    return;
  }

  const s = await getSession((ctx as any).chat.id);
  s.stage = 'awaiting_recipient_claim';
  s.pendingClaimCode = code;
  await saveSession((ctx as any).chat.id, s);

  const estimatedLocal = claim.expectedLocalAmount ?? claim.amountUsd;
  const senderLine = claim.senderName ? `From: ${claim.senderName}\n` : '';

  ctx.reply(
    `🎉 **${fmt(estimatedLocal)} ${claim.currency}** is waiting for you.\n\n` +
      senderLine +
      `How would you like to receive it?`,
    payoutMethodKeyboard()
  );
}

// ---- Claim command ---------------------------------------------------------

bot.command('claim', async (ctx) => {
  const args = (ctx.message as any).text.split(' ');
  const code = args[1]?.toUpperCase();
  await processClaim(ctx, code);
});

// ---- /mycodes — sender views past claim codes and can resend email ----------

const SELF_REFUNDABLE_STATUSES: ClaimStatus[] = ['pending', 'funded', 'bridging', 'delivering', 'expired', 'refund_pending'];

function isSelfRefundable(claim: Claim): boolean {
  return SELF_REFUNDABLE_STATUSES.includes(claim.status) && parseWalletTransferPlan(claim.payoutDetails).length > 0;
}

bot.command('mycodes', async (ctx) => {
  const chatId = ctx.chat!.id;
  const codes = await getSenderClaims(chatId);

  if (!codes.length) {
    ctx.reply(
      "You haven't sent any transfers yet.\n\nStart one by telling me who you'd like to send money to."
    );
    return;
  }

  const statusLabel: Record<string, string> = {
    pending: 'Awaiting payment',
    funded: 'Ready to claim',
    delivering: 'Sent to receiver',
    claimed: 'Claimed',
    paying: 'Processing payout',
    settled: 'Completed',
    expired: 'Expired',
    refund_pending: 'Refund pending',
    refunding: 'Refunding',
    refunded: 'Refunded',
    bridging: 'Bridging',
  };

  // Group codes by status for cleaner display
  const unspent = codes.filter(c => !['claimed', 'settled', 'refunded'].includes(c.status));
  const completed = codes.filter(c => ['claimed', 'settled', 'refunded'].includes(c.status));

  const lines: string[] = [];
  const buttons: any[][] = [];

  if (unspent.length) {
    lines.push('*Unspent transfers*');
    for (const c of unspent) {
      const label = statusLabel[c.status] || c.status;
      const date = new Date(c.createdAt).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
      lines.push(`\`${c.code}\` · $${c.amountUsd} · ${label} · ${date}`);
      
      // Add action buttons for each unspent code
      const row: any[] = [];
      row.push(Markup.button.callback('Copy link', `mycodes_link_${c.code}`));
      row.push(Markup.button.callback('Send email', `resend_email_${c.code}`));
      buttons.push(row);
      
      if (isSelfRefundable(c)) {
        buttons.push([Markup.button.callback('Refund me', `refund_self_${c.code}`)]);
      }
    }
  }

  if (completed.length) {
    lines.push('\n*Completed*');
    for (const c of completed) {
      const label = statusLabel[c.status] || c.status;
      const date = new Date(c.createdAt).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
      lines.push(`\`${c.code}\` · $${c.amountUsd} · ${label} · ${date}`);
    }
  }

  await ctx.reply(
    lines.join('\n') + '\n\nTap below to copy a link, send an email, or request a refund.',
    buttons.length
      ? Markup.inlineKeyboard(buttons)
      : {}
  );
});

// ---- /mycodes — copy link for a specific code ------------------------------

bot.action(/^mycodes_link_(STL-.+)$/, async (ctx) => {
  await ctx.answerCbQuery();
  const code = ctx.match[1];
  const claim = await getClaim(code);
  if (!claim || claim.senderChatId !== ctx.chat!.id) {
    ctx.reply('Claim not found.');
    return;
  }
  const claimLink = claim.paymentLink || `https://t.me/${ctx.botInfo.username}?start=claim_${code}`;
  ctx.reply(
    `Claim link for \`${code}\`:\n\n${claimLink}\n\nShare this with the receiver.`,
    { disable_notification: true }
  );
});

// ---- Self-serve refund: sender reclaims their own unclaimed transfer -------

bot.action(/^refund_self_(STL-.+)$/, async (ctx) => {
  await ctx.answerCbQuery();
  const code = ctx.match[1];
  const claim = await getClaim(code);
  if (!claim || claim.senderChatId !== ctx.chat!.id) {
    ctx.reply('Claim not found.');
    return;
  }
  if (!isSelfRefundable(claim)) {
    ctx.reply(`\`${code}\` isn't refundable right now (status: ${claim.status}).`);
    return;
  }
  const wallet = claim.payoutDetails?.payer || '';
  const masked = wallet ? `${wallet.slice(0, 6)}…${wallet.slice(-4)}` : 'your wallet';
  ctx.reply(
    `Refund **$${claim.amountUsd}** from \`${code}\` back to ${masked}?\n\nThis can't be undone.`,
    Markup.inlineKeyboard([
      [Markup.button.callback('✅ Yes, refund me', `confirm_refund_self_${code}`)],
      [Markup.button.callback('Cancel', 'restart')],
    ])
  );
});

bot.action(/^confirm_refund_self_(STL-.+)$/, async (ctx) => {
  await ctx.answerCbQuery();
  const code = ctx.match[1];
  const claim = await getClaim(code);
  if (!claim || claim.senderChatId !== ctx.chat!.id || !isSelfRefundable(claim)) {
    ctx.reply(`\`${code}\` is no longer refundable.`);
    return;
  }
  try {
    const { txHashes } = await refundClaimToPayer(claim, { source: `sender:${ctx.chat!.id}` });
    ctx.reply(`✅ Refunded. Tx: \`${txHashes[0]?.slice(0, 18)}…\``);
  } catch (e: any) {
    ctx.reply(`⚠️ Refund failed: ${e.message}. It's queued — try again shortly or contact support.`);
  }
});

// ---- Resend claim email for a specific code --------------------------------

bot.action(/^resend_email_(STL-.+)$/, async (ctx) => {
  await ctx.answerCbQuery();
  const code = ctx.match[1];
  const claim = await getClaim(code);
  if (!claim) {
    ctx.reply('Claim not found. It may have expired.');
    return;
  }
  const s = await getSession(ctx.chat!.id);
  s.pendingClaimCode = code;
  s.stage = 'awaiting_email_input';
  await saveSession(ctx.chat!.id, s);
  ctx.reply(`📧 What email should I resend the claim code \`${code}\` to?`);
});

// ---- Deep-link claim button handler ----------------------------------------

bot.action(/^claim_btn_(.+)/, async (ctx) => {
  await ctx.answerCbQuery();
  const code = ctx.match[1].toUpperCase();
  await processClaim(ctx, code);
});

// ---- Payout selection handlers ---------------------------------------------

function payoutHandler(method: PayoutMethod, prompt: string) {
  return async (ctx: any) => {
    await ctx.answerCbQuery();
    const s = await getSession(ctx.chat!.id);
    
    // Only require pendingClaimCode, allow switching methods even if already in awaiting_payout_details
    if (!s.pendingClaimCode) {
      ctx.reply('Please start a claim with /claim <CODE> first.');
      return;
    }
    
    s.payoutMethod = method;
    s.stage = 'awaiting_payout_details';
    await saveSession(ctx.chat!.id, s);
    ctx.reply(prompt);
  };
}

bot.action('payout_bank', payoutHandler('bank', 'Enter your bank name and account number.\n\nExample: `GTBank, 0123456789`\n\nWe\'ll look up your account name automatically.'));
bot.action('payout_airtime', payoutHandler('airtime', 'Please enter the phone number to top up.\nExample: +234 812 345 6789'));
bot.action('payout_card', payoutHandler('card', 'A virtual Visa card will be generated for you. Type "ok" to confirm.'));
bot.action('payout_wallet', payoutHandler('wallet', 'Paste your EVM wallet address (starts with 0x). No gas needed — we send directly to you.'));

function toFriendlyBankError(error: unknown): string {
  const msg = error instanceof Error ? error.message.toLowerCase() : '';
  if (msg.includes('account') && (msg.includes('not found') || msg.includes('invalid') || msg.includes('mismatch'))) {
    return "We couldn't find that account. Please check the account number and bank name.";
  }
  if (msg.includes('bank') && (msg.includes('unsupported') || msg.includes('unknown'))) {
    return "That bank isn't supported yet. Try entering the bank code directly, or choose a different payout method.";
  }
  if (msg.includes('timeout') || msg.includes('network') || msg.includes('failed to fetch')) {
    return "We couldn't reach the bank network right now. Please try again in a moment.";
  }
  return "Something went wrong with the bank transfer. Please check your details and try again.";
}

bot.action('confirm_bank_payout', async (ctx) => {
  await ctx.answerCbQuery();
  const s = await getSession(ctx.chat!.id);

  if (!s.pendingClaimCode || !s.pendingBankDetails) {
    ctx.reply('Session expired. Please start over with /claim <CODE>.');
    return;
  }

  const claim = await getClaim(s.pendingClaimCode);
  if (!claim) {
    ctx.reply('Session expired. Please start over with /claim <CODE>.');
    s.stage = 'idle';
    await saveSession(ctx.chat!.id, s);
    return;
  }

  if (claim.expiresAt < Date.now()) {
    await updateClaimStatus(s.pendingClaimCode, 'expired');
    ctx.reply('❌ This claim has expired. Please ask the sender to generate a new one.');
    s.stage = 'idle';
    s.pendingClaimCode = undefined;
    s.pendingBankDetails = undefined;
    await saveSession(ctx.chat!.id, s);
    return;
  }

  const parsedDetails = s.pendingBankDetails as ParsedBankDetails;

  const bankLocked = await lockClaimForPayout(s.pendingClaimCode, 'bank', {
    ...(parsedDetails as unknown as Record<string, string>),
    lockedAt: new Date().toISOString(),
  });
  if (!bankLocked) {
    const latest = await getClaim(s.pendingClaimCode);
    if (latest?.status === 'paying' || latest?.status === 'settled') {
      ctx.reply('⏳ This payout is already in progress. Please wait for confirmation.');
    } else {
      ctx.reply('This claim is no longer available for payout. Please restart.');
      s.stage = 'idle';
      s.pendingClaimCode = undefined;
      s.pendingBankDetails = undefined;
      s.payoutMethod = undefined;
      await saveSession(ctx.chat!.id, s);
    }
    return;
  }

  await ctx.reply('Processing your bank transfer...');
  await ctx.sendChatAction('typing');

  try {
    const payoutOrder = await initiateSwitchBankPayout(claim, parsedDetails);

    if (!payoutOrder.depositAddress) {
      throw new Error('Bank payout service did not respond correctly. Please try again.');
    }

    const depositDisplayAmount = payoutOrder.depositAmount ?? String(claim.amountUsd);
    console.log(`Switch deposit: ${depositDisplayAmount} ${payoutOrder.depositToken} on ${payoutOrder.depositChain} → ${payoutOrder.depositAddress}`);

    const depositResult = await executeEscrowTransferTo(
      payoutOrder.depositChain as ChainId,
      payoutOrder.depositToken,
      payoutOrder.depositAddress as `0x${string}`,
      depositDisplayAmount,
    );
    const depositTxHash = depositResult.txHash;

    await updateClaimStatus(s.pendingClaimCode, 'paying', {
      payoutDetails: {
        ...parsedDetails,
        provider: payoutOrder.provider,
        providerStatus: payoutOrder.status,
        providerReference: payoutOrder.reference || '',
        depositAddress: payoutOrder.depositAddress || '',
        depositAmount: payoutOrder.depositAmount || '',
        depositAsset: payoutOrder.depositAsset || '',
        receiverChatId: String(ctx.chat!.id),
        ...(depositTxHash ? { depositTxHash } : {}),
      },
    });

    s.stage = 'idle';
    s.pendingClaimCode = undefined;
    s.pendingBankDetails = undefined;
    s.payoutMethod = undefined;
    await saveSession(ctx.chat!.id, s);

    ctx.reply(
      `✅ **Transfer on its way.**\n\n` +
      `${fmt(claim.expectedLocalAmount ?? claim.amountUsd)} ${claim.currency} to ${parsedDetails.accountName} · ${parsedDetails.bank} · ****${parsedDetails.accountNumber.slice(-4)}\n\n` +
      `Funds usually arrive within a few minutes.`
    );
  } catch (error) {
    if (s.pendingClaimCode) await updateClaimStatus(s.pendingClaimCode, 'funded');
    s.stage = 'idle';
    s.pendingClaimCode = undefined;
    s.pendingBankDetails = undefined;
    s.payoutMethod = undefined;
    await saveSession(ctx.chat!.id, s);
    console.error('Bank payout failed:', error);
    ctx.reply(
      `Something went wrong.\n\n${toFriendlyBankError(error)}`,
      Markup.inlineKeyboard([
        [Markup.button.callback('Try again', 'payout_bank')],
        [Markup.button.callback('Cancel', 'restart')],
      ])
    );
  }
});

bot.action('reenter_bank_details', async (ctx) => {
  await ctx.answerCbQuery();
  const s = await getSession(ctx.chat!.id);
  s.pendingBankDetails = undefined;
  s.stage = 'awaiting_payout_details';
  await saveSession(ctx.chat!.id, s);
  ctx.reply(
    'No problem — please enter your bank name and account number.\n\nExample: `GTBank, 0123456789`'
  );
});

// ---- Text handler (main flow) ----------------------------------------------

bot.on('text', async (ctx) => {
  const text = (ctx.message as any).text as string;
  if (!text || text.startsWith('/')) return;

  const normalizedText = text.trim().toLowerCase();
  const rawClaimCodeMatch = text.trim().match(/^(STL-[A-Z0-9]{4,})$/i);
  if (rawClaimCodeMatch) {
    await processClaim(ctx, rawClaimCodeMatch[1].toUpperCase());
    return;
  }

  if (/^(send|send money|send funds|new transfer|start over|restart)$/i.test(normalizedText)) {
    await deleteSession(ctx.chat.id);
    const next = await getSession(ctx.chat.id);
    next.stage = 'idle';
    await showTransferForm(ctx, {});
    return;
  }

  if (/^(claim|claim money|receive|receive money)$/i.test(normalizedText)) {
    await deleteSession(ctx.chat.id);
    const next = await getSession(ctx.chat.id);
    next.stage = 'idle';
    ctx.reply(
      "Paste your claim code and I'll help you choose where the money lands.\n\n" +
      "Example: STL-1A2B3C4D5E6F"
    );
    return;
  }

  const s = await getSession(ctx.chat.id);

  // --- Sender onboarding input ---
  if (s.stage === 'awaiting_sender_name') {
    const senderName = cleanName(text);
    if (!senderName) {
      ctx.reply(await senderNameReply({ previousInputCouldNotBeUsed: true }));
      return;
    }

    s.senderName = senderName;
    const draft = s.pendingIntentData;

    if (draft?.amountUsd && draft.amountUsd > 0 && draft.amountUsd <= MAX_USD) {
      const code = (draft.toCurrency || '').toUpperCase();
      const currency = CURRENCIES[code];
      if (currency && draft.recipientName) {
        s.stage = 'idle';
        s.amountUsd = undefined;
        s.currencyCode = undefined;
        s.country = undefined;
        s.pendingIntentData = undefined;
        await saveSession(ctx.chat!.id, s);
        await processQuote(ctx, draft.amountUsd, code, draft.recipientName);
        return;
      }
      if (currency) {
        s.stage = 'awaiting_recipient_name';
        s.amountUsd = draft.amountUsd;
        s.currencyCode = code;
        s.country = currency.country;
        s.pendingIntentData = { ...draft, toCurrency: code, recipientName: undefined };
        await saveSession(ctx.chat!.id, s);
        ctx.reply(await transferDetailsReply({
          senderName,
          amountUsd: draft.amountUsd,
          country: currency.country,
          missing: ['recipientName'],
        }));
        return;
      }
    }

    // If draft is incomplete, start the inline form flow
    s.stage = 'idle';
    await saveSession(ctx.chat!.id, s);
    await showTransferForm(ctx, draft || {});
    return;
  }

  // --- Missing recipient continuation ---
  if (s.stage === 'awaiting_recipient_name' && s.amountUsd && s.currencyCode) {
    const recipientName = cleanName(text);
    if (!recipientName) {
      ctx.reply(await transferDetailsReply({
        amountUsd: s.amountUsd,
        currencyCode: s.currencyCode,
        country: s.country,
        missing: ['recipientName'],
      }));
      return;
    }

    const amount = s.amountUsd;
    const code = s.currencyCode;
    s.stage = 'idle';
    s.amountUsd = undefined;
    s.currencyCode = undefined;
    s.country = undefined;
    s.pendingIntentData = undefined;
    await saveSession(ctx.chat!.id, s);

    await processQuote(ctx, amount, code, recipientName);
    return;
  }

  // --- Inline form input handlers ---
  if (s.stage === 'awaiting_form_amount') {
    const amountMatch = text.match(/\$?\s?(\d+(?:\.\d{1,2})?)/);
    const amount = amountMatch ? parseFloat(amountMatch[1]) : NaN;
    
    if (isNaN(amount) || amount <= 0 || amount > MAX_USD) {
      ctx.reply(`Please enter a valid amount between $1 and $${MAX_USD}.`);
      return;
    }
    
    const draft = s.pendingIntentData || {};
    draft.amountUsd = amount;
    s.pendingIntentData = draft;
    s.stage = 'idle';
    await saveSession(ctx.chat!.id, s);

    const svg = renderTransferFormSVG(draft);
    const svgBuffer = Buffer.from(svg, 'utf-8');
    await ctx.replyWithPhoto(
      { source: svgBuffer },
      { caption: 'Tap a field below to fill it in.', ...transferFormKeyboard(draft) }
    );
    return;
  }

  if (s.stage === 'awaiting_form_recipient') {
    const recipientName = cleanName(text);
    if (!recipientName) {
      ctx.reply("That doesn't look like a valid name. Please try again.");
      return;
    }

    const draft = s.pendingIntentData || {};
    draft.recipientName = recipientName;
    s.pendingIntentData = draft;
    s.stage = 'idle';
    await saveSession(ctx.chat!.id, s);

    const svg = renderTransferFormSVG(draft);
    const svgBuffer = Buffer.from(svg, 'utf-8');
    await ctx.replyWithPhoto(
      { source: svgBuffer },
      { caption: 'Tap a field below to fill it in.', ...transferFormKeyboard(draft) }
    );
    return;
  }

  // --- Estimate confirmation stage ---
  if (s.stage === 'awaiting_verification' && s.pendingVerificationData) {
    ctx.reply(
      'Use the buttons above to confirm the estimate or change the details.',
      Markup.inlineKeyboard([
        [Markup.button.callback('Confirm estimate', 'confirm_payment')],
        [Markup.button.callback('Change details', 'change_details')],
      ])
    );
    return;
  }

  // --- Claim PIN verification (opt-in 2FA) ---
  if (s.stage === 'awaiting_claim_pin' && s.pendingClaimCode) {
    const pin = text.trim();
    const claim = await getClaim(s.pendingClaimCode);
    const expectedPin = claim?.payoutDetails?.claimPin as string | undefined;
    if (pin === expectedPin) {
      s.verifiedClaimPin = s.pendingClaimCode;
      s.stage = 'idle';
      await saveSession(ctx.chat!.id, s);
      await processClaim(ctx, s.pendingClaimCode);
      return;
    } else {
      ctx.reply(
        "That PIN doesn't match. Try again, or ask the sender for the correct PIN.",
        Markup.inlineKeyboard([
          [Markup.button.callback("I don't have a PIN", 'cancel_claim')],
        ])
      );
      return;
    }
  }

  // --- Email delivery input ---
  if (s.stage === 'awaiting_email_input' && s.pendingClaimCode) {
    const email = text.trim();
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    const claim = await getClaim(s.pendingClaimCode);

    if (!emailRegex.test(email)) {
      ctx.reply("That doesn't look like a valid email address. Please try again or type /cancel.");
      return;
    }

    const claimCode = s.pendingClaimCode;
    const emailPayload = {
      to: email,
      ...buildClaimEmail({
        claimCode,
        amountUsd: claim?.amountUsd ?? 0,
        senderName: claim?.senderName,
        botUsername: ctx.botInfo.username,
        expectedLocalAmount: claim?.expectedLocalAmount,
        currency: claim?.currency,
      }),
    };

    ctx.reply(`Sending claim code to ${email}...`);

    const success = await sendEmail(emailPayload.to, emailPayload.subject, emailPayload.text, emailPayload.html);
    
    if (success) {
      await ctx.reply(
        `Email sent to ${email}.\n\n` +
        `You can also copy the link below or send to another email.`,
        Markup.inlineKeyboard([
          [Markup.button.callback('Copy link', 'delivery_link')],
          [Markup.button.callback('Send by email', 'delivery_email')],
          [Markup.button.callback('Done', 'restart')]
        ])
      );
    } else {
      await ctx.reply(`Email delivery failed. Please copy this code manually and send it to your recipient: \`${claimCode}\``);
    }

    if (claim) await updateClaimStatus(claimCode, 'delivering');
    // Return to delivery menu so user can also copy link or send another email
    s.stage = 'awaiting_delivery_choice';
    await saveSession(ctx.chat!.id, s);
    return;
  }

  // --- Payout details input ---
  if (s.stage === 'awaiting_payout_details' && s.pendingClaimCode) {
    const claim = await getClaim(s.pendingClaimCode);
    if (!claim) {
      ctx.reply('Session expired. Please start over with /claim <CODE>.');
      s.stage = 'idle';
      await saveSession(ctx.chat!.id, s);
      return;
    }

    // Expiration check
    if (claim.expiresAt < Date.now()) {
      await updateClaimStatus(s.pendingClaimCode, 'expired');
      ctx.reply("❌ This claim has expired. Please ask the sender to generate a new one.");
      s.stage = 'idle';
      s.pendingClaimCode = undefined;
      await saveSession(ctx.chat!.id, s);
      return;
    }

    const method = s.payoutMethod;
    const input = text.trim();
    let isValid = false;
    let parsedDetails: any = { raw: input };

    // --- PAYOUT VALIDATION ---
    if (method === 'wallet') {
      // Simple EVM address validation
      if (/^0x[a-fA-F0-9]{40}$/.test(input)) {
        isValid = true;
        parsedDetails = { address: input, chain: 'evm' };
      } else {
        ctx.reply("⚠️ That doesn't look like a valid EVM wallet address. Please ensure it starts with 0x and is 42 characters long.\n\nExample: `0x742d35Cc6634C0532925a3b844Bc454e4438f44e`");
        return; // Stay in awaiting_payout_details stage
      }
    } else if (method === 'bank') {
      // Accept "GTBank, 0123456789" or newline-separated or "GTBank 0123456789"
      const parts = input.split(/[,\n|]/).map((p) => p.trim()).filter(Boolean);
      // Extract the first long digit sequence as the account number, rest as bank name
      let bankName = '';
      let accountNumber = '';
      let accountName = '';
      for (const part of parts) {
        const digits = part.replace(/\D/g, '');
        if (!accountNumber && digits.length >= 8) {
          accountNumber = digits;
        } else if (!bankName) {
          bankName = part;
        } else {
          accountName = accountName ? `${accountName} ${part}` : part;
        }
      }
      // Fallback: single string with embedded digits e.g. "GTBank 0123456789"
      if (!bankName || !accountNumber) {
        const m = input.match(/^([^\d]+?)\s+(\d{8,})\s*(.*)$/);
        if (m) {
          bankName = m[1].trim();
          accountNumber = m[2];
          accountName = m[3].trim();
        }
      }
      if (bankName && accountNumber.length >= 8) {
        isValid = true;
        parsedDetails = {
          bank: bankName,
          accountNumber,
          accountName: accountName || '',
        } satisfies ParsedBankDetails;
      } else {
        ctx.reply("⚠️ Please enter your bank name and account number.\n\nExample: `GTBank, 0123456789`");
        return;
      }
    } else if (method === 'airtime') {
      // Basic phone number validation (10-15 digits, optional +)
      if (/^\+?\d{10,15}$/.test(input.replace(/\s/g, ''))) {
        isValid = true;
        parsedDetails = { phoneNumber: input.replace(/\s/g, '') };
      } else {
        ctx.reply("⚠️ That doesn't look like a valid phone number. Please include the country code.\n\nExample: `+2348123456789`");
        return;
      }
    } else if (method === 'card') {
      isValid = true;
      parsedDetails = { confirmed: true };
    }

    if (!isValid) return;

    if (method === 'bank') {
      if (!process.env.SWITCH_SERVICE_KEY || claim.currency !== SWITCH_PAYOUT_CURRENCY) {
        ctx.reply(
          `Bank payout is currently available only for ${SWITCH_PAYOUT_CURRENCY}.\n\nPlease choose another payout method.`,
          payoutMethodKeyboard()
        );
        return;
      }

      await ctx.sendChatAction('typing');

      let resolvedName: string | undefined;
      try {
        const lookup = await lookupBankAccount(
          (parsedDetails as ParsedBankDetails).bank,
          (parsedDetails as ParsedBankDetails).accountNumber,
        );
        resolvedName = lookup?.name;
      } catch {
        // non-fatal — we'll ask the user to confirm without a name
      }

      s.pendingBankDetails = {
        bank: (parsedDetails as ParsedBankDetails).bank,
        accountNumber: (parsedDetails as ParsedBankDetails).accountNumber,
        accountName: resolvedName || (parsedDetails as ParsedBankDetails).accountName || '',
      };
      s.stage = 'awaiting_bank_confirmation';
      await saveSession(ctx.chat!.id, s);

      const lastFour = (parsedDetails as ParsedBankDetails).accountNumber.slice(-4);
      if (resolvedName) {
        ctx.reply(
          `We found this account:\n\n` +
          `👤 **${resolvedName}**\n` +
          `🏦 ${(parsedDetails as ParsedBankDetails).bank} · ****${lastFour}\n\n` +
          `Is this the right account?`,
          Markup.inlineKeyboard([
            [Markup.button.callback('✅ Yes, send it here', 'confirm_bank_payout')],
            [Markup.button.callback('❌ Re-enter details', 'reenter_bank_details')],
          ])
        );
      } else {
        ctx.reply(
          `We couldn't verify the account name. Please double-check your details:\n\n` +
          `🏦 ${(parsedDetails as ParsedBankDetails).bank} · ****${lastFour}\n\n` +
          `Do you want to proceed or re-enter?`,
          Markup.inlineKeyboard([
            [Markup.button.callback('Proceed anyway', 'confirm_bank_payout')],
            [Markup.button.callback('Re-enter details', 'reenter_bank_details')],
          ])
        );
      }
      return;
    }

    if (method === 'wallet') {
      const payoutLockDetails = {
        ...(claim.payoutDetails || {}),
        ...parsedDetails,
        lockedAt: new Date().toISOString(),
      };
      const locked = await lockClaimForPayout(s.pendingClaimCode, method, payoutLockDetails);
      if (!locked) {
        const latest = await getClaim(s.pendingClaimCode);
        if (latest?.status === 'paying') {
          ctx.reply('⏳ This payout is already in progress. Please wait for confirmation.');
          return;
        }
        ctx.reply('This claim is not available for wallet payout anymore. Please restart the claim flow.');
        s.stage = 'idle';
        s.pendingClaimCode = undefined;
        s.payoutMethod = undefined;
        await saveSession(ctx.chat!.id, s);
        return;
      }
      try {
        const transferPlan = parseWalletTransferPlan(claim.payoutDetails);
        if (transferPlan.length > 1) {
          const payouts = await executeWalletPayoutPlan(claim, parsedDetails.address, transferPlan);
          await updateClaimStatus(s.pendingClaimCode, 'settled', {
            payoutMethod: method,
            payoutDetails: {
              ...(claim.payoutDetails || {}),
              ...parsedDetails,
              txHashes: payouts.map((payout) => payout.txHash).join(','),
              chain: claim.sourceChain,
              tokenSummary: payouts.map((payout) => payout.token).join('+'),
              settledAt: new Date().toISOString(),
            },
          });

          s.stage = 'idle';
          s.pendingClaimCode = undefined;
          s.payoutMethod = undefined;
          await saveSession(ctx.chat!.id, s);

          ctx.reply(
            `✅ **Paid onchain.**\n\n` +
              `$${claim.amountUsd} sent to ${parsedDetails.address.slice(0, 10)}...\n` +
              `Chain: ${chainLabel(claim.sourceChain)}\n` +
              payouts.map((payout) => `${payout.token}: ${txExplorerUrl(payout.chain, payout.txHash)}`).join('\n')
          );
          return;
        }

        const payout = await executeWalletPayout(claim, parsedDetails.address);
        await updateClaimStatus(s.pendingClaimCode, 'settled', {
          payoutMethod: method,
          payoutDetails: {
            ...(claim.payoutDetails || {}),
            ...parsedDetails,
            txHash: payout.txHash,
            chain: payout.chain,
            token: payout.token,
            settledAt: new Date().toISOString(),
          },
        });

        s.stage = 'idle';
        s.pendingClaimCode = undefined;
        s.payoutMethod = undefined;
        await saveSession(ctx.chat!.id, s);

        const txUrl = txExplorerUrl(payout.chain, payout.txHash);
        ctx.reply(
          `✅ **Paid onchain.**\n\n` +
            `$${claim.amountUsd} ${payout.token} sent to ${parsedDetails.address.slice(0, 10)}...\n` +
            `Chain: ${chainLabel(payout.chain)}\n` +
            `Tx: ${txUrl}`
        );
        return;
      } catch (error) {
        console.error('Wallet payout failed:', error);
        // Reset back to 'funded' so the receiver can retry — not a
        // dead-end "contact support" state. Same reset the bank-payout
        // initiation path already does.
        if (s.pendingClaimCode) {
          await updateClaimStatus(s.pendingClaimCode, 'funded', {
            payoutDetails: {
              ...(claim.payoutDetails || {}),
              payoutFailedAt: new Date().toISOString(),
              payoutError: (error as any)?.shortMessage || (error as any)?.message || 'Unknown error',
            },
          });
        }
        ctx.reply(
          `The wallet payout didn't go through. Your money is safe — try again, or pick a different way to receive.`,
          payoutMethodKeyboard()
        );
        return;
      }
    }

    if (method === 'airtime' || method === 'card') {
      ctx.reply(
        `${method === 'airtime' ? 'Airtime' : 'Virtual card'} payouts are not configured in this deployment yet.\n\n` +
          `Please choose bank (NGN) or crypto wallet for a live payout.`,
        payoutMethodKeyboard()
      );
      return;
    }

    ctx.reply('Unsupported payout method. Please choose a payout option again.', payoutMethodKeyboard());
    return;
  }

  // --- Recipient claim flow (old stage, redirect to buttons) ---
  if (s.stage === 'awaiting_recipient_claim') {
    ctx.reply('Please use the buttons above to select your payout method.');
    return;
  }

  // --- Sender flow: parse intent ---
  if (!s.senderName) {
    const preSenderIntent = await extractIntent(text, s.pendingIntentData || {});
    s.language = preSenderIntent.language;
    const preSenderDraft = mergeIntentDraft(s.pendingIntentData, preSenderIntent);
    if (preSenderDraft.amountUsd || preSenderDraft.toCurrency || preSenderDraft.recipientName) {
      s.pendingIntentData = preSenderDraft;
    }
    s.stage = 'awaiting_sender_name';
    await saveSession(ctx.chat!.id, s);
    ctx.reply(await senderNameReply({ capturedTransferDraft: preSenderDraft }));
    return;
  }

  await ctx.sendChatAction('typing');
  const intent = await extractIntent(text, s.pendingIntentData || {});
  s.language = intent.language;
  const draft = mergeIntentDraft(s.pendingIntentData, intent);
  s.pendingIntentData = draft;

  if (!draft.amountUsd) {
    await saveSession(ctx.chat!.id, s);
    ctx.reply(intent.greeting || composeMissingDetailsPrompt(draft));
    return;
  }
  if (draft.amountUsd <= 0 || draft.amountUsd > MAX_USD) {
    ctx.reply(`I can help with amounts between $1 and $${fmt(MAX_USD)}. How much would you like to send?`);
    return;
  }
  const code = (draft.toCurrency || '').toUpperCase();
  const currency = CURRENCIES[code];
  if (!currency) {
    if (code) {
      s.pendingIntentData = { ...draft, toCurrency: undefined };
      await saveSession(ctx.chat!.id, s);
      ctx.reply(
        `I can't send to ${code} just yet. Right now I support:\n\n${supportedCurrencyList()}.\n\n` +
          'Want to send to one of those instead?'
      );
    } else {
      ctx.reply(intent.greeting || composeMissingDetailsPrompt(draft));
    }
    return;
  }

  if (!draft.recipientName) {
    s.stage = 'awaiting_recipient_name';
    s.amountUsd = draft.amountUsd;
    s.currencyCode = code;
    s.country = currency.country;
    s.pendingIntentData = { ...draft, toCurrency: code, recipientName: undefined };
    await saveSession(ctx.chat!.id, s);
    ctx.reply(intent.greeting || composeMissingDetailsPrompt(draft));
    return;
  }

  // --- Estimate and payment confirmation flow ---
  s.pendingIntentData = undefined;
  s.stage = 'idle';
  s.amountUsd = undefined;
  s.currencyCode = undefined;
  s.country = undefined;
  await saveSession(ctx.chat!.id, s);
  if (intent.greeting && !intent.needsHelp) {
    await ctx.reply(intent.greeting);
  }
  await processQuote(ctx, draft.amountUsd, code, draft.recipientName);
});

// ---- Reusable Quote & Verification Logic ------------------------------------

async function processQuote(ctx: any, amount: number, code: string, recipientName: string) {
  const s = await getSession(ctx.chat!.id);
  const currency = CURRENCIES[code];
  
  if (!currency) {
    ctx.reply(`I can't send to ${code} just yet. I currently support: ${supportedCurrencyList()}.`);
    return;
  }

  await ctx.sendChatAction('typing');

  const { rate, source } = await estimateUsdToCurrency(code);
  const expectedOut = amount * rate;

  s.stage = 'awaiting_verification';
  s.amountUsd = undefined;
  s.currencyCode = undefined;
  s.country = undefined;
  s.pendingIntentData = undefined;
  s.pendingPaymentData = undefined;
  s.pendingVerificationData = {
    amountUsd: amount,
    toCurrency: code,
    country: currency.country,
    expectedOut,
    rate,
    senderName: s.senderName,
    recipientName,
  };
  await saveSession(ctx.chat!.id, s);

  ctx.reply(
    `Here's your transfer summary:\n\n` +
      `From: ${s.senderName}\n` +
      `To: ${recipientName}\n` +
      `You send: $${amount}\n` +
      `They receive: ~${fmt(expectedOut)} ${currency.code}\n\n` +
      `The rate may shift slightly by the time payment clears. ${recipientName} picks where it lands — no account number needed from you.`,
    Markup.inlineKeyboard([
      [Markup.button.callback('Confirm', 'confirm_payment')],
      [Markup.button.callback('Change details', 'change_details')],
    ])
  );
}

// ---- Verification & Recovery Handlers ---------------------------------------

bot.action('confirm_payment', async (ctx) => {
  await ctx.answerCbQuery();
  const s = await getSession(ctx.chat!.id);
  const existingReference = s.stage === 'awaiting_payment' ? s.pendingPaymentData?.paymentReference : undefined;
  if (existingReference) {
    let existingPaymentClaim = await getClaim(existingReference);
    if (existingPaymentClaim?.status === 'pending' && existingPaymentClaim.expiresAt < Date.now()) {
      await updateClaimStatus(existingReference, 'expired');
      existingPaymentClaim = await getClaim(existingReference);
      s.stage = 'idle';
      s.pendingPaymentData = undefined;
      await saveSession(ctx.chat!.id, s);
      ctx.reply('❌ Your previous payment link has expired. Please confirm the estimate again to create a new payment link.');
      return;
    }
    if (existingPaymentClaim?.status === 'pending') {
      const existingLink = existingPaymentClaim.paymentLink || paymentUrl(existingReference, existingPaymentClaim.amountUsd, {
        apiBase: PAY_API_BASE_URL,
        botUsername: ctx.botInfo.username,
      });
      ctx.reply(
        `You already have an active payment link for this transfer.\n\n` +
          `Payment reference: \`${existingReference}\`\n` +
          `Amount: **$${existingPaymentClaim.amountUsd}**\n\n` +
          `Open the payment page below to continue.`,
        Markup.inlineKeyboard([
          [Markup.button.url('💳 Open Payment Page', existingLink)],
          [Markup.button.callback('Check payment status', 'check_payment')],
          [Markup.button.callback('Cancel', 'restart')],
        ])
      );
      return;
    }
  }

  if (!s.pendingVerificationData) {
    ctx.reply('Session expired. Please start a new transfer.');
    return;
  }

  const verified = s.pendingVerificationData;
  if (!verified.recipientName) {
    ctx.reply(await transferDetailsReply({
      amountUsd: verified.amountUsd,
      currencyCode: verified.toCurrency,
      country: verified.country,
      missing: ['recipientName'],
    }));
    return;
  }
  
  // Transition to payment phase. No claim code exists yet.
  const paymentReference = createPaymentReference();
  const data = { ...verified, paymentReference };
  s.stage = 'awaiting_payment';
  s.pendingVerificationData = undefined;
  s.pendingPaymentData = data;
  await saveSession(ctx.chat!.id, s);

  const paymentLink = paymentUrl(paymentReference, data.amountUsd, {
    apiBase: PAY_API_BASE_URL,
    botUsername: ctx.botInfo.username,
  });
  const now = Date.now();
  await setClaim(paymentReference, {
    id: paymentReference,
    code: paymentReference,
    senderChatId: ctx.chat!.id,
    senderName: data.senderName || s.senderName,
    amountUsd: data.amountUsd,
    sourceChain: 'celo',
    sourceToken: 'STABLE',
    sourceTxHash: '',
    currency: data.toCurrency,
    country: data.country,
    expectedLocalAmount: data.expectedOut,
    rate: data.rate,
    status: 'pending',
    paymentLink,
    createdAt: now,
    expiresAt: now + 5 * 60 * 1000,
  });

  ctx.reply(
    `✅ Confirmed — now send the payment.\n\n` +
    `Open the page below and send **$${data.amountUsd}**. Once we see it, I'll give you the claim code to share with ${data.recipientName}.`,
    Markup.inlineKeyboard([
      [Markup.button.url('💳 Open Payment Page', paymentLink)],
      [Markup.button.callback('Check payment status', 'check_payment')],
      [Markup.button.callback('Cancel', 'restart')]
    ])
  );
});

bot.action('change_details', async (ctx) => {
  await ctx.answerCbQuery();
  const s = await getSession(ctx.chat!.id);
  s.stage = 'idle';
  s.amountUsd = undefined;
  s.currencyCode = undefined;
  s.country = undefined;
  s.pendingIntentData = undefined;
  s.pendingVerificationData = undefined;
  s.pendingPaymentData = undefined;
  await saveSession(ctx.chat!.id, s);
  ctx.reply(await transferDetailsReply({ reason: 'sender_changing_transfer_details' }));
});

bot.action('delivery_link', async (ctx) => {
  await ctx.answerCbQuery();
  const s = await getSession(ctx.chat!.id);
  if (!s.pendingClaimCode) return;
  
  const claim = await getClaim(s.pendingClaimCode);
  const claimLink = claim?.paymentLink || `https://t.me/${ctx.botInfo.username}?start=claim_${s.pendingClaimCode}`;
  
  await ctx.reply(
    `Claim link:\n\n` +
    `${claimLink}\n\n` +
    `Share this with the receiver. They can choose bank, airtime, card, or wallet when they claim.`,
    Markup.inlineKeyboard([
      [Markup.button.callback('Copy link', 'delivery_link')],
      [Markup.button.callback('Send by email', 'delivery_email')],
      [Markup.button.callback('Done', 'restart')]
    ])
  );
  // Keep stage and pendingClaimCode alive so user can also send email
  s.stage = 'awaiting_delivery_choice';
  await saveSession(ctx.chat!.id, s);
});

bot.action('delivery_email', async (ctx) => {
  await ctx.answerCbQuery();
  const s = await getSession(ctx.chat!.id);
  if (!s.pendingClaimCode) return;

  s.stage = 'awaiting_email_input';
  await saveSession(ctx.chat!.id, s);
  ctx.reply("Enter the receiver's email address:");
});

bot.action(/^alt_currency_(.+)/, async (ctx) => {
  await ctx.answerCbQuery();
  const s = await getSession(ctx.chat!.id);
  const newCode = ctx.match[1];
  
  // Re-use the amount from the previous intent if available, otherwise prompt
  const amount = s.pendingVerificationData?.amountUsd || s.amountUsd;
  const recipientName = s.pendingVerificationData?.recipientName;
  if (!amount) {
    s.stage = 'idle';
    await saveSession(ctx.chat!.id, s);
    ctx.reply(await transferDetailsReply({ missing: ['amountUsd'] }));
    return;
  }
  if (!recipientName) {
    s.stage = 'idle';
    await saveSession(ctx.chat!.id, s);
    ctx.reply(await transferDetailsReply({ amountUsd: amount, missing: ['recipientName'] }));
    return;
  }

  await processQuote(ctx, amount, newCode, recipientName);
});

async function generateClaimFromFundedPayment(ctx: any, paymentClaim: Claim | undefined) {
  if (!paymentClaim || !paymentClaim.code.startsWith('PAY-') || paymentClaim.status !== 'funded') {
    ctx.reply('This payment is not ready for claim-code generation.');
    return;
  }

  const existingGeneratedCode = paymentClaim.payoutDetails?.generatedClaimCode;
  if (existingGeneratedCode) {
    ctx.reply(
      `This payment already has a claim code:\n\n` +
        `\`${existingGeneratedCode}\`\n\n` +
        `Share it with the receiver so they can choose bank or wallet payout.`
    );
    return;
  }

  const claimCode = await generateClaimCode();
  const claimLink = `https://t.me/${ctx.botInfo.username}?start=claim_${claimCode}`;
  await setClaim(claimCode, {
    id: claimCode,
    code: claimCode,
    senderChatId: paymentClaim.senderChatId,
    senderName: paymentClaim.senderName,
    amountUsd: paymentClaim.amountUsd,
    sourceChain: paymentClaim.sourceChain,
    sourceToken: paymentClaim.sourceToken,
    sourceTxHash: paymentClaim.sourceTxHash,
    currency: paymentClaim.currency,
    country: paymentClaim.country,
    expectedLocalAmount: paymentClaim.expectedLocalAmount,
    rate: paymentClaim.rate,
    status: 'funded',
    paymentLink: claimLink,
    createdAt: Date.now(),
    expiresAt: Date.now() + 30 * 24 * 60 * 60 * 1000,
    payoutDetails: {
      ...(paymentClaim.payoutDetails || {}),
      generatedFromPaymentCode: paymentClaim.code,
    },
  });

  await updateClaimStatus(paymentClaim.code, 'claimed', {
    payoutDetails: {
      ...(paymentClaim.payoutDetails || {}),
      generatedClaimCode: claimCode,
      generatedAt: new Date().toISOString(),
    },
  });

  ctx.reply(
    `Claim code generated.\n\n` +
      `Code: \`${claimCode}\`\n\n` +
      `Share it with the receiver. They choose where it lands — bank, airtime, card, or wallet.`,
    Markup.inlineKeyboard([
      [Markup.button.callback('Copy link', 'delivery_link')],
      [Markup.button.callback('Send by email', 'delivery_email')],
      [Markup.button.callback('Done', 'restart')]
    ])
  );

  const s = await getSession(ctx.chat!.id);
  s.stage = 'awaiting_delivery_choice';
  s.pendingClaimCode = claimCode;
  s.pendingPaymentData = undefined;
  await saveSession(ctx.chat!.id, s);
}

// ---- Check payment ---------------------------------------------------------

bot.action('check_payment', async (ctx) => {
  await ctx.answerCbQuery();
  const s = await getSession(ctx.chat!.id);

  if (s.stage !== 'awaiting_payment' || !s.pendingPaymentData) {
    ctx.reply('Session expired. Please start a new transfer.');
    return;
  }

  await ctx.reply('Checking whether your payment has arrived...');
  await ctx.sendChatAction('typing');
  const data = s.pendingPaymentData;
  const paymentReference = data.paymentReference;
  if (!paymentReference) {
    s.stage = 'idle';
    s.pendingPaymentData = undefined;
    await saveSession(ctx.chat!.id, s);
    ctx.reply('Session is missing the payment reference. Please start a new transfer.');
    return;
  }
  let pendingPaymentClaim = paymentReference ? await getClaim(paymentReference) : undefined;
  if (pendingPaymentClaim && pendingPaymentClaim.status === 'pending' && pendingPaymentClaim.expiresAt < Date.now()) {
    await updateClaimStatus(paymentReference, 'expired');
    s.stage = 'idle';
    s.pendingPaymentData = undefined;
    await saveSession(ctx.chat!.id, s);
    ctx.reply('❌ This payment link has expired. Please start a new transfer.');
    return;
  }

  let detectedChain: ChainId | undefined;
  let detectedToken: string | undefined;
  let detectedTokenSummary: string | undefined;
  let detectedTxHash: string | undefined;
  let lastScanMatch: { outcome: string; unmatchedDeposits: Array<{ from: string; token: string; amount: bigint; decimals: number }> } | undefined;

  if (pendingPaymentClaim?.status === 'funded' && pendingPaymentClaim.sourceTxHash) {
    detectedChain = pendingPaymentClaim.sourceChain;
    detectedToken = pendingPaymentClaim.sourceToken;
    detectedTokenSummary = pendingPaymentClaim.sourceToken;
    detectedTxHash = pendingPaymentClaim.sourceTxHash;
  } else {
    const scan = await scanForAmount(data.amountUsd, s.selectedChain, pendingPaymentClaim?.payoutDetails?.payer);
    lastScanMatch = scan.match;
    const match = scan.match;
    if ((match.outcome === 'funded' || match.outcome === 'overpayment') && match.payer && match.txHashes.length) {
      detectedChain = match.chain || scan.chains[0] || s.selectedChain;
      detectedToken = match.token || 'USDT';
      detectedTokenSummary = match.tokenSummary || detectedToken;
      detectedTxHash = match.txHashes.join(',');
      const funded = await markClaimFundedFromPending(
        paymentReference,
        detectedChain,
        detectedToken,
        detectedTxHash,
        {
          payer: match.payer,
          tokenSummary: detectedTokenSummary,
          refundTransfers: JSON.stringify(match.matchedTransfers.map((t) => ({
            token: t.token, amount: t.amount.toString(), decimals: t.decimals, txHash: t.txHash,
          }))),
        },
      );
      if (funded) {
        // Mark the matched deposits so the reconciliation cron doesn't
        // refund a payment that just funded a claim.
        for (const t of match.matchedTransfers) {
          await matchDeposit(t.txHash, t.logIndex ?? null, paymentReference);
        }
      }
      if (!funded) {
        const existingTxClaim = await getClaimBySourceTxHash(detectedTxHash);
        if (existingTxClaim && existingTxClaim.code !== paymentReference) {
          ctx.reply(
            '⚠️ This payment transaction has already been linked to another transfer.\n\n' +
              'Please use your original payment reference or contact support so we can reconcile safely.'
          );
          return;
        }
      } else {
        pendingPaymentClaim = await getClaim(paymentReference);
      }
    }
  }

  if (!detectedChain || !detectedTxHash) {
    // Check if we saw a partial payment — a deposit from a wallet that
    // didn't reach the expected amount. Tell the sender what's missing.
    let underpayNote = '';
    if (lastScanMatch?.unmatchedDeposits?.length) {
      const formatUnits = (await import('viem')).formatUnits;
      const seen = lastScanMatch.unmatchedDeposits
        .map((d) => `${Number(formatUnits(d.amount, d.decimals)).toFixed(2)} ${d.token}`)
        .join(' + ');
      const received = lastScanMatch.unmatchedDeposits.reduce(
        (sum, d) => sum + Number(formatUnits(d.amount, d.decimals)), 0,
      );
      const remaining = Math.max(0, data.amountUsd - received);
      if (received > 0 && remaining > 0.01) {
        underpayNote = `\n\nWe can see a partial payment of ${seen} — that's ${received.toFixed(2)}. You still need to send ${remaining.toFixed(2)} to the same address.`;
      }
    }
    ctx.reply(
      `⏳ **Payment not found yet.**\n\n` +
        `No matching payment detected yet. If you just sent it, wait ~10 seconds and try again.${underpayNote}`,
      Markup.inlineKeyboard([
        [Markup.button.callback('🔄 Check Again', 'check_payment')],
        [Markup.button.callback('↩️ Cancel', 'restart')],
      ])
    );
    return;
  }

  const fundedPaymentClaim = await getClaim(paymentReference);
  if (!fundedPaymentClaim) {
    ctx.reply('Payment was detected, but I could not reload the payment reference. Please contact support with your payment reference.');
    return;
  }
  await ctx.reply(`✅ **$${data.amountUsd} ${detectedTokenSummary || detectedToken || 'USDT'} received!** on ${chainLabel(detectedChain)}.`);
  await generateClaimFromFundedPayment(ctx, fundedPaymentClaim);
});

// ---- Delivery method handlers -----------------------------------------------

bot.action('deliver_email', async (ctx) => {
  await ctx.answerCbQuery();
  const s = await getSession(ctx.chat!.id);
  if (!s.pendingClaimCode) return;
  s.stage = 'awaiting_email_input';
  await saveSession(ctx.chat!.id, s);
  ctx.reply("📧 Please enter the recipient's email address:");
});

bot.action('deliver_telegram', async (ctx) => {
  await ctx.answerCbQuery();
  const s = await getSession(ctx.chat!.id);
  if (!s.pendingClaimCode) return;

  const claim = await getClaim(s.pendingClaimCode);
  const deepLink = `https://t.me/${ctx.botInfo.username}?start=claim_${s.pendingClaimCode}`;

  ctx.reply(
    `✈️ Share this link with your recipient:\n\n${deepLink}\n\n` +
      `Or tell them to open this bot and type: /claim ${s.pendingClaimCode}`,
    { disable_notification: true }
  );

  if (claim) await updateClaimStatus(s.pendingClaimCode, 'delivering');
  s.stage = 'idle';
  s.pendingClaimCode = undefined;
  await saveSession(ctx.chat!.id, s);
});

bot.action('deliver_copy', async (ctx) => {
  await ctx.answerCbQuery();
  const s = await getSession(ctx.chat!.id);
  if (!s.pendingClaimCode) return;

  ctx.reply(
    `📋 **Your Claim Code:**\n\n\`${s.pendingClaimCode}\`\n\n` +
      'Long-press the code to copy it, then send it to your recipient!'
  );

  const claim = await getClaim(s.pendingClaimCode);
  if (claim) await updateClaimStatus(s.pendingClaimCode, 'delivering');
  s.stage = 'idle';
  s.pendingClaimCode = undefined;
  await saveSession(ctx.chat!.id, s);
});

// ---- Restart ----------------------------------------------------------------

bot.action('restart', async (ctx) => {
  await ctx.answerCbQuery('No problem');
  await deleteSession(ctx.chat!.id);
  ctx.reply(await transferDetailsReply({ reason: 'sender_started_over' }));
});

bot.action('cancel_claim', async (ctx) => {
  await ctx.answerCbQuery();
  const s = await getSession(ctx.chat!.id);
  s.stage = 'idle';
  s.pendingClaimCode = undefined;
  s.verifiedClaimPin = undefined;
  await saveSession(ctx.chat!.id, s);
  ctx.reply('No problem. Ask the sender for the PIN, then come back anytime.');
});

bot.action(/^recover_payment_(PAY-.+)$/, async (ctx) => {
  await ctx.answerCbQuery();
  const paymentClaim = await getClaim(ctx.match[1]);
  await generateClaimFromFundedPayment(ctx, paymentClaim);
});

bot.action(/^refund_payment_(PAY-.+)$/, async (ctx) => {
  await ctx.answerCbQuery();
  const paymentReference = ctx.match[1];
  const paymentClaim = await getClaim(paymentReference);
  if (!paymentClaim || !paymentClaim.code.startsWith('PAY-')) {
    ctx.reply('I could not find that payment reference.');
    return;
  }
  if (paymentClaim.status === 'claimed') {
    ctx.reply('This payment already generated a claim code, so it cannot be refunded automatically.');
    return;
  }
  if (paymentClaim.status !== 'funded' && paymentClaim.status !== 'refund_pending') {
    ctx.reply('This payment is not ready for refund.');
    return;
  }

  const payer = paymentClaim.payoutDetails?.payer;
  if (!payer || !/^0x[a-fA-F0-9]{40}$/.test(payer)) {
    await updateClaimStatus(paymentReference, 'refund_pending', {
      payoutDetails: {
        ...(paymentClaim.payoutDetails || {}),
        refundReason: 'missing_original_payer',
        refundRequestedAt: new Date().toISOString(),
      },
    });
    ctx.reply('Refund queued for manual reconciliation because I could not identify the original sender wallet.');
    return;
  }

  const refundTransfers = parseWalletTransferPlan(paymentClaim.payoutDetails);
  if (!refundTransfers.length) {
    await updateClaimStatus(paymentReference, 'refund_pending', {
      payoutDetails: {
        ...(paymentClaim.payoutDetails || {}),
        refundReason: 'missing_refund_transfer_breakdown',
        refundRequestedAt: new Date().toISOString(),
        refundTo: payer,
      },
    });
    ctx.reply('Refund queued for manual reconciliation because this payment does not include the original token breakdown.');
    return;
  }

  const completedSourceTxHashes = parseCompletedRefundSourceTxHashes(paymentClaim.payoutDetails);
  const pendingTransfers = pendingRefundTransfers(refundTransfers, completedSourceTxHashes);
  const refundTxHashes = (paymentClaim.payoutDetails?.refundTxHashes || '')
    .split(',')
    .map((hash) => hash.trim())
    .filter(Boolean);

  if (!pendingTransfers.length) {
    await updateClaimStatus(paymentReference, 'refunded', {
      payoutDetails: {
        ...(paymentClaim.payoutDetails || {}),
        refundTo: payer,
        refundTxHashes: refundTxHashes.join(','),
        refundedAt: paymentClaim.payoutDetails?.refundedAt || new Date().toISOString(),
      },
    });
    ctx.reply(`Refund was already completed for ${payer.slice(0, 6)}...${payer.slice(-4)}.`);
    return;
  }

  await updateClaimStatus(paymentReference, 'refunding', {
    payoutDetails: {
      ...(paymentClaim.payoutDetails || {}),
      refundRequestedAt: new Date().toISOString(),
      refundTo: payer,
    },
  });

  try {
    const refunds = await executeWalletRefundPlan(paymentClaim, payer as `0x${string}`, pendingTransfers, async (refund, transfer) => {
      if (transfer.txHash) completedSourceTxHashes.add(transfer.txHash);
      refundTxHashes.push(refund.txHash);
      await updateClaimStatus(paymentReference, 'refunding', {
        payoutDetails: {
          ...(paymentClaim.payoutDetails || {}),
          refundTo: payer,
          refundTxHashes: refundTxHashes.join(','),
          refundCompletedSourceTxHashes: Array.from(completedSourceTxHashes).join(','),
          refundUpdatedAt: new Date().toISOString(),
        },
      });
    });
    await updateClaimStatus(paymentReference, 'refunded', {
      payoutDetails: {
        ...(paymentClaim.payoutDetails || {}),
        refundTo: payer,
        refundTxHashes: refundTxHashes.join(','),
        refundCompletedSourceTxHashes: Array.from(completedSourceTxHashes).join(','),
        refundedAt: new Date().toISOString(),
      },
    });
    ctx.reply(
      `Refund sent back to ${payer.slice(0, 6)}...${payer.slice(-4)}.\n\n` +
        refunds.map((refund) => `${refund.token}: ${txExplorerUrl(refund.chain, refund.txHash)}`).join('\n')
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown refund error';
    await updateClaimStatus(paymentReference, 'refund_pending', {
      payoutDetails: {
        ...(paymentClaim.payoutDetails || {}),
        refundTo: payer,
        refundTxHashes: refundTxHashes.join(','),
        refundCompletedSourceTxHashes: Array.from(completedSourceTxHashes).join(','),
        refundError: message,
        refundFailedAt: new Date().toISOString(),
      },
    });
    ctx.reply(
      `Refund is queued but could not be sent automatically yet.\n\n` +
        `${message}\n\n` +
        `If the settlement wallet has no gas, fund it on ${chainLabel(paymentClaim.sourceChain)} and retry the refund.`
    );
  }
});

// ---------------------------------------------------------------------------
// Background Payment Watcher
// ---------------------------------------------------------------------------

setInterval(async () => {
  try {
    // Phase 1: live pending claims — detect payment or expire the link.
    const pendingClaims = await getPendingClaims();
    for (const claim of pendingClaims) {
      if (!claim.code.startsWith('PAY-')) {
        continue;
      }
      if (claim.status === 'pending' && claim.expiresAt < Date.now()) {
        await updateClaimStatus(claim.code, 'expired');
        try {
          await bot.telegram.sendMessage(claim.senderChatId, `Your payment link for ${claim.amountUsd} has expired. If you've already paid, we'll detect it shortly — no need to do anything.`);
        } catch (e) { /* ignore if user blocked bot */ }
        continue;
      }
      if (claim.status !== 'pending') {
        continue;
      }

      // No expectedPayer — a pending claim hasn't been paid yet, so we
      // don't know who will send. Overpayments are rejected by the
      // matcher when expectedPayer is unset (avoids consuming unrelated
      // larger transfers as overpayments for smaller claims).
      const scan = await scanForAmount(claim.amountUsd);
      const match = scan.match;
      if (match.outcome !== 'funded') {
        continue;
      }
      if (!match.payer || !match.txHashes.length) {
        continue;
      }
      const resultChain = match.chain || scan.chains[0] || claim.sourceChain;
      const resultTxHash = match.txHashes.join(',');
      const resultToken = match.token || 'USDT';
      const resultTokenSummary = match.tokenSummary || resultToken;

      const freshClaim = await getClaim(claim.code);
      if (freshClaim?.status !== 'pending') {
        continue;
      }
      if (freshClaim?.sourceTxHash === resultTxHash) {
        continue;
      }

      const funded = await markClaimFundedFromPending(
        claim.code,
        resultChain,
        resultToken,
        resultTxHash,
        {
          payer: match.payer,
          tokenSummary: resultTokenSummary,
          refundTransfers: JSON.stringify(match.matchedTransfers.map((t) => ({
            token: t.token, amount: t.amount.toString(), decimals: t.decimals, txHash: t.txHash,
          }))),
        },
      );
      if (!funded) {
        continue;
      }
      // Mark matched deposits so the reconciliation cron won't refund them.
      for (const t of match.matchedTransfers) {
        await matchDeposit(t.txHash, t.logIndex ?? null, claim.code);
      }

      try {
        await bot.telegram.sendMessage(
          claim.senderChatId,
          `✅ Payment detected for ${claim.code}.\\n\\n` +
          `Amount: ${claim.amountUsd} ${resultTokenSummary} on ${chainLabel(resultChain)}.\\n\\n` +
          `Generate the receiver claim code, or request a refund to the wallet that sent the payment.`,
          Markup.inlineKeyboard([
            [Markup.button.callback('Generate claim code', `recover_payment_${claim.code}`)],
            [Markup.button.callback('Refund sender wallet', `refund_payment_${claim.code}`)],
          ])
        );
      } catch (e) { /* ignore if user blocked bot */ }
    }

    // Phase 2: expired claims with no linked tx — a late payment may
    // still arrive. Scan and revive to 'funded' so funds are never
    // orphaned in escrow. Limited to claims expired in the last 24h.
    const expiredClaims = await getExpiredUnmatchedClaims();
    for (const claim of expiredClaims) {
      // Expired claims have no recorded payer (no tx linked), so we
      // can't pass expectedPayer. Overpayments are rejected — only
      // exact/near matches revive an expired claim.
      const scan = await scanForAmount(claim.amountUsd);
      const match = scan.match;
      if (match.outcome !== 'funded') {
        continue;
      }
      if (!match.payer || !match.txHashes.length) {
        continue;
      }
      const resultChain = match.chain || scan.chains[0] || claim.sourceChain;
      const resultTxHash = match.txHashes.join(',');
      const resultToken = match.token || 'USDT';
      const resultTokenSummary = match.tokenSummary || resultToken;

      const freshClaim = await getClaim(claim.code);
      if (!freshClaim || freshClaim.status !== 'expired') {
        continue;
      }
      if (freshClaim.sourceTxHash === resultTxHash) {
        continue;
      }

      const revived = await reviveExpiredToFunded(
        claim.code,
        resultChain,
        resultToken,
        resultTxHash,
        {
          payer: match.payer,
          tokenSummary: resultTokenSummary,
          refundTransfers: JSON.stringify(match.matchedTransfers.map((t) => ({
            token: t.token, amount: t.amount.toString(), decimals: t.decimals, txHash: t.txHash,
          }))),
        },
      );
      if (!revived) {
        continue;
      }
      // Mark matched deposits so the reconciliation cron won't refund them.
      for (const t of match.matchedTransfers) {
        await matchDeposit(t.txHash, t.logIndex ?? null, claim.code);
      }

      try {
        await bot.telegram.sendMessage(
          claim.senderChatId,
          `✅ Your payment for ${claim.code} arrived — we've picked it up.\\n\\n` +
          `Amount: ${claim.amountUsd} ${resultTokenSummary} on ${chainLabel(resultChain)}.\\n\\n` +
          `Generate the receiver claim code, or request a refund to the wallet that sent the payment.`,
          Markup.inlineKeyboard([
            [Markup.button.callback('Generate claim code', `recover_payment_${claim.code}`)],
            [Markup.button.callback('Refund sender wallet', `refund_payment_${claim.code}`)],
          ])
        );
      } catch (e) { /* ignore if user blocked bot */ }
    }
  } catch (error) {
    console.error('Background payment watcher error:', error);
  }
}, 10000); // Check every 10 seconds

// ---------------------------------------------------------------------------
// Reconciliation cron — resolve orphaned escrow deposits
//
// Runs every 60s. For every unmatched deposit in escrow:
//   1. Link to the sender if their wallet matches a PAY- claim → fund it, DM them.
//   2. Otherwise refund to the wallet that sent it (after a 90s grace period).
//   3. If neither is possible, flag for admin.
// ---------------------------------------------------------------------------
setInterval(async () => {
  try {
    await reconcileDeposits({
      notifySenderLinked: async (senderChatId, code, amountUsd, chain) => {
        try {
          await bot.telegram.sendMessage(
            senderChatId,
            `✅ We picked up your payment for ${code}.\\n\\n` +
            `${amountUsd} on ${chain}.\\n\\n` +
            `Generate the receiver claim code, or request a refund to the wallet that sent the payment.`,
            Markup.inlineKeyboard([
              [Markup.button.callback('Generate claim code', `recover_payment_${code}`)],
              [Markup.button.callback('Refund sender wallet', `refund_payment_${code}`)],
            ]),
          );
        } catch (e) { /* ignore if user blocked bot */ }
      },
      notifySenderRefunded: async (senderChatId, amountUsd, chain, txHash) => {
        try {
          await bot.telegram.sendMessage(
            senderChatId,
            `We couldn't match your ${amountUsd} payment to a transfer, so we've sent it back to your wallet on ${chain}.\\n\\n` +
            `Refund tx: ${txHash}`,
          );
        } catch (e) { /* ignore if user blocked bot */ }
      },
      refundToWallet: async (chain, token, amountRaw, recipient) => {
        // Convert raw base units to display amount — executeEscrowTransferTo
        // calls parseUnits() internally, so passing raw units would over-transfer.
        const chainConfig = ALL_CHAINS.find((c) => c.id === chain);
        if (!chainConfig) throw new Error(`Unknown chain ${chain} for refund`);
        const tokenConfig = chainConfig.tokens.find((t) => t.symbol === token);
        if (!tokenConfig) throw new Error(`Unknown token ${token} on ${chain} for refund`);
        const displayAmount = formatUnits(BigInt(amountRaw), tokenConfig.decimals);
        const result = await executeEscrowTransferTo(
          chain, token, recipient as `0x${string}`, displayAmount,
        );
        return result.txHash;
      },
    });
  } catch (error) {
    console.error('Reconciliation cron error:', error);
  }
}, 60000); // Check every 60 seconds

// ---------------------------------------------------------------------------
// HTTP server (Fly.io webhook + API)
// ---------------------------------------------------------------------------

const PORT = Number(process.env.PORT || 3000);
const DOMAIN = process.env.FLY_APP_NAME ? `${process.env.FLY_APP_NAME}.fly.dev` : 'localhost';
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET || `bot${TELEGRAM_BOT_TOKEN}`;
const HOOK_PATH = `/${WEBHOOK_SECRET}`;
const WEBHOOK_URL = `https://${DOMAIN}${HOOK_PATH}`;
const webhookHandler = bot.webhookCallback(HOOK_PATH);
const apiCorsHeaders = {
  'access-control-allow-origin': API_CORS_ORIGIN,
  'access-control-allow-methods': 'GET,POST,OPTIONS',
  'access-control-allow-headers': 'content-type,authorization',
};

const server = createServer(async (req, res) => {
  const path = req.url?.split('?')[0] || '/';
  const url = new URL(req.url || '', `http://${req.headers.host}`);

  if (req.method === 'OPTIONS' && path.startsWith('/api/')) {
    res.writeHead(204, apiCorsHeaders);
    res.end();
    return;
  }

  // Health check
  if (req.method === 'GET' && (path === '/' || path === '/healthz')) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, service: 'settley-send' }));
    return;
  }

  // API endpoint for frontend payment page polling
  if (req.method === 'GET' && path === '/api/status') {
    const code = url.searchParams.get('code');
    if (!code) {
      res.writeHead(400, { 'content-type': 'application/json', ...apiCorsHeaders });
      res.end(JSON.stringify({ error: 'Missing code parameter' }));
      return;
    }
    let claim = await getClaim(code);
    if (!claim) {
      res.writeHead(404, { 'content-type': 'application/json', ...apiCorsHeaders });
      res.end(JSON.stringify({ error: 'Claim not found' }));
      return;
    }
    if (claim.status === 'pending' && claim.expiresAt < Date.now()) {
      await updateClaimStatus(code, 'expired');
      claim = (await getClaim(code)) ?? claim;
    }
    res.writeHead(200, { 'content-type': 'application/json', ...apiCorsHeaders });
    res.end(JSON.stringify({
      status: claim.status,
      sourceChain: claim.sourceChain,
      sourceToken: claim.sourceToken,
      sourceTxHash: claim.sourceTxHash
    }));
    return;
  }

  // Public FX rates for the landing-page estimator.
  // Returns the 11 corridor currencies with USD rates from the same source
  // the bot uses (live FX API → static fallback). One source of truth.
  if (req.method === 'GET' && path === '/api/rates') {
    const fetchedAt = Date.now();
    const rates = await Promise.all(
      Object.values(CURRENCIES).map(async (c) => {
        try {
          const { rate } = await estimateUsdToCurrency(c.code);
          return { code: c.code, country: c.country, rate };
        } catch {
          return { code: c.code, country: c.country, rate: staticFallbackRates[c.code] ?? 0 };
        }
      })
    );
    res.writeHead(200, { 'content-type': 'application/json', ...apiCorsHeaders });
    res.end(JSON.stringify({ fetchedAt, base: 'USD', rates }));
    return;
  }

  if (req.method === 'GET' && path === '/api/admin/users') {
    if (!ADMIN_AUTH_CONFIGURED) {
      res.writeHead(503, { 'content-type': 'application/json', ...apiCorsHeaders });
      res.end(JSON.stringify({ error: 'Admin route is disabled until ADMIN_USERNAME and ADMIN_PASSWORD are configured' }));
      return;
    }
    if (!isAuthorizedAdminRequest(req.headers.authorization)) {
      res.writeHead(401, {
        'content-type': 'application/json',
        'www-authenticate': 'Basic realm="Settley Send Admin", charset="UTF-8"',
        ...apiCorsHeaders,
      });
      res.end(JSON.stringify({ error: 'Unauthorized admin request' }));
      return;
    }
    const role = (url.searchParams.get('role') || '').toLowerCase();
    const status = (url.searchParams.get('status') || '').toLowerCase();
    const search = (url.searchParams.get('search') || '').trim().toLowerCase();
    const limit = Number(url.searchParams.get('limit') || 0);

    let claims = await getAllClaims();
    if (status && isValidClaimStatus(status)) {
      claims = claims.filter((claim) => claim.status === status);
    }

    const escrowBalances = await fetchAdminEscrowBalances();
    const dashboard = buildAdminDashboard(claims, Date.now(), escrowBalances);
    let users = dashboard.users;

    if (role === 'sender') {
      users = users.filter((user) => user.role === 'sender' || user.role === 'both');
    } else if (role === 'receiver') {
      users = users.filter((user) => user.role === 'receiver' || user.role === 'both');
    }

    if (search) {
      users = users.filter((user) =>
        user.label.toLowerCase().includes(search)
        || user.id.toLowerCase().includes(search)
        || user.countries.some((country) => country.toLowerCase().includes(search))
      );
    }

    if (Number.isFinite(limit) && limit > 0) {
      users = users.slice(0, limit);
    }

    res.writeHead(200, { 'content-type': 'application/json', ...apiCorsHeaders });
    res.end(JSON.stringify({
      ...dashboard,
      escrowWallets: ALL_CHAINS.map((chain) => ({
        id: chain.id,
        name: chain.name,
        address: chain.escrowWallet || '',
      })),
      filteredUsers: users.length,
      users,
      filters: {
        role: role || null,
        status: status || null,
        search: search || null,
        limit: Number.isFinite(limit) && limit > 0 ? limit : null,
      },
    }));
    return;
  }

  // Admin: raw claim list for the Claims tab — unlike /api/admin/users
  // (which aggregates into senders/receivers), this returns each claim
  // row so the dashboard can show a Refund action per claim.
  if (req.method === 'GET' && path === '/api/admin/claims') {
    if (!ADMIN_AUTH_CONFIGURED || !isAuthorizedAdminRequest(req.headers.authorization)) {
      res.writeHead(401, { 'content-type': 'application/json', ...apiCorsHeaders });
      res.end(JSON.stringify({ error: 'Unauthorized' }));
      return;
    }
    const status = (url.searchParams.get('status') || '').toLowerCase();
    const limit = Number(url.searchParams.get('limit') || 200);

    let claims = await getAllClaims();
    if (status && isValidClaimStatus(status)) {
      claims = claims.filter((claim) => claim.status === status);
    }
    claims = claims
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, Number.isFinite(limit) && limit > 0 ? limit : 200);

    const rows = claims.map((claim) => ({
      code: claim.code,
      status: claim.status,
      amountUsd: claim.amountUsd,
      chain: claim.sourceChain,
      token: claim.sourceToken,
      payerWallet: claim.payoutDetails?.payer || '',
      createdAt: claim.createdAt,
      refundable: parseWalletTransferPlan(claim.payoutDetails).length > 0
        && !['refunded', 'refund_pending', 'refunding'].includes(claim.status),
    }));

    res.writeHead(200, { 'content-type': 'application/json', ...apiCorsHeaders });
    res.end(JSON.stringify({ claims: rows, total: rows.length }));
    return;
  }

  // Admin: recover stuck claims — 'paying' without a deposit tx, plus
  // 'refunding' claims stuck for over an hour (refund failed mid-way).
  if (req.method === 'POST' && path === '/api/admin/recover-stuck') {
    if (!ADMIN_AUTH_CONFIGURED || !isAuthorizedAdminRequest(req.headers.authorization)) {
      res.writeHead(401, { 'content-type': 'application/json', ...apiCorsHeaders });
      res.end(JSON.stringify({ error: 'Unauthorized' }));
      return;
    }
    const allClaims = await getAllClaims();
    const oneHourAgo = Date.now() - 60 * 60 * 1000;
    const stale = allClaims.filter((c) => {
      // Payout locked but no deposit tx ever landed.
      if (c.status === 'paying' && !c.payoutDetails?.depositTxHash) return true;
      // Refund stuck for over an hour — reset so it can be retried.
      if (c.status === 'refunding' && c.createdAt < oneHourAgo) return true;
      return false;
    });
    const reset: string[] = [];
    for (const c of stale) {
      await updateClaimStatus(c.code, 'funded', {
        payoutMethod: undefined,
        payoutDetails: {
          ...(c.payoutDetails || {}),
          priorStaleRef: c.payoutDetails?.providerReference || '',
          staleResetAt: new Date().toISOString(),
        },
      });
      reset.push(c.code);
    }
    res.writeHead(200, { 'content-type': 'application/json', ...apiCorsHeaders });
    res.end(JSON.stringify({ recovered: reset.length, codes: reset }));
    return;
  }

  // Admin: refund a specific claim's funds back to a wallet.
  // Resolves the refund_pending + missing_original_payer dead-end that
  // currently has no resolution path. Reuses proven executeEscrowTransferTo.
  if (req.method === 'POST' && path === '/api/admin/refund') {
    if (!ADMIN_AUTH_CONFIGURED || !isAuthorizedAdminRequest(req.headers.authorization)) {
      res.writeHead(401, { 'content-type': 'application/json', ...apiCorsHeaders });
      res.end(JSON.stringify({ error: 'Unauthorized' }));
      return;
    }
    const rawBody = await new Promise<Buffer>((resolve, reject) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => resolve(Buffer.concat(chunks)));
      req.on('error', reject);
    });
    let body: { code?: string; recipientAddress?: string };
    try {
      body = JSON.parse(rawBody.toString());
    } catch {
      res.writeHead(400, { 'content-type': 'application/json', ...apiCorsHeaders });
      res.end(JSON.stringify({ error: 'Invalid JSON body' }));
      return;
    }
    const { code, recipientAddress } = body;
    if (!code) {
      res.writeHead(400, { 'content-type': 'application/json', ...apiCorsHeaders });
      res.end(JSON.stringify({ error: 'code is required' }));
      return;
    }
    const claim = await getClaim(code);
    if (!claim) {
      res.writeHead(404, { 'content-type': 'application/json', ...apiCorsHeaders });
      res.end(JSON.stringify({ error: 'Claim not found' }));
      return;
    }

    try {
      const { recipient, txHashes } = await refundClaimToPayer(claim, {
        recipientOverride: recipientAddress,
        source: 'admin',
      });
      res.writeHead(200, { 'content-type': 'application/json', ...apiCorsHeaders });
      res.end(JSON.stringify({ code, refunded: true, recipient, txHashes }));
    } catch (e: any) {
      console.error(`Admin refund failed for ${code}:`, e.shortMessage || e.message);
      const status = e instanceof RefundValidationError ? 400 : 502;
      res.writeHead(status, { 'content-type': 'application/json', ...apiCorsHeaders });
      res.end(JSON.stringify({ error: 'Refund execution failed', detail: e.shortMessage || e.message }));
    }
    return;
  }

  // Admin: list orphaned deposits (unmatched escrow funds) for the dashboard
  if (req.method === 'GET' && path === '/api/admin/deposits') {
    if (!ADMIN_AUTH_CONFIGURED || !isAuthorizedAdminRequest(req.headers.authorization)) {
      res.writeHead(401, { 'content-type': 'application/json', ...apiCorsHeaders });
      res.end(JSON.stringify({ error: 'Unauthorized' }));
      return;
    }
    const deposits = await getUnmatchedDeposits(100);
    res.writeHead(200, { 'content-type': 'application/json', ...apiCorsHeaders });
    res.end(JSON.stringify({ deposits }));
    return;
  }

  // Admin: refund a specific orphaned deposit by tx hash back to its sender.
  // Unlike /api/admin/refund (which works by claim code), this operates on
  // deposits that have no linked claim — cold sends to the escrow.
  if (req.method === 'POST' && path === '/api/admin/refund-deposit') {
    if (!ADMIN_AUTH_CONFIGURED || !isAuthorizedAdminRequest(req.headers.authorization)) {
      res.writeHead(401, { 'content-type': 'application/json', ...apiCorsHeaders });
      res.end(JSON.stringify({ error: 'Unauthorized' }));
      return;
    }
    const rawBody = await new Promise<Buffer>((resolve, reject) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => resolve(Buffer.concat(chunks)));
      req.on('error', reject);
    });
    let body: { txHash?: string; logIndex?: number | null };
    try {
      body = JSON.parse(rawBody.toString());
    } catch {
      res.writeHead(400, { 'content-type': 'application/json', ...apiCorsHeaders });
      res.end(JSON.stringify({ error: 'Invalid JSON body' }));
      return;
    }
    if (!body.txHash) {
      res.writeHead(400, { 'content-type': 'application/json', ...apiCorsHeaders });
      res.end(JSON.stringify({ error: 'txHash is required' }));
      return;
    }

    const depositRow = await findUnmatchedDeposit(body.txHash);
    if (!depositRow) {
      res.writeHead(404, { 'content-type': 'application/json', ...apiCorsHeaders });
      res.end(JSON.stringify({ error: 'Unmatched deposit not found for this tx hash' }));
      return;
    }

    try {
      const result = await refundDepositToSender(depositRow, { source: 'admin' });
      res.writeHead(200, { 'content-type': 'application/json', ...apiCorsHeaders });
      res.end(JSON.stringify({ refunded: true, txHash: body.txHash, ...result }));
    } catch (e: any) {
      console.error(`Admin deposit refund failed for ${body.txHash}:`, e.shortMessage || e.message);
      res.writeHead(502, { 'content-type': 'application/json', ...apiCorsHeaders });
      res.end(JSON.stringify({ error: 'Refund execution failed', detail: e.shortMessage || e.message }));
    }
    return;
  }


  // Admin: issue a brand-new claim code for an orphaned deposit (money
  // already sitting in escrow with no claim attached). Uses the deposit's
  // full recorded amount/chain/token. The new claim records the deposit's
  // from_address as payer and a refund transfer plan, so it's refundable
  // later through the same /api/admin/refund path if it goes unclaimed.
  if (req.method === 'POST' && path === '/api/admin/deposits/issue-claim') {
    if (!ADMIN_AUTH_CONFIGURED || !isAuthorizedAdminRequest(req.headers.authorization)) {
      res.writeHead(401, { 'content-type': 'application/json', ...apiCorsHeaders });
      res.end(JSON.stringify({ error: 'Unauthorized' }));
      return;
    }
    const rawBody = await new Promise<Buffer>((resolve, reject) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => resolve(Buffer.concat(chunks)));
      req.on('error', reject);
    });
    let body: { txHash?: string };
    try {
      body = JSON.parse(rawBody.toString());
    } catch {
      res.writeHead(400, { 'content-type': 'application/json', ...apiCorsHeaders });
      res.end(JSON.stringify({ error: 'Invalid JSON body' }));
      return;
    }
    if (!body.txHash) {
      res.writeHead(400, { 'content-type': 'application/json', ...apiCorsHeaders });
      res.end(JSON.stringify({ error: 'txHash is required' }));
      return;
    }

    const depositRow = await findUnmatchedDeposit(body.txHash);
    if (!depositRow) {
      res.writeHead(404, { 'content-type': 'application/json', ...apiCorsHeaders });
      res.end(JSON.stringify({ error: 'Unmatched deposit not found for this tx hash' }));
      return;
    }

    const botUsername = await getBotUsername();
    const result = await issueClaimFromDeposit(depositRow, {
      senderChatId: 0,
      claimLink: (code) => `https://t.me/${botUsername}?start=claim_${code}`,
      source: 'admin',
    });

    res.writeHead(200, { 'content-type': 'application/json', ...apiCorsHeaders });
    res.end(JSON.stringify({ issued: true, ...result }));
    return;
  }

  // Switch payment webhook
  if (req.method === 'POST' && path === '/api/webhook/switch') {
    const rawBody = await new Promise<Buffer>((resolve, reject) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => resolve(Buffer.concat(chunks)));
      req.on('error', reject);
    });

    if (SWITCH_WEBHOOK_SECRET) {
      const sig = req.headers['x-switch-signature'];
      if (!sig) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'Missing signature' }));
        return;
      }
      const expected = createHmac('sha256', SWITCH_WEBHOOK_SECRET).update(rawBody).digest('hex');
      let sigBuf: Buffer, expBuf: Buffer;
      try {
        sigBuf = Buffer.from(String(sig), 'hex');
        expBuf = Buffer.from(expected, 'hex');
      } catch {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'Invalid signature format' }));
        return;
      }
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
        const data: Record<string, unknown> = (payload.data && typeof payload.data === 'object') ? payload.data : payload;
        const reference = (data.reference || data.id || payload.reference) as string | undefined;
        const rawStatus = String(data.status || payload.status || '').toUpperCase();

        if (!reference) {
          console.warn('Switch webhook: missing reference in payload', JSON.stringify(payload).slice(0, 300));
          return;
        }

        console.log(`Switch webhook: ref=${reference} status=${rawStatus}`);

        const claim = await getClaimByProviderReference(reference);
        if (!claim) {
          console.warn(`Switch webhook: no claim found for providerReference=${reference}`);
          return;
        }

        const isCompleted = ['COMPLETED', 'SUCCESS', 'SETTLED', 'PAID'].includes(rawStatus);
        const isFailed = ['FAILED', 'CANCELLED', 'REJECTED', 'EXPIRED'].includes(rawStatus);

        if (isCompleted && claim.status !== 'settled') {
          await updateClaimStatus(claim.code, 'settled', {
            payoutDetails: { ...(claim.payoutDetails || {}), settledAt: new Date().toISOString(), switchStatus: rawStatus },
          });
          console.log(`Switch webhook: settled claim ${claim.code}`);
          const localAmount = claim.expectedLocalAmount ? `${fmt(claim.expectedLocalAmount)} ${claim.currency}` : `$${claim.amountUsd}`;
          try {
            await bot.telegram.sendMessage(
              claim.senderChatId,
              `✅ Done! Your $${claim.amountUsd} transfer has been delivered. The recipient should have their money now.`,
            );
          } catch { /* sender may have blocked the bot */ }
          const receiverChatId = claim.payoutDetails?.receiverChatId ? Number(claim.payoutDetails.receiverChatId) : undefined;
          if (receiverChatId) {
            try {
              await bot.telegram.sendMessage(
                receiverChatId,
                `✅ **Your money is here!**\n\n${localAmount} has been sent to your bank account.\n\nIt may take a few minutes to appear — check your balance shortly.`,
              );
            } catch { /* receiver may have blocked the bot */ }
          }
        } else if (isFailed && (claim.status === 'paying' || claim.status === 'delivering')) {
          await updateClaimStatus(claim.code, 'funded', {
            payoutDetails: {
              ...(claim.payoutDetails || {}),
              switchStatus: rawStatus,
              switchFailedAt: new Date().toISOString(),
              priorStaleRef: claim.payoutDetails?.providerReference || reference,
            },
          });
          console.log(`Switch webhook: payout failed for claim ${claim.code}, reset to funded`);
          try {
            await bot.telegram.sendMessage(
              claim.senderChatId,
              `⚠️ The bank transfer for your $${claim.amountUsd} payment didn't go through. Your recipient can re-enter their bank details to try again.`,
            );
          } catch { /* ignore */ }
          const receiverChatId = claim.payoutDetails?.receiverChatId ? Number(claim.payoutDetails.receiverChatId) : undefined;
          if (receiverChatId) {
            try {
              await bot.telegram.sendMessage(
                receiverChatId,
                `⚠️ Your bank transfer didn't go through this time.\n\nOpen the bot to re-enter your bank details and try again — your money is still safe.`,
              );
            } catch { /* ignore */ }
          }
        }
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

async function configureWebhook() {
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

async function configureCommandMenu() {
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

configureWebhook();
configureCommandMenu();

function shutdown(signal: 'SIGINT' | 'SIGTERM') {
  console.log(`Received ${signal}, shutting down`);
  server.close(() => process.exit(0));
}

process.once('SIGINT', () => shutdown('SIGINT'));
process.once('SIGTERM', () => shutdown('SIGTERM'));
