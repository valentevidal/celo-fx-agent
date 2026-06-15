import { Telegraf, Markup } from 'telegraf';
import { randomBytes } from 'crypto';
import * as dotenv from 'dotenv';
import { CURRENCIES, supportedCurrencyList } from './mento';
import { ALL_CHAINS, chainLabel, type ChainId } from './chains';
import { scanAllChains } from './watcher';
import { initiateSwitchBankPayout, type ParsedBankDetails } from './switch';
import { executeWalletPayout } from './payout';
import { buildAdminDashboard, isValidClaimStatus } from './admin';
import { 
  getSession, deleteSession, setClaim, getClaim, generateClaimCode, 
  updateClaimStatus, getPendingClaims, getAllClaims, getClaimBySourceTxHash, markClaimFundedFromPending, lockClaimForPayout, type PayoutMethod, type ClaimStatus 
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

const bot = new Telegraf(TELEGRAM_BOT_TOKEN);

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

const LLM_BASE_URL = process.env.OPENAI_BASE_URL || 'https://api.z.ai/api/coding/paas/v4';
const LLM_API_KEY = process.env.OPENAI_API_KEY || '';
const LLM_MODEL = process.env.OPENAI_MODEL || 'glm-5.1';
const SLIPPAGE_BPS = Number(process.env.SLIPPAGE_BPS || '100');
const MAX_USD = Number(process.env.MAX_USD || '2000');
const DAPP_URL = process.env.DAPP_URL || 'http://localhost:8080';
const PAY_API_BASE_URL = process.env.PAY_API_BASE_URL || '';
const FX_API_URL = process.env.FX_API_URL || 'https://open.er-api.com/v6/latest/USD';
const FX_CACHE_MS = Number(process.env.FX_CACHE_MS || 30 * 60 * 1000);
const API_CORS_ORIGIN = process.env.API_CORS_ORIGIN || '*';
const SWITCH_PAYOUT_CURRENCY = process.env.SWITCH_CURRENCY || 'NGN';
const ADMIN_USERNAME = (process.env.ADMIN_USERNAME || '').trim();
const ADMIN_PASSWORD = (process.env.ADMIN_PASSWORD || '').trim();
const ADMIN_AUTH_CONFIGURED = Boolean(ADMIN_USERNAME && ADMIN_PASSWORD);
// Email config (Resend)
const EMAIL_API_URL = process.env.EMAIL_API_URL || 'https://api.resend.com/emails';
const EMAIL_API_KEY = process.env.RESEND_API_KEY || process.env.EMAIL_API_KEY || '';
const EMAIL_FROM = process.env.EMAIL_FROM || process.env.RESEND_FROM || 'claims@settley.co';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const fmt = (n: number) =>
  n.toLocaleString('en-US', { maximumFractionDigits: n < 1000 ? 2 : 0 });

function cleanName(text: string): string | undefined {
  const name = text.trim().replace(/\s+/g, ' ');
  if (name.length < 2 || name.length > 80 || /[,/\\]/.test(name)) return undefined;
  return name;
}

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

async function sendEmail(to: string, subject: string, text: string): Promise<boolean> {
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
      body: JSON.stringify({ from: EMAIL_FROM, to, subject, text }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return true;
  } catch (error) {
    console.error('Email send error:', error);
    return false;
  }
}

// ---------------------------------------------------------------------------
// Intent extraction (LLM)
// ---------------------------------------------------------------------------

interface Intent {
  amount: number | null;
  toCurrency: string | null;
  recipientName: string | null;
  needsHelp: boolean;
  language: string;
  greeting: string;
}
interface SendIntentDraft {
  amountUsd?: number;
  toCurrency?: string;
  recipientName?: string;
}

function normalizeRecipientName(value?: string | null): string | undefined {
  if (!value) return undefined;
  return cleanName(value);
}

function mergeIntentDraft(current: SendIntentDraft | undefined, intent: Intent): SendIntentDraft {
  const amountUsd = intent.amount ?? current?.amountUsd;
  const toCurrency = (intent.toCurrency || current?.toCurrency || '').toUpperCase() || undefined;
  const recipientName = normalizeRecipientName(intent.recipientName) || normalizeRecipientName(current?.recipientName);
  return { amountUsd, toCurrency, recipientName };
}

function composeMissingDetailsPrompt(draft: SendIntentDraft): string {
  const missing: string[] = [];
  if (!draft.amountUsd) missing.push('amount in USD');
  if (!draft.toCurrency) missing.push('country');
  if (!draft.recipientName) missing.push('recipient name');
  if (!missing.length) return '';
  if (missing.length === 1) return `I still need the ${missing[0]}.`;
  return `I still need ${missing.slice(0, -1).join(', ')} and ${missing[missing.length - 1]}.`;
}

async function generateBotReply(task: string, context: Record<string, unknown> = {}): Promise<string> {
  try {
    const response = await fetch(`${LLM_BASE_URL}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${LLM_API_KEY}`,
      },
      body: JSON.stringify({
        model: LLM_MODEL,
        messages: [
          {
            role: 'system',
            content: `You are the live SettleySend Telegram bot persona.
Write one short, natural message for the next step in a money transfer flow.
Do not include examples, templates, bullet lists, rigid formats, relationship questions, purpose questions, or source-of-funds questions.
Do not invent transfer details. If a value is unknown, ask only for that value.
Return plain text only.`,
          },
          {
            role: 'user',
            content: JSON.stringify({ task, context }),
          },
        ],
      }),
    });
    const data = await response.json();
    const message = String(data.choices?.[0]?.message?.content || '').trim();
    if (message) return message;
  } catch (error) {
    console.error('LLM reply error:', error);
  }
  return 'I need one more detail to continue.';
}

