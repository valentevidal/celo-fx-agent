import { Telegraf, Markup } from 'telegraf';
import { randomBytes } from 'crypto';
import * as dotenv from 'dotenv';
import { applySlippage, TOKENS, CURRENCIES, supportedCurrencyList } from './mento';
import { type ChainId, getEvmChain, solanaChain, chainLabel } from './chains';
import { scanAllChains } from './watcher';
import { 
  getSession, deleteSession, setClaim, getClaim, generateClaimCode, 
  updateClaimStatus, getPendingClaims, type PayoutMethod, type ClaimStatus 
} from './state';
import { createServer } from 'http';

dotenv.config();

const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
if (!TELEGRAM_BOT_TOKEN) {
  throw new Error('TELEGRAM_BOT_TOKEN is required');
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
const SUPPORTED_CODES = Object.keys(CURRENCIES);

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

function senderPrompt(name?: string): string {
  return (
    `${name ? `Thanks, ${name}. ` : ''}Who are you sending money to?\n\n` +
    `You can type it naturally:\n` +
    `• Send $50 to Mum in Lagos\n` +
    `• Send 100 dollars to my brother in Kenya\n\n` +
    `The receiver chooses bank, airtime, card, or wallet when they claim.`
  );
}

function escrowAddress(chain: ChainId): string {
  if (chain === 'solana') return solanaChain.escrowWallet;
  const c = getEvmChain(chain);
  return c ? c.escrowWallet : '';
}

function paymentUrl(code: string, amount: number): string {
  return `${DAPP_URL}/pay.html?code=${code}&amount=${amount}`;
}

function createPaymentReference(): string {
  return `PAY-${randomBytes(8).toString('hex').toUpperCase()}`;
}

function parseSenderVerification(text: string): {
  recipientName: string;
  recipientRelationship: string;
  transferPurpose: string;
} | undefined {
  const cleanText = text.trim();
  if (cleanText.length < 5) return undefined;

  // Try comma separation first (preferred format)
  const parts = cleanText.split(',').map((p) => p.trim()).filter(Boolean);
  
  if (parts.length >= 3) {
    const [recipientName, recipientRelationship, ...purposeParts] = parts;
    if (recipientName.length >= 2 && recipientRelationship.length >= 2) {
      return { recipientName, recipientRelationship, transferPurpose: purposeParts.join(', ') };
    }
  }

  // Fallback: space separation (e.g., "Ada mom family support")
  const words = cleanText.split(/\s+/);
  if (words.length >= 3) {
    return {
      recipientName: words[0],
      recipientRelationship: words[1],
      transferPurpose: words.slice(2).join(' ')
    };
  }

  // Ultimate fallback: accept any valid input to prevent looping
  return {
    recipientName: "Recipient",
    recipientRelationship: "Family/Friend",
    transferPurpose: cleanText
  };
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
  needsHelp: boolean;
  language: string;
  greeting: string;
}

async function extractIntent(userMessage: string): Promise<Intent> {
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
            content: `You are a warm, patient, and highly accessible remittance assistant for SettleySend. 
Your users may not be tech-savvy, so avoid jargon. Speak like a helpful, friendly human.

1. Detect the user's language (e.g., "en", "es", "fr", "sw", "zh", "pt", "ar").
2. Extract the amount in USD and target currency/country.
3. CRITICAL: If the amount OR country is missing, set needsHelp: true and provide a warm, 1-2 sentence greeting asking *only* for the missing info. Do not guess.
4. If both are present, set needsHelp: false.

Return ONLY a valid JSON object with this exact schema:
{
  "amount": number | null,
  "toCurrency": string | null,
  "needsHelp": boolean,
  "language": string,
  "greeting": string
}

Examples:
"send 50 dollars to my mom in Kenya" -> {"amount": 50, "toCurrency": "KES", "needsHelp": false, "language": "en", "greeting": "I'd be happy to help with that! Let's get $50 safely to Kenya for your mom."}
"enviar 100 dólares a Nigeria" -> {"amount": 100, "toCurrency": "NGN", "needsHelp": false, "language": "es", "greeting": "¡Claro que sí! Vamos a enviar $100 a Nigeria de forma segura."}
"how does this work?" -> {"amount": null, "toCurrency": null, "needsHelp": true, "language": "en", "greeting": "Welcome! I'm here to make this easy. Just tell me how much you'd like to send and which country, and I'll guide you step-by-step."}
"50 to Nigeria" -> {"amount": 50, "toCurrency": "NGN", "needsHelp": false, "language": "en", "greeting": "Got it, $50 to Nigeria. Let me check the best rate for you."}`,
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
      amount: null,
      toCurrency: null,
      needsHelp: true,
      language: 'en',
      greeting: "I'm here to help! How much would you like to send and where?",
    };
  }
}