const senderNameReply = (context: Record<string, unknown> = {}) =>
  generateBotReply('Ask the sender what display name the receiver should see.', context);

const transferDetailsReply = (context: Record<string, unknown> = {}) =>
  generateBotReply('Ask the sender for the transfer details still needed.', context);

async function extractIntent(userMessage: string, context: SendIntentDraft = {}): Promise<Intent> {
  try {
    const contextJson = JSON.stringify({
      amountUsd: context.amountUsd ?? null,
      toCurrency: context.toCurrency ?? null,
      recipientName: context.recipientName ?? null,
    });
    const response = await fetch(`${LLM_BASE_URL}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${LLM_API_KEY}`,
      },
      body: JSON.stringify({
        model: LLM_MODEL,
        messages: [
          {
            role: 'system',
            content: `You are the live SettleySend bot persona: warm, calm, concise, and human.
Your users may not be tech-savvy, so avoid jargon and robotic phrasing.
Keep the conversation natural and short while collecting transfer details.

Current known transfer context (may be partial): ${contextJson}
If a value is missing in the latest user message but present in context, carry it forward in your extraction.

1. Detect the user's language (e.g., "en", "es", "fr", "sw", "zh", "pt", "ar").
2. Extract the amount in USD, target currency/country, and the recipient/person label if present.
3. CRITICAL: If the amount, country, OR recipient is missing, set needsHelp: true and provide a warm, 1-2 sentence greeting asking only for the missing info. Do not guess.
4. If all three are present, set needsHelp: false.
5. Do not ask the sender for relationship, purpose, source of funds, or a rigid comma-separated format. If extra checks are needed, they happen when the receiver claims.
6. Do not constrain the sender to a sample phrase. Interpret direct commands, sentence fragments, corrections, follow-up answers, names, nicknames, family labels, city names, country names, currency names, and ISO currency codes.

Return ONLY a valid JSON object with this exact schema:
{
  "amount": number | null,
  "toCurrency": string | null,
  "recipientName": string | null,
  "needsHelp": boolean,
  "language": string,
  "greeting": string
}`,
          },
          { role: 'user', content: userMessage },
        ],
        response_format: { type: 'json_object' },
      }),
    });
    const data = await response.json();
    const raw = data.choices?.[0]?.message?.content || '{}';
    const match = raw.match(/\{[\s\S]*\}/);
    return JSON.parse(match ? match[0] : raw);
  } catch (error) {
    console.error('LLM intent error:', error);
    return {
      amount: context.amountUsd ?? null,
      toCurrency: context.toCurrency ?? null,
      recipientName: context.recipientName ?? null,
      needsHelp: true,
      language: 'en',
      greeting: composeMissingDetailsPrompt(context) || 'I need the receiver, amount, and destination to continue.',
    };
  }
}

// ---------------------------------------------------------------------------
// Bot handlers
// ---------------------------------------------------------------------------