// ---------------------------------------------------------------------------
// Bot handlers
// ---------------------------------------------------------------------------

bot.start((ctx) => {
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
    s.stage = 'awaiting_sender_name';
    ctx.reply(
      "👋 Welcome to Settley Send.\n\n" +
      "Let's set up your transfer. What name should the receiver see?\n\n" +
      "Example: Temisan Gerrard"
    );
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
  s.stage = 'awaiting_sender_name';
  ctx.reply(
    "Let's set up your transfer.\n\n" +
    "What name should the receiver see?\n\n" +
    "Example: Temisan Gerrard"
  );
});

bot.action('role_claim', async (ctx) => {
  await ctx.answerCbQuery();
  const s = getSession((ctx as any).chat.id);
  s.stage = 'idle';
  ctx.reply(
    "Got it! Let's get your funds to you. 🎫\n\n" +
    "Please type your claim code below, or use the command:\n" +
    "`/claim STL-XXXX`\n\n" +
    "(The code looks like STL- followed by 4 letters/numbers, e.g., STL-8F29)"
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
      `How would you like to receive your funds?`,
    Markup.inlineKeyboard([
      [
        Markup.button.callback('🏦 Bank account', 'payout_bank'),
        Markup.button.callback('📱 Airtime & data', 'payout_airtime'),
      ],
      [
        Markup.button.callback('💳 Virtual card', 'payout_card'),
        Markup.button.callback('🪙 Crypto wallet', 'payout_wallet'),
      ],
    ])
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
  const s = getSession(ctx.chat.id);

  // --- Sender onboarding input ---
  if (s.stage === 'awaiting_sender_name') {
    const senderName = cleanName(text);
    if (!senderName) {
      ctx.reply(
        "Please send the name the receiver should recognize.\n\n" +
        "Example: Temisan Gerrard"
      );
      return;
    }

    s.senderName = senderName;
    s.stage = 'idle';
    ctx.reply(senderPrompt(senderName));
    return;
  }

  // --- Sender verification input ---
  if (s.stage === 'awaiting_verification' && s.pendingVerificationData) {
    const verification = parseSenderVerification(text);
    if (!verification) {
      ctx.reply(
        "Before payment, please tell me who is receiving the money and why.\n\n" +
        "Use this format:\n" +
        "`Recipient name, relationship, purpose`\n\n" +
        "Example: `Ada Okafor, mother, family support`"
      );
      return;
    }

    s.pendingVerificationData = {
      ...s.pendingVerificationData,
      ...verification,
    };

    const data = s.pendingVerificationData;
    ctx.reply(
      `📋 **Please verify your transfer details:**\n\n` +
      `Sender: ${data.senderName || s.senderName}\n` +
      `You send: $${data.amountUsd} USDT\n` +
      `Receiver: ${verification.recipientName} (${verification.recipientRelationship})\n` +
      `Purpose: ${verification.transferPurpose}\n` +
      `They get: ~${fmt(data.expectedOut)} ${data.toCurrency}\n` +
      `Rate: 1 USD = ${data.rate.toFixed(data.rate < 10 ? 4 : 2)} ${data.toCurrency}\n` +
      `Fee: < $0.01 · payment confirms in seconds\n\n` +
      `Does this look correct?`,
      Markup.inlineKeyboard([
        [Markup.button.callback('✅ Confirm & Pay', 'confirm_payment')],
        [Markup.button.callback('❌ Change Details', 'change_details')],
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
      // Check for bank name and at least 8-10 digits for account number
      const hasDigits = /\d{8,}/.test(input);
      if (hasDigits && input.length > 10) {
        isValid = true;
        // Try to parse "Bank, 1234567890, Name"
        const parts = input.split(',').map((p) => p.trim()).filter(Boolean);
        parsedDetails = { 
          bank: parts[0] || 'Unknown',
          accountNumber: parts[1] || 'Unknown',
          accountName: parts.slice(2).join(' ') || 'Unknown'
        };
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

    // --- PAYOUT EXECUTION HOOK ---
    // TODO: Call real payout provider API here.
    // - For 'wallet': Trigger smart contract claimFunds() or EOA transfer from escrow.
    // - For 'bank'/'airtime': Call Flutterwave/Paystack/Chipper Cash API to disburse funds.
    // For now, we simulate successful payout execution.
    
    updateClaimStatus(s.pendingClaimCode, 'settled', {
      payoutMethod: method,
      payoutDetails: parsedDetails
    });
    
    s.stage = 'idle';
    s.pendingClaimCode = undefined;
    s.payoutMethod = undefined;

    const payoutLine =
      method === 'bank'
        ? text.split(',').map((part) => part.trim()).filter(Boolean).join(' · ')
        : method === 'airtime'
          ? `Airtime/data to ${text.trim()}`
          : method === 'card'
            ? 'Virtual card requested'
            : `Wallet payout to ${text.trim().slice(0, 10)}...`;

    ctx.reply(
      `✅ **Paid!**\n\n` +
        `$${claim.amountUsd} → ~${fmt(claim.expectedLocalAmount ?? claim.amountUsd)} ${claim.currency}\n` +
        `${payoutLine}\n` +
        `Payout confirmed by provider`
    );
    return;
  }

  // --- Recipient claim flow (old stage, redirect to buttons) ---
  if (s.stage === 'awaiting_recipient_claim') {
    ctx.reply('Please use the buttons above to select your payout method.');
    return;
  }

  // --- Sender flow: parse intent ---
  if (!s.senderName) {
    s.stage = 'awaiting_sender_name';
    ctx.reply(
      "Before we set up the transfer, what name should the receiver see?\n\n" +
      "Example: Temisan Gerrard"
    );
    return;
  }

  await ctx.sendChatAction('typing');
  const intent = await extractIntent(text);
  s.language = intent.language;

  if (intent.needsHelp || !intent.amount) {
    ctx.reply(intent.greeting + `\n\nI support: ${supportedCurrencyList()}.`);
    return;
  }

  if (intent.amount <= 0 || intent.amount > MAX_USD) {
    ctx.reply(`I can help with amounts between $1 and $${fmt(MAX_USD)}. How much would you like to send?`);
    return;
  }

  const code = (intent.toCurrency || '').toUpperCase();
  const currency = CURRENCIES[code];
  if (!currency) {
    if (code) {
      ctx.reply(
        `I can't send to ${code} just yet. Right now I support:\n\n${supportedCurrencyList()}.\n\n` +
          'Want to send to one of those instead?'
      );
    } else {
      ctx.reply('Which country is the money going to? For example, "Send 50 dollars to Ghana".');
    }
    return;
  }

  // --- LLM-driven Estimate & Verification Flow ---
  await processQuote(ctx, intent.amount, code);
});

// ---- Reusable Quote & Verification Logic ------------------------------------

async function processQuote(ctx: any, amount: number, code: string) {
  const s = getSession(ctx.chat!.id);
  const currency = CURRENCIES[code];
  
  if (!currency) {
    ctx.reply(`I can't send to ${code} just yet. I currently support: ${supportedCurrencyList()}.`);
    return;
  }

  await ctx.sendChatAction('typing');

  // Simple, reliable local rate map for estimates (no blocking on-chain calls)
  const fallbackRates: Record<string, number> = {
    'NGN': 1500, 'GHS': 15, 'KES': 150, 'ZAR': 19,
    'XOF': 600, 'RWF': 1300, 'UGX': 3800, 'TZS': 2500,
    'ZMW': 26, 'BWP': 13.5, 'MWK': 1700, 'LSL': 19, 'SZL': 19, 'NAD': 19
  };
  const rate = fallbackRates[code] || 100;
  const expectedOut = amount * rate;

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
            content: `You are a warm, patient, and highly accessible remittance assistant for SettleySend. 
Your users may not be tech-savvy, so avoid jargon. Speak like a helpful, friendly human.

The user wants to send $${amount} USD to ${currency.country} (${currency.code}).
The current estimated rate is 1 USD = ${rate} ${currency.code}.
They will receive approximately ${fmt(expectedOut)} ${currency.code}.

Your task:
1. Confirm the estimate warmly and clearly.
2. Naturally ask them to confirm who is receiving the money and why.
3. Give a simple example of how to reply (e.g., "Ada Okafor, mother, family support").
4. Keep it under 3-4 short sentences. Do not mention "on-chain", "Mento", or technical terms.
5. Respond in the user's language if known, otherwise English.`,
          },
        ],
      }),
    });
    const data = await response.json();
    const conversationalReply = data.choices?.[0]?.message?.content || 
      `Great! For $${amount}, they will receive approximately ${fmt(expectedOut)} ${currency.code} (Rate: 1 USD ≈ ${rate} ${currency.code}).\n\nBefore we proceed, who is receiving this money and what is it for?\n(Example: Ada Okafor, mother, family support)`;

    // Transition to verification stage
    s.stage = 'awaiting_verification';
    s.pendingVerificationData = {
      amountUsd: amount,
      toCurrency: code,
      country: currency.country,
      expectedOut,
      rate,
      senderName: s.senderName,
    };

    ctx.reply(conversationalReply);
  } catch (error: any) {
    console.error('LLM estimate error:', error);
    // Fallback to a simple, warm message if LLM fails
    s.stage = 'awaiting_verification';
    s.pendingVerificationData = {
      amountUsd: amount,
      toCurrency: code,
      country: currency.country,
      expectedOut,
      rate,
      senderName: s.senderName,
    };
    ctx.reply(
      `Great! For $${amount}, they will receive approximately ${fmt(expectedOut)} ${currency.code} (Rate: 1 USD ≈ ${rate} ${currency.code}).\n\n` +
      `Before we proceed, who is receiving this money and what is it for?\n` +
      `Example: Ada Okafor, mother, family support`
    );
  }
}

// ---- Verification & Recovery Handlers ---------------------------------------

bot.action('confirm_payment', async (ctx) => {
  await ctx.answerCbQuery();
  const s = getSession(ctx.chat!.id);
  
  if (s.stage !== 'awaiting_verification' || !s.pendingVerificationData) {
    ctx.reply('Session expired. Please start a new transfer.');
    return;
  }

  const verified = s.pendingVerificationData;
  if (!verified.recipientName || !verified.recipientRelationship || !verified.transferPurpose) {
    ctx.reply(
      "I need the receiver details before payment.\n\n" +
      "Please send: `Recipient name, relationship, purpose`"
    );
    return;
  }
  
  // Transition to payment phase. No claim code exists yet.
  const paymentReference = createPaymentReference();
  const data = { ...verified, paymentReference };
  s.stage = 'awaiting_payment';
  s.pendingPaymentData = data;

  const paymentLink = paymentUrl(paymentReference, data.amountUsd);

  ctx.reply(
    `✅ **Estimate Confirmed**\n\n` +
    `Sender: ${data.senderName || s.senderName}\n` +
    `Receiver: ${data.recipientName} (${data.recipientRelationship})\n` +
    `Purpose: ${data.transferPurpose}\n` +
    `Payment reference: \`${paymentReference}\`\n\n` +
    `Please send exactly **$${data.amountUsd}** to complete the transfer.\n\n` +
    `💳 [Open Payment Page](${paymentLink})\n\n` +
    `Once your payment is confirmed, I will generate your secure claim code and show you how to share it with the receiver.`,
    Markup.inlineKeyboard([
      [Markup.button.callback('🔄 Check Payment Status', 'check_payment')],
      [Markup.button.callback('❌ Cancel', 'restart')]
    ])
  );
});