bot.start(async (ctx) => {
  deleteSession(ctx.chat.id);
  const payload = (ctx as any).startPayload;
  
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
    const s = getSession(ctx.chat.id);
    s.stage = 'idle';
    ctx.reply(await transferDetailsReply({ entrypoint: 'start_send' }));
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

bot.command('cancel', (ctx) => {
  deleteSession(ctx.chat.id);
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
  const s = getSession((ctx as any).chat.id);
  s.stage = 'idle';
  ctx.reply(await transferDetailsReply({ entrypoint: 'send_button' }));
});

bot.action('role_claim', async (ctx) => {
  await ctx.answerCbQuery();
  const s = getSession((ctx as any).chat.id);
  s.stage = 'idle';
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

  const claim = getClaim(code);
  if (!claim) {
    ctx.reply("❌ Invalid code. Please check with the sender and try again.");
    return;
  }
  
  // Expiration check
  if (claim.expiresAt < Date.now()) {
    updateClaimStatus(code, 'expired');
    ctx.reply("❌ This claim code has expired. Please ask the sender to generate a new one.");
    return;
  }

  if (claim.status === 'claimed' || claim.status === 'settled') {
    ctx.reply("❌ This code has already been claimed.");
    return;
  }

  if (claim.status === 'paying') {
    ctx.reply('⏳ This payout is already in progress. Please wait for confirmation.');
    return;
  }

  if (claim.status !== 'funded' && claim.status !== 'delivering') {
    ctx.reply('This claim is not ready for payout yet. Please ask the sender to confirm payment first.');
    return;
  }

  const s = getSession((ctx as any).chat.id);
  s.stage = 'awaiting_recipient_claim';
  s.pendingClaimCode = code;

  const estimatedLocal = claim.expectedLocalAmount ?? claim.amountUsd;
  const rateLine = claim.rate ? `Rate: 1 USD = ${claim.rate.toFixed(claim.rate < 10 ? 4 : 2)} ${claim.currency}\n` : '';
  const senderLine = claim.senderName ? `From: ${claim.senderName}\n` : '';

  ctx.reply(
    `🎉 **$${claim.amountUsd}** waiting for you in **${claim.country}** (${claim.currency}).\n\n` +
      senderLine +
      `You get: ~${fmt(estimatedLocal)} ${claim.currency}\n` +
      rateLine +
      `Status: Ready to claim\n\n` +
      `If any extra verification is needed, I will ask you here before payout.\n\n` +
      `How would you like to receive your funds?`,
    payoutMethodKeyboard()
  );
}

// ---- Claim command ---------------------------------------------------------

bot.command('claim', async (ctx) => {
  const args = (ctx.message as any).text.split(' ');
  const code = args[1]?.toUpperCase();
  await processClaim(ctx, code);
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
    const s = getSession(ctx.chat!.id);
    
    // Only require pendingClaimCode, allow switching methods even if already in awaiting_payout_details
    if (!s.pendingClaimCode) {
      ctx.reply('Please start a claim with /claim <CODE> first.');
      return;
    }
    
    s.payoutMethod = method;
    s.stage = 'awaiting_payout_details';
    ctx.reply(prompt);
  };
}

bot.action('payout_bank', payoutHandler('bank', 'Please enter your bank details:\n• Bank name\n• Account number\n• Account name\n\nExample: GTBank, 0123456789, Adaeze Okafor'));
bot.action('payout_airtime', payoutHandler('airtime', 'Please enter the phone number to top up.\nExample: +234 812 345 6789'));
bot.action('payout_card', payoutHandler('card', 'A virtual Visa card will be generated for you. Type "ok" to confirm.'));
bot.action('payout_wallet', payoutHandler('wallet', 'Please paste your wallet address (0x... for EVM, or Solana address).'));

// ---- Text handler (main flow) ----------------------------------------------

bot.on('text', async (ctx) => {
  const text = (ctx.message as any).text as string;
  if (!text || text.startsWith('/')) return;

  const normalizedText = text.trim().toLowerCase();
  if (/^(send|send money|send funds|new transfer|start over|restart)$/i.test(normalizedText)) {
    deleteSession(ctx.chat.id);
    const next = getSession(ctx.chat.id);
    next.stage = 'idle';
    ctx.reply(await transferDetailsReply({ entrypoint: 'text_command' }));
    return;
  }

  if (/^(claim|claim money|receive|receive money)$/i.test(normalizedText)) {
    deleteSession(ctx.chat.id);
    const next = getSession(ctx.chat.id);
    next.stage = 'idle';
    ctx.reply(
      "Paste your claim code and I'll help you choose where the money lands.\n\n" +
      "Example: STL-1A2B3C4D5E6F"
    );
    return;
  }

  const s = getSession(ctx.chat.id);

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
        await processQuote(ctx, draft.amountUsd, code, draft.recipientName);
        return;
      }
      if (currency) {
        s.stage = 'awaiting_recipient_name';
        s.amountUsd = draft.amountUsd;
        s.currencyCode = code;
        s.country = currency.country;
        s.pendingIntentData = { ...draft, toCurrency: code, recipientName: undefined };
        ctx.reply(await transferDetailsReply({
          senderName,
          amountUsd: draft.amountUsd,
          country: currency.country,
          missing: ['recipientName'],
        }));
        return;
      }
    }

    s.stage = 'idle';
    ctx.reply(await transferDetailsReply({ senderName }));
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

    await processQuote(ctx, amount, code, recipientName);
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

  // --- Email delivery input ---
  if (s.stage === 'awaiting_email_input' && s.pendingClaimCode) {
    const email = text.trim();
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    const claim = getClaim(s.pendingClaimCode);

    if (!emailRegex.test(email)) {
      ctx.reply("That doesn't look like a valid email address. Please try again or type /cancel.");
      return;
    }

    const claimCode = s.pendingClaimCode;
    const senderLine = claim?.senderName ? `${claim.senderName} sent you` : 'You have received';
    const emailPayload = {
      to: email,
      subject: `${claim?.senderName || 'Someone'} sent you money with Settley Send`,
      text: `Hello!\n\n${senderLine} $${claim?.amountUsd ?? ''} through Settley Send.\n\nClaim code: ${claimCode}\n\nOpen https://t.me/${ctx.botInfo.username} and send /claim ${claimCode} to choose bank, airtime, card, or wallet.`,
    };

    ctx.reply(`Sending claim code to ${email}...`);

    const success = await sendEmail(emailPayload.to, emailPayload.subject, emailPayload.text);
    
    if (success) {
      await ctx.reply(`✅ Email sent. The claim code \`${claimCode}\` was delivered to ${email}.`);
    } else {
      await ctx.reply(`⚠️ Email delivery failed. Please copy this code manually and send it to your recipient: \`${claimCode}\``);
    }

    if (claim) updateClaimStatus(claimCode, 'delivering');
    s.stage = 'idle';
    s.pendingClaimCode = undefined;
    return;
  }

  // --- Payout details input ---
  if (s.stage === 'awaiting_payout_details' && s.pendingClaimCode) {
    const claim = getClaim(s.pendingClaimCode);
    if (!claim) {
      ctx.reply('Session expired. Please start over with /claim <CODE>.');
      s.stage = 'idle';
      return;
    }

    // Expiration check
    if (claim.expiresAt < Date.now()) {
      updateClaimStatus(s.pendingClaimCode, 'expired');
      ctx.reply("❌ This claim has expired. Please ask the sender to generate a new one.");
      s.stage = 'idle';
      s.pendingClaimCode = undefined;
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
      const parts = input.split(',').map((p) => p.trim()).filter(Boolean);
      const accountNumber = (parts[1] || '').replace(/\D/g, '');
      if (parts.length >= 3 && accountNumber.length >= 8) {
        isValid = true;
        parsedDetails = {
          bank: parts[0],
          accountNumber,
          accountName: parts.slice(2).join(' '),
        } satisfies ParsedBankDetails;
      } else {
        ctx.reply("⚠️ Please provide your bank details in this format:\n`Bank Name, Account Number, Account Name`\n\nExample: `GTBank, 0123456789, Adaeze Okafor`");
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
          `Bank payout is currently available only for ${SWITCH_PAYOUT_CURRENCY} with a configured Switch integration.\n\n` +
            `Please choose another payout method.`,
          payoutMethodKeyboard()
        );
        return;
      }

      try {
        const payoutOrder = await initiateSwitchBankPayout(claim, parsedDetails as ParsedBankDetails);
        updateClaimStatus(s.pendingClaimCode, 'paying', {
          payoutMethod: method,
          payoutDetails: {
            ...parsedDetails,
            provider: payoutOrder.provider,
            providerStatus: payoutOrder.status,
            providerReference: payoutOrder.reference || '',
            depositAddress: payoutOrder.depositAddress || '',
            depositAmount: payoutOrder.depositAmount || '',
            depositAsset: payoutOrder.depositAsset || '',
          },
        });

        s.stage = 'idle';
        s.pendingClaimCode = undefined;
        s.payoutMethod = undefined;

        ctx.reply(
          `✅ **Payout order created.**\n\n` +
            `$${claim.amountUsd} → ~${fmt(claim.expectedLocalAmount ?? claim.amountUsd)} ${claim.currency}\n` +
            `${parsedDetails.bank} · ${parsedDetails.accountName} · ****${parsedDetails.accountNumber.slice(-4)}\n\n` +
            `Status: awaiting provider settlement`
        );
        return;
      } catch (error) {
        console.error('Switch payout initiation failed:', error);
        const providerMessage = error instanceof Error ? error.message : 'Unknown Switch payout error';
        ctx.reply(
          `I could not create the bank payout yet.\n\n` +
            `${providerMessage}\n\n` +
            `Please check the bank name/account details and try again, or type /cancel to stop.`
        );
        return;
      }
    }

    if (method === 'wallet') {
      const payoutLockDetails = {
        ...parsedDetails,
        lockedAt: new Date().toISOString(),
      };
      const locked = lockClaimForPayout(s.pendingClaimCode, method, payoutLockDetails);
      if (!locked) {
        const latest = getClaim(s.pendingClaimCode);
        if (latest?.status === 'paying') {
          ctx.reply('⏳ This payout is already in progress. Please wait for confirmation.');
          return;
        }
        ctx.reply('This claim is not available for wallet payout anymore. Please restart the claim flow.');
        s.stage = 'idle';
        s.pendingClaimCode = undefined;
        s.payoutMethod = undefined;
        return;
      }
      try {
        const payout = await executeWalletPayout(claim, parsedDetails.address);
        updateClaimStatus(s.pendingClaimCode, 'settled', {
          payoutMethod: method,
          payoutDetails: {
            ...parsedDetails,
            txHash: payout.txHash,
            chain: payout.chain,
            token: payout.token,
          },
        });

        s.stage = 'idle';
        s.pendingClaimCode = undefined;
        s.payoutMethod = undefined;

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
        ctx.reply(
          `I couldn't confirm the wallet payout.\n\n` +
            `For safety, this claim stays in payout review so we do not send duplicate transfers. Please contact support with your claim code.`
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
    ctx.reply(await senderNameReply({ capturedTransferDraft: preSenderDraft }));
    return;
  }

  await ctx.sendChatAction('typing');
  const intent = await extractIntent(text, s.pendingIntentData || {});
  s.language = intent.language;
  const draft = mergeIntentDraft(s.pendingIntentData, intent);
  s.pendingIntentData = draft;

  if (!draft.amountUsd) {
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
    ctx.reply(intent.greeting || composeMissingDetailsPrompt(draft));
    return;
  }

  // --- Estimate and payment confirmation flow ---
  s.pendingIntentData = undefined;
  s.stage = 'idle';
  s.amountUsd = undefined;
  s.currencyCode = undefined;
  s.country = undefined;
  if (intent.greeting && !intent.needsHelp) {
    await ctx.reply(intent.greeting);
  }
  await processQuote(ctx, draft.amountUsd, code, draft.recipientName);
});

// ---- Reusable Quote & Verification Logic ------------------------------------

async function processQuote(ctx: any, amount: number, code: string, recipientName: string) {
  const s = getSession(ctx.chat!.id);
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

  ctx.reply(
    `Here is the estimate:\n\n` +
      `Sender: ${s.senderName}\n` +
      `Receiver: ${recipientName}\n` +
      `You send: $${amount} USDT\n` +
      `They get: ~${fmt(expectedOut)} ${currency.code}\n` +
      `Rate: 1 USD ≈ ${rate.toFixed(rate < 10 ? 4 : 2)} ${currency.code}\n\n` +
      `Rate source: ${source}. Final payout can move slightly before payment settles.\n\n` +
      `No account number is needed from you. ${recipientName} chooses where the money lands after payment is confirmed.`,
    Markup.inlineKeyboard([
      [Markup.button.callback('Confirm estimate', 'confirm_payment')],
      [Markup.button.callback('Change details', 'change_details')],
    ])
  );
}

// ---- Verification & Recovery Handlers ---------------------------------------

bot.action('confirm_payment', async (ctx) => {
  await ctx.answerCbQuery();
  const s = getSession(ctx.chat!.id);
  const existingReference = s.stage === 'awaiting_payment' ? s.pendingPaymentData?.paymentReference : undefined;
  if (existingReference) {
    let existingPaymentClaim = getClaim(existingReference);
    if (existingPaymentClaim?.status === 'pending' && existingPaymentClaim.expiresAt < Date.now()) {
      updateClaimStatus(existingReference, 'expired');
      existingPaymentClaim = getClaim(existingReference);
      s.stage = 'idle';
      s.pendingPaymentData = undefined;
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

  const paymentLink = paymentUrl(paymentReference, data.amountUsd, {
    apiBase: PAY_API_BASE_URL,
    botUsername: ctx.botInfo.username,
  });
  const now = Date.now();
  setClaim(paymentReference, {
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
    `✅ **Estimate Confirmed**\n\n` +
    `Sender: ${data.senderName || s.senderName}\n` +
    `Receiver: ${data.recipientName}\n` +
    `Payment reference: \`${paymentReference}\`\n\n` +
    `Please send exactly **$${data.amountUsd}** to complete the transfer.\n\n` +
    `Use the button below to open the payment page.\n\n` +
    `Once your payment is confirmed, I will generate the claim code and show you how to share it with the receiver.`,
    Markup.inlineKeyboard([
      [Markup.button.url('💳 Open Payment Page', paymentLink)],
      [Markup.button.callback('Check payment status', 'check_payment')],
      [Markup.button.callback('Cancel', 'restart')]
    ])
  );
});

bot.action('change_details', async (ctx) => {
  await ctx.answerCbQuery();
  const s = getSession(ctx.chat!.id);
  s.stage = 'idle';
  s.amountUsd = undefined;
  s.currencyCode = undefined;
  s.country = undefined;
  s.pendingIntentData = undefined;
  s.pendingVerificationData = undefined;
  s.pendingPaymentData = undefined;
  ctx.reply(await transferDetailsReply({ reason: 'sender_changing_transfer_details' }));
});

bot.action('delivery_link', async (ctx) => {
  await ctx.answerCbQuery();
  const s = getSession(ctx.chat!.id);
  if (s.stage !== 'awaiting_delivery_choice' || !s.pendingClaimCode) return;
  
  const claim = getClaim(s.pendingClaimCode);
  const claimLink = claim?.paymentLink || `https://t.me/${ctx.botInfo.username}?start=claim_${s.pendingClaimCode}`;
  
  ctx.reply(
    `Here is the claim link to share:\n\n` +
    `${claimLink}\n\n` +
    `Send this to the receiver. They can choose bank, airtime, card, or wallet when they claim.`,
    Markup.inlineKeyboard([
      [Markup.button.callback('✅ Done, Start New Transfer', 'restart')]
    ])
  );
  s.stage = 'idle'; // Sender flow is complete
});

bot.action('delivery_email', async (ctx) => {
  await ctx.answerCbQuery();
  const s = getSession(ctx.chat!.id);
  if (s.stage !== 'awaiting_delivery_choice' || !s.pendingClaimCode) return;
  
  s.stage = 'awaiting_email_input';
  ctx.reply("Great! Please enter the receiver's email address:");
});

bot.action(/^alt_currency_(.+)/, async (ctx) => {
  await ctx.answerCbQuery();
  const s = getSession(ctx.chat!.id);
  const newCode = ctx.match[1];
  
  // Re-use the amount from the previous intent if available, otherwise prompt
  const amount = s.pendingVerificationData?.amountUsd || s.amountUsd;
  const recipientName = s.pendingVerificationData?.recipientName;
  if (!amount) {
    s.stage = 'idle';
    ctx.reply(await transferDetailsReply({ missing: ['amountUsd'] }));
    return;
  }
  if (!recipientName) {
    s.stage = 'idle';
    ctx.reply(await transferDetailsReply({ amountUsd: amount, missing: ['recipientName'] }));
    return;
  }

  await processQuote(ctx, amount, newCode, recipientName);
});

// ---- Check payment ---------------------------------------------------------

bot.action('check_payment', async (ctx) => {
  await ctx.answerCbQuery();
  const s = getSession(ctx.chat!.id);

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
    ctx.reply('Session is missing the payment reference. Please start a new transfer.');
    return;
  }
  let pendingPaymentClaim = paymentReference ? getClaim(paymentReference) : undefined;
  if (pendingPaymentClaim && pendingPaymentClaim.status === 'pending' && pendingPaymentClaim.expiresAt < Date.now()) {
    updateClaimStatus(paymentReference, 'expired');
    s.stage = 'idle';
    s.pendingPaymentData = undefined;
    ctx.reply('❌ This payment link has expired. Please start a new transfer.');
    return;
  }

  let detectedChain: ChainId | undefined;
  let detectedToken: string | undefined;
  let detectedTxHash: string | undefined;

  if (pendingPaymentClaim?.status === 'funded' && pendingPaymentClaim.sourceTxHash) {
    detectedChain = pendingPaymentClaim.sourceChain;
    detectedToken = pendingPaymentClaim.sourceToken;
    detectedTxHash = pendingPaymentClaim.sourceTxHash;
  } else {
    const result = await scanAllChains(data.amountUsd, s.selectedChain);
    if (result.found && result.chain && result.txHash) {
      detectedChain = result.chain;
      detectedToken = result.token || 'USDT';
      detectedTxHash = result.txHash;
      const funded = markClaimFundedFromPending(
        paymentReference,
        detectedChain,
        detectedToken,
        detectedTxHash,
      );
      if (!funded) {
        const existingTxClaim = getClaimBySourceTxHash(detectedTxHash);
        if (existingTxClaim && existingTxClaim.code !== paymentReference) {
          ctx.reply(
            '⚠️ This payment transaction has already been linked to another transfer.\n\n' +
              'Please use your original payment reference or contact support so we can reconcile safely.'
          );
          return;
        }
      } else {
        pendingPaymentClaim = getClaim(paymentReference);
      }
    }
  }

  if (!detectedChain || !detectedTxHash) {
    ctx.reply(
      '⏳ **Payment not found yet.**\n\n' +
        'No matching onchain payment detected yet. If you just sent it, wait ~10 seconds and try again.',
      Markup.inlineKeyboard([
        [Markup.button.callback('🔄 Check Again', 'check_payment')],
        [Markup.button.callback('↩️ Cancel', 'restart')],
      ])
    );
    return;
  }

  const claimCode = generateClaimCode();
  const claimLink = `https://t.me/${ctx.botInfo.username}?start=claim_${claimCode}`;
  const expectedLocalAmount = data.expectedOut;
  setClaim(claimCode, {
    id: claimCode,
    code: claimCode,
    senderChatId: ctx.chat!.id,
    senderName: data.senderName || s.senderName,
    amountUsd: data.amountUsd,
    sourceChain: detectedChain,
    sourceToken: detectedToken || 'USDT',
    sourceTxHash: detectedTxHash,
    currency: data.toCurrency,
    country: data.country,
    expectedLocalAmount,
    rate: data.rate,
    status: 'funded',
    paymentLink: claimLink,
    createdAt: Date.now(),
    expiresAt: Date.now() + 30 * 24 * 60 * 60 * 1000,
  });

  ctx.reply(
    `✅ **$${data.amountUsd} ${detectedToken || 'USDT'} received!** on ${chainLabel(detectedChain)}\\n\\n` +
      `Your claim code is: **${claimCode}**\n\n` +
      'How would you like to deliver it to the recipient?',
    Markup.inlineKeyboard([
      [Markup.button.callback('Copy claim link', 'delivery_link')],
      [Markup.button.callback('Send by email', 'delivery_email')],
      [Markup.button.callback('Done', 'restart')]
    ])
  );

  s.stage = 'awaiting_delivery_choice';
  s.pendingClaimCode = claimCode;
  s.pendingPaymentData = undefined;
});

// ---- Delivery method handlers -----------------------------------------------

bot.action('deliver_email', async (ctx) => {
  await ctx.answerCbQuery();
  const s = getSession(ctx.chat!.id);
  if (!s.pendingClaimCode) return;
  ctx.reply("📧 Please enter the recipient's email address:");
  s.stage = 'awaiting_email_input';
});

bot.action('deliver_telegram', async (ctx) => {
  await ctx.answerCbQuery();
  const s = getSession(ctx.chat!.id);
  if (!s.pendingClaimCode) return;

  const claim = getClaim(s.pendingClaimCode);
  const deepLink = `https://t.me/${ctx.botInfo.username}?start=claim_${s.pendingClaimCode}`;

  ctx.reply(
    `✈️ Share this link with your recipient:\n\n${deepLink}\n\n` +
      `Or tell them to open this bot and type: /claim ${s.pendingClaimCode}`,
    { disable_notification: true }
  );

  if (claim) updateClaimStatus(s.pendingClaimCode, 'delivering');
  s.stage = 'idle';
  s.pendingClaimCode = undefined;
});

bot.action('deliver_copy', async (ctx) => {
  await ctx.answerCbQuery();
  const s = getSession(ctx.chat!.id);
  if (!s.pendingClaimCode) return;

  ctx.reply(
    `📋 **Your Claim Code:**\n\n\`${s.pendingClaimCode}\`\n\n` +
      'Long-press the code to copy it, then send it to your recipient!'
  );

  const claim = getClaim(s.pendingClaimCode);
  if (claim) updateClaimStatus(s.pendingClaimCode, 'delivering');
  s.stage = 'idle';
  s.pendingClaimCode = undefined;
});

// ---- Restart ----------------------------------------------------------------

bot.action('restart', async (ctx) => {
  await ctx.answerCbQuery('No problem');
  deleteSession(ctx.chat!.id);
  ctx.reply(await transferDetailsReply({ reason: 'sender_started_over' }));
});

// ---------------------------------------------------------------------------
// Background Payment Watcher
// ---------------------------------------------------------------------------

setInterval(async () => {
  try {
    const pendingClaims = getPendingClaims();
    for (const claim of pendingClaims) {
      if (!claim.code.startsWith('PAY-')) {
        continue;
      }
      if (claim.status === 'pending' && claim.expiresAt < Date.now()) {
        updateClaimStatus(claim.code, 'expired');
        try {
          await bot.telegram.sendMessage(claim.senderChatId, `Your payment link for $${claim.amountUsd} has expired. Start a new transfer when you're ready.`);
        } catch (e) { /* ignore if user blocked bot */ }
        continue;
      }
      if (claim.status !== 'pending') {
        continue;
      }

      const result = await scanAllChains(claim.amountUsd);
      if (!result.found || !result.txHash || !result.chain) {
        continue;
      }

      const freshClaim = getClaim(claim.code);
      if (freshClaim?.status !== 'pending') {
        continue;
      }
      if (freshClaim?.sourceTxHash === result.txHash) {
        continue;
      }

      const funded = markClaimFundedFromPending(
        claim.code,
        result.chain,
        result.token || 'USDT',
        result.txHash,
      );
      if (!funded) {
        continue;
      }

      try {
        await bot.telegram.sendMessage(
          claim.senderChatId,
          `✅ Payment detected for ${claim.code}.\\n\\n` +
          `Amount: $${claim.amountUsd} ${result.token || 'USDT'} on ${chainLabel(result.chain)}.\\n\\n` +
          `Tap below to finalize and generate the receiver claim code.`,
          Markup.inlineKeyboard([
            [Markup.button.callback('Generate claim code', 'check_payment')],
            [Markup.button.callback('Cancel transfer', 'restart')],
          ])
        );
      } catch (e) { /* ignore if user blocked bot */ }
    }
  } catch (error) {
    console.error('Background payment watcher error:', error);
  }
}, 10000); // Check every 10 seconds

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
  'access-control-allow-methods': 'GET,OPTIONS',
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
    let claim = getClaim(code);
    if (!claim) {
      res.writeHead(404, { 'content-type': 'application/json', ...apiCorsHeaders });
      res.end(JSON.stringify({ error: 'Claim not found' }));
      return;
    }
    if (claim.status === 'pending' && claim.expiresAt < Date.now()) {
      updateClaimStatus(code, 'expired');
      claim = getClaim(code)!;
    }
    res.writeHead(200, { 'content-type': 'application/json', ...apiCorsHeaders });
    res.end(JSON.stringify({ 
      status: claim.status, 
      sourceChain: claim.sourceChain,
      sourceTxHash: claim.sourceTxHash 
    }));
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

    let claims = getAllClaims();
    if (status && isValidClaimStatus(status)) {
      claims = claims.filter((claim) => claim.status === status);
    }

    const dashboard = buildAdminDashboard(claims);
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

configureWebhook();

function shutdown(signal: 'SIGINT' | 'SIGTERM') {
  console.log(`Received ${signal}, shutting down`);
  server.close(() => process.exit(0));
}

process.once('SIGINT', () => shutdown('SIGINT'));
process.once('SIGTERM', () => shutdown('SIGTERM'));