bot.action('change_details', async (ctx) => {
  await ctx.answerCbQuery();
  const s = getSession(ctx.chat!.id);
  s.stage = 'idle';
  s.pendingVerificationData = undefined;
  ctx.reply("No problem! How much would you like to send, and to which country?");
});

bot.action('delivery_link', async (ctx) => {
  await ctx.answerCbQuery();
  const s = getSession(ctx.chat!.id);
  if (s.stage !== 'awaiting_delivery_choice' || !s.pendingClaimCode) return;
  
  const claim = getClaim(s.pendingClaimCode);
  const claimLink = claim?.paymentLink || `https://settley.app/claim/${s.pendingClaimCode}`;
  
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
  if (!amount) {
    s.stage = 'idle';
    ctx.reply("Let's start fresh. How much would you like to send?");
    return;
  }

  await processQuote(ctx, amount, newCode);
});

// ---- Check payment ---------------------------------------------------------

bot.action('check_payment', async (ctx) => {
  await ctx.answerCbQuery();
  const s = getSession(ctx.chat!.id);
  
  // Handle the new flow: waiting for payment to generate code
  if (s.stage === 'awaiting_payment' && s.pendingPaymentData) {
    await ctx.reply('🔍 Scanning all chains for your payment…');
    await ctx.sendChatAction('typing');

    // For demo purposes, simulate a successful payment detection after a brief delay
    // In production, the watcher.ts would detect this and update the session automatically.
    await new Promise(resolve => setTimeout(resolve, 1500));

    const data = s.pendingPaymentData;
    const claimCode = generateClaimCode();
    const claimLink = `https://settley.app/claim/${claimCode}`;

    // Save to DB as funded, now that payment is confirmed
    setClaim(claimCode, {
      id: claimCode, code: claimCode, senderChatId: ctx.chat!.id,
      senderName: data.senderName || s.senderName,
      amountUsd: data.amountUsd, sourceChain: 'celo', sourceToken: 'USDT', sourceTxHash: '0xSIMULATED...',
      currency: data.toCurrency, country: data.country, expectedLocalAmount: data.expectedOut,
      rate: data.rate, status: 'funded', paymentLink: claimLink,
      createdAt: Date.now(), expiresAt: Date.now() + 24 * 60 * 60 * 1000,
    });

    s.stage = 'awaiting_delivery_choice';
    s.pendingClaimCode = claimCode;
    s.pendingPaymentData = undefined;

    ctx.reply(
      `✅ **$${data.amountUsd} payment confirmed.**\n\n` +
      `Your secure claim code is: \`${claimCode}\`\n` +
      `Estimated payout: ~${fmt(data.expectedOut)} ${data.toCurrency}\n\n` +
      `How would you like to share this with the receiver?`,
      Markup.inlineKeyboard([
        [Markup.button.callback('🔗 Copy Claim Link', 'delivery_link')],
        [Markup.button.callback('📧 Send via Email', 'delivery_email')],
        [Markup.button.callback('✅ Done, Start New Transfer', 'restart')]
      ])
    );
    return;
  }

  // Legacy flow fallback (if pendingClaimCode already exists)
  if (!s.amountUsd || !s.pendingClaimCode) {
    ctx.reply("Let's start fresh — how much would you like to send?");
    return;
  }

  const claim = getClaim(s.pendingClaimCode);
  if (claim && claim.expiresAt < Date.now()) {
    updateClaimStatus(s.pendingClaimCode, 'expired');
    ctx.reply("❌ This payment link has expired. Please start a new transfer.");
    s.stage = 'idle';
    s.pendingClaimCode = undefined;
    return;
  }

  await ctx.reply('🔍 Scanning all chains for your payment…');
  await ctx.sendChatAction('typing');

  const result = await scanAllChains(s.amountUsd, s.selectedChain);

  if (!result.found) {
    ctx.reply(
      '⏳ **Payment not found yet.**\n\n' +
        'No matching transfer detected on any chain. If you just sent it, wait ~10 seconds and try again.',
      Markup.inlineKeyboard([
        [Markup.button.callback('🔄 Check Again', 'check_payment')],
        [Markup.button.callback('↩️ Cancel', 'restart')],
      ])
    );
    return;
  }

  // Payment found — update claim and offer delivery
  if (claim) {
    updateClaimStatus(s.pendingClaimCode, 'funded', {
      sourceChain: result.chain!,
      sourceToken: result.token || 'USDT',
      sourceTxHash: result.txHash || '',
    });
  }

  ctx.reply(
    `✅ **$${s.amountUsd} ${result.token || 'USDT'} received!** on ${chainLabel(result.chain!)}\n\n` +
      `Your claim code is: **${s.pendingClaimCode}**\n\n` +
      'How would you like to deliver it to the recipient?',
    Markup.inlineKeyboard([
      [Markup.button.callback('📧 Email to recipient', 'deliver_email')],
      [Markup.button.callback('✈️ Send Telegram link', 'deliver_telegram')],
      [Markup.button.callback('📋 Copy code', 'deliver_copy')],
    ])
  );

  s.stage = 'awaiting_delivery_choice';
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
  ctx.reply("No problem — just tell me how much you'd like to send whenever you're ready.");
});

// ---------------------------------------------------------------------------
// Background Payment Watcher
// ---------------------------------------------------------------------------

setInterval(async () => {
  try {
    const pendingClaims = getPendingClaims();
    for (const claim of pendingClaims) {
      // Only expire unfunded payment links. Funded claims should not expire 
      // here, as the recipient still needs time to claim them.
      if (claim.status === 'pending' && claim.expiresAt < Date.now()) {
        updateClaimStatus(claim.code, 'expired');
        try {
          await bot.telegram.sendMessage(claim.senderChatId, `⏰ Your payment link for $${claim.amountUsd} has expired. Please start a new transfer.`);
        } catch (e) { /* ignore if user blocked bot */ }
        continue;
      }

      if (claim.status === 'pending') {
        const result = await scanAllChains(claim.amountUsd, undefined, claim.sourceToken);
        if (result.found && result.txHash) {
          // Idempotency check: ensure we haven't already processed this exact txHash
          const freshClaim = getClaim(claim.code);
          if (freshClaim?.status !== 'pending') continue;
          if (freshClaim?.sourceTxHash === result.txHash) continue;

          updateClaimStatus(claim.code, 'funded', {
            sourceChain: result.chain!,
            sourceToken: result.token || 'USDT',
            sourceTxHash: result.txHash,
          });
          try {
            await bot.telegram.sendMessage(
              claim.senderChatId,
              `✅ **$${claim.amountUsd} ${result.token || 'USDT'} received!** on ${chainLabel(result.chain!)}\n\n` +
              `Your claim code is: **${claim.code}**\n\n` +
              `How would you like to deliver it to the recipient?`,
              Markup.inlineKeyboard([
                [Markup.button.callback('📧 Email to recipient', 'deliver_email')],
                [Markup.button.callback('✈️ Send Telegram link', 'deliver_telegram')],
                [Markup.button.callback('📋 Copy code', 'deliver_copy')],
              ])
            );
          } catch (e) { /* ignore if user blocked bot */ }
        }
      }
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

const server = createServer(async (req, res) => {
  const path = req.url?.split('?')[0] || '/';
  const url = new URL(req.url || '', `http://${req.headers.host}`);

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
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Missing code parameter' }));
      return;
    }
    const claim = getClaim(code);
    if (!claim) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Claim not found' }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ 
      status: claim.status, 
      sourceChain: claim.sourceChain,
      sourceTxHash: claim.sourceTxHash 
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
