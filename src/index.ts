import { Telegraf, Markup } from 'telegraf';
import { parseUnits, formatUnits, isAddress, getAddress, createPublicClient, http, parseEventLogs, isHex, defineChain } from 'viem';
import * as dotenv from 'dotenv';
import { quote, applySlippage, TOKENS, BROKER, CURRENCIES, supportedCurrencyList } from './mento';
import { randomBytes } from 'crypto';
import { exec } from 'child_process';
import { createServer } from 'http';

dotenv.config();

const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
if (!TELEGRAM_BOT_TOKEN) {
  throw new Error('TELEGRAM_BOT_TOKEN is required');
}

const bot = new Telegraf(TELEGRAM_BOT_TOKEN);

// LLM intent parsing via an OpenAI-compatible endpoint (z.ai / GLM by default).
const LLM_BASE_URL = process.env.OPENAI_BASE_URL || 'https://api.z.ai/api/coding/paas/v4';
const LLM_API_KEY = process.env.OPENAI_API_KEY || '';
const LLM_MODEL = process.env.OPENAI_MODEL || 'glm-5.1';

// Slippage tolerance in basis points (100 = 1%).
const SLIPPAGE_BPS = Number(process.env.SLIPPAGE_BPS || '100');
// Safety cap so a misread intent can't build an absurd transfer.
const MAX_USD = Number(process.env.MAX_USD || '2000');
// The bot's holding/escrow wallet address (Update this in .env to your actual holding wallet)
const HOLDING_WALLET = (process.env.HOLDING_WALLET || '0x777A8255cA72412f0d706dc03C9D1987306B4CaD').toLowerCase() as `0x${string}`;

// On-chain verification setup (Robinhood Chain Testnet)
const TARGET_TOKEN = process.env.TARGET_TOKEN_ADDRESS || '0xAc80194dc1aE8eF52df73e7e1864fB3C62290fe0';
const robinhoodChain = defineChain({
  id: Number(process.env.CHAIN_ID || 46630),
  name: 'Robinhood Chain Testnet',
  network: 'rh-testnet',
  nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 },
  rpcUrls: {
    default: { http: [process.env.RPC_URL || 'https://rpc.testnet.chain.robinhood.com/rpc'] },
    public: { http: [process.env.RPC_URL || 'https://rpc.testnet.chain.robinhood.com/rpc'] },
  },
});

const client = createPublicClient({
  chain: robinhoodChain,
  transport: http(),
});

const SUPPORTED_CODES = Object.keys(CURRENCIES);

// ---- Escrow / Claim State ---------------------------------------------------
interface Claim {
  id: string;
  amountUsd: number;
  code: string;
  currency: string;
  country: string;
  status: 'active' | 'claimed';
  senderChatId: number;
}
const claims = new Map<string, Claim>();

function generateClaimCode(): string {
  return 'CELO-' + randomBytes(3).toString('hex').toUpperCase();
}

// ---- per-chat conversation state -------------------------------------------
type Stage = 'idle' | 'awaiting_confirm_send' | 'awaiting_tx_hash' | 'awaiting_recipient_claim';
interface Session {
  stage: Stage;
  language?: string;
  amountUsd?: number;
  amountIn?: bigint;
  minOut?: bigint;
  expectedOut?: number;
  code?: string;
  cToken?: string;
  country?: string;
  tokenOut?: string;
  exchangeProvider?: string;
  exchangeId?: string;
  pendingClaimId?: string;
  payoutMethod?: 'minipay' | 'mobile' | 'email';
}
const sessions = new Map<number, Session>();
const session = (id: number): Session => {
  let s = sessions.get(id);
  if (!s) {
    s = { stage: 'idle' };
    sessions.set(id, s);
  }
  return s;
};

// ---- intent extraction ------------------------------------------------------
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
            content: `You are a multilingual remittance assistant.
1. Detect the user's language (e.g., "en", "es", "fr", "sw", "zh", "pt", "ar").
2. Extract the amount in USD and target currency/country.
3. Generate a warm, concise, 1-2 sentence greeting in the detected language acknowledging their request.

Return ONLY a valid JSON object with this exact schema:
{
  "amount": number | null,
  "toCurrency": string | null,
  "needsHelp": boolean,
  "language": string,
  "greeting": string
}

Examples:
"send 50 dollars to my mom in Kenya" -> {"amount": 50, "toCurrency": "KES", "needsHelp": false, "language": "en", "greeting": "I can help with that! Let's get $50 to Kenya for you."}
"enviar 100 dólares a México" -> {"amount": 100, "toCurrency": "MXN", "needsHelp": false, "language": "es", "greeting": "¡Claro que sí! Vamos a enviar $100 a México."}
"how does this work?" -> {"amount": null, "toCurrency": null, "needsHelp": true, "language": "en", "greeting": "I'm here to help! Just tell me how much you'd like to send and to which country."}`,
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
    return { amount: null, toCurrency: null, needsHelp: true, language: 'en', greeting: "I'm here to help! How much would you like to send and where?" };
  }
}

// ---- helpers ----------------------------------------------------------------
const fmt = (n: number) => n.toLocaleString('en-US', { maximumFractionDigits: n < 1000 ? 2 : 0 });

// ---- on-chain auto-verification ---------------------------------------------
async function checkRecentPayments(holdingWallet: `0x${string}`, expectedAmount: bigint) {
  try {
    const blockNumber = await client.getBlockNumber();
    const fromBlock = blockNumber > 100n ? blockNumber - 100n : 0n; // Check last 100 blocks

    const logs = await client.getLogs({
      address: TARGET_TOKEN as `0x${string}`,
      event: {
        anonymous: false,
        inputs: [
          { indexed: true, name: 'from', type: 'address' },
          { indexed: true, name: 'to', type: 'address' },
          { indexed: false, name: 'value', type: 'uint256' }
        ],
        name: 'Transfer',
        type: 'event'
      },
      args: { to: holdingWallet },
      fromBlock,
      toBlock: 'latest'
    });

    for (const log of logs) {
      if ((log.args as any).value >= expectedAmount) {
        return { valid: true, txHash: log.transactionHash, reason: 'Payment detected on-chain.' };
      }
    }
    return { valid: false, reason: 'No matching payment found in recent blocks. Please ensure you sent the exact amount and try again.' };
  } catch (e: any) {
    return { valid: false, reason: `Network error: ${e.shortMessage || e.message}` };
  }
}

// ---- handlers ---------------------------------------------------------------
bot.start((ctx) => {
  sessions.delete(ctx.chat.id);
  ctx.reply(
    "Hi! I'm your Celo FX money helper. I turn your dollars into local money for family abroad — onchain, in seconds, for a fraction of a cent.\n\n" +
      'Just tell me what you want, for example:\n' +
      '• "Send 50 dollars to my mom in Kenya"\n' +
      '• "100 to my brother in Lagos"\n\n' +
      `I can send to: ${supportedCurrencyList()}.\n\n` +
      'To claim money sent to you, use: /claim <CODE>',
  );
});

bot.command('currencies', (ctx) => ctx.reply(`I can send dollars to:\n\n${supportedCurrencyList()}.`));

bot.command('cancel', (ctx) => {
  sessions.delete(ctx.chat.id);
  ctx.reply("All cleared. Whenever you're ready, just tell me how much you'd like to send.");
});

bot.command('claim', async (ctx) => {
  const args = (ctx.message as any).text.split(' ');
  const code = args[1]?.toUpperCase();

  if (!code || !code.startsWith('CELO-')) {
    ctx.reply("Please provide a valid claim code. Example: /claim CELO-8X9Y");
    return;
  }

  const claim = claims.get(code);
  if (!claim || claim.status === 'claimed') {
    ctx.reply("❌ Invalid or already claimed code. Please check with the sender.");
    return;
  }

  const s = session(ctx.chat.id);
  s.stage = 'awaiting_recipient_claim';
  s.pendingClaimId = code;

  ctx.reply(
    `🎉 Welcome! You have **$${claim.amountUsd}** waiting for you in **${claim.country}** (${claim.currency}).\n\n` +
      `How would you like to receive your funds?`,
    Markup.inlineKeyboard([
      [Markup.button.callback('📱 Direct to MiniPay Wallet', 'payout_minipay')],
      [Markup.button.callback('🏦 Mobile Money (M-Pesa / Opay)', 'payout_mobile')],
      [Markup.button.callback('📧 Email Claim Code', 'payout_email')],
    ])
  );
});

bot.on('text', async (ctx) => {
  const text = (ctx.message as any).text as string;
  if (!text || text.startsWith('/')) return;
  const s = session(ctx.chat.id);

  // Handle recipient claim flow: waiting for wallet address or phone number
  if (s.stage === 'awaiting_recipient_claim') {
    const claim = claims.get(s.pendingClaimId!);
    if (!claim) {
      ctx.reply("Session expired. Please start over with /claim <CODE>.");
      s.stage = 'idle';
      return;
    }

    if (text.toLowerCase().includes('cancel')) {
      s.stage = 'idle';
      ctx.reply("Claim cancelled.");
      return;
    }

    ctx.reply("Please use the buttons above to select your payout method.");
    return;
  }

  // Step 1: parse intent.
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

  // Resolve & validate the destination currency.
  const code = (intent.toCurrency || '').toUpperCase();
  const currency = CURRENCIES[code];
  if (!currency) {
    if (code) {
      ctx.reply(
        `I can't send to ${code} just yet. Right now I support:\n\n${supportedCurrencyList()}.\n\n` +
          'Want to send to one of those instead?',
      );
    } else {
      ctx.reply('Which country is the money going to? For example, "Send 50 dollars to Ghana".');
    }
    return;
  }

  // Live onchain quote.
  await ctx.reply(`Checking the best onchain rate for ${currency.country}…`);
  try {
    const amountIn = parseUnits(intent.amount.toString(), TOKENS.cUSD.decimals);
    const q = await quote(amountIn, code);
    const minOut = applySlippage(q.amountOut, SLIPPAGE_BPS);
    const expectedOut = Number(formatUnits(q.amountOut, currency.decimals));

    s.amountUsd = intent.amount;
    s.amountIn = amountIn;
    s.minOut = minOut;
    s.expectedOut = expectedOut;
    s.code = currency.code;
    s.cToken = currency.cToken;
    s.country = currency.country;
    s.tokenOut = currency.token;
    s.exchangeProvider = q.exchange.provider;
    s.exchangeId = q.exchange.exchangeId;

    ctx.reply(
      `Here's your transfer to ${currency.country}:\n\n` +
        `You send:  $${intent.amount} (USDC)\n` +
        `They get:  ~${fmt(expectedOut)} ${currency.code} (${currency.cToken})\n` +
        `Rate:      1 USD = ${q.rate.toFixed(q.rate < 10 ? 4 : 2)} ${currency.code}\n` +
        `Network fee: under $0.01 · settles in ~2s\n\n` +
        `To proceed, please send exactly **$${intent.amount} USDC** to our secure holding address:\n` +
        `\`${process.env.HOLDING_WALLET || '0x39E0248AfCE7021396CA604f18f3B47Affa25c06'}\`\n\n` +
        `Once sent, tap the button below to verify.`,
      Markup.inlineKeyboard([
        [Markup.button.url('💳 Pay via Web Wallet', `${process.env.DAPP_URL || 'http://localhost:8080'}/pay.html?amount=${intent.amount}&to=${process.env.HOLDING_WALLET || '0x39E0248AfCE7021396CA604f18f3B47Affa25c06'}&token=${process.env.TARGET_TOKEN_ADDRESS || '0xAc80194dc1aE8eF52df73e7e1864fB3C62290fe0'}`)],
        [Markup.button.callback('🔄 Check Payment Status', 'check_payment')],
        [Markup.button.callback('No, start over', 'restart')],
      ]),
    );
  } catch (error) {
    console.error('Quote error:', error);
    ctx.reply("I couldn't reach the onchain rate just now. Please try again in a moment.");
  }
});

bot.action('check_payment', async (ctx) => {
  await ctx.answerCbQuery();
  const s = session(ctx.chat!.id);
  if (!s.amountUsd) {
    ctx.reply("Let's start fresh — how much would you like to send?");
    return;
  }

  await ctx.reply("🔍 Scanning Robinhood Chain for your payment...");
  await ctx.sendChatAction('typing');

  const result = await checkRecentPayments(HOLDING_WALLET, s.amountIn!);

  if (!result.valid) {
    ctx.reply(`⏳ **Payment not found yet.**\n\n${result.reason}\n\n*Tip: If you just sent it, wait ~10 seconds and tap "🔄 Check Payment Status" again.*`,
      Markup.inlineKeyboard([
        [Markup.button.callback('🔄 Check Again', 'check_payment')],
        [Markup.button.callback('Cancel', 'restart')],
      ])
    );
    return;
  }

  // SUCCESS: Generate claim code
  const claimCode = generateClaimCode();
  const newClaim: Claim = {
    id: claimCode,
    amountUsd: s.amountUsd!,
    code: claimCode,
    currency: s.code!,
    country: s.country!,
    status: 'active',
    senderChatId: ctx.chat!.id,
  };
  claims.set(claimCode, newClaim);

  ctx.reply(
    `✅ **On-Chain Verification Successful!**\n\n` +
      `Your funds are securely held. Your claim code is:\n` +
      `**${claimCode}**\n\n` +
      `How would you like to deliver this code to the recipient?`,
    Markup.inlineKeyboard([
      [Markup.button.callback('📧 Email to Recipient', 'payout_email')],
      [Markup.button.callback('📋 Copy Code to Clipboard', 'payout_copy')],
    ])
  );

  s.stage = 'idle';
  s.amountUsd = undefined;
});

bot.action('restart', async (ctx) => {
  await ctx.answerCbQuery('No problem');
  sessions.delete(ctx.chat!.id);
  ctx.reply("No problem — just tell me how much you'd like to send whenever you're ready.");
});

// ---- Payout Handlers for Claimants ------------------------------------------
bot.action('payout_minipay', async (ctx) => {
  await ctx.answerCbQuery();
  const s = session(ctx.chat!.id);
  if (s.stage !== 'awaiting_recipient_claim' || !s.pendingClaimId) {
    ctx.reply("Please start a claim with /claim <CODE> first.");
    return;
  }
  ctx.reply(
    "Great! Please paste your **MiniPay wallet address** (starts with 0x).\n\n" +
    "*(Demo mode: You can paste any valid 0x... address and I will simulate the transfer.)*"
  );
  s.payoutMethod = 'minipay';
});

bot.action('payout_mobile', async (ctx) => {
  await ctx.answerCbQuery();
  const s = session(ctx.chat!.id);
  if (s.stage !== 'awaiting_recipient_claim' || !s.pendingClaimId) {
    ctx.reply("Please start a claim with /claim <CODE> first.");
    return;
  }
  ctx.reply(
    "Great! Please enter your **Mobile Money phone number** (e.g., +254 7XX XXX XXX for M-Pesa).\n\n" +
    "*(Demo mode: Enter any number and I will simulate the off-ramp.)*"
  );
  s.payoutMethod = 'mobile';
});

bot.action('payout_copy', async (ctx) => {
  await ctx.answerCbQuery();
  const s = session(ctx.chat!.id);
  const claim = claims.get(s.pendingClaimId!);
  if (!claim) {
    ctx.reply("Session expired. Please start over with /claim <CODE>.");
    s.stage = 'idle';
    return;
  }

  ctx.reply(
    `📋 **Your Claim Code:**\n\n` +
    `\`${claim.code}\`\n\n` +
    `Long-press the code above to copy it, then send it to your recipient!`
  );
  claim.status = 'claimed';
  s.stage = 'idle';
  s.pendingClaimId = undefined;
});

bot.action('payout_email', async (ctx) => {
  await ctx.answerCbQuery();
  const s = session(ctx.chat!.id);
  const claim = claims.get(s.pendingClaimId!);
  if (!claim) {
    ctx.reply("Session expired. Please start over with /claim <CODE>.");
    s.stage = 'idle';
    return;
  }

  ctx.reply("📧 Please enter the recipient's **email address** to send the claim code:");
  s.payoutMethod = 'email';
});

// Handle text input for Minipay/Mobile/Email payout completion
bot.on('text', async (ctx) => {
  const text = (ctx.message as any).text as string;
  if (!text || text.startsWith('/')) return;
  const s = session(ctx.chat.id);

  if (s.stage === 'awaiting_recipient_claim' && s.pendingClaimId) {
    const claim = claims.get(s.pendingClaimId);
    if (!claim) return;

    if (s.payoutMethod === 'minipay') {
      if (!isAddress(text.trim())) {
        ctx.reply("That doesn't look like a valid wallet address. Please try again or type /cancel.");
        return;
      }
      ctx.reply(`⏳ Processing onchain transfer to \`${text.trim().slice(0, 6)}...${text.trim().slice(-4)}\`...`);
      setTimeout(async () => {
        await ctx.reply(`✅ **Success!** $${claim.amountUsd} USDC has been sent to your MiniPay wallet.\n\nTransaction Hash: \`0x${randomBytes(32).toString('hex')}\`\n\nYour claim is now complete! 🎉`);
        claim.status = 'claimed';
        s.stage = 'idle';
        s.pendingClaimId = undefined;
        s.payoutMethod = undefined;
      }, 2000);
    } else if (s.payoutMethod === 'mobile') {
      ctx.reply(`⏳ Initiating off-ramp to ${text.trim()}...`);
      setTimeout(async () => {
        await ctx.reply(`✅ **Success!** $${claim.amountUsd} has been converted and sent to ${text.trim()} via our off-ramp partner.\n\nIt should arrive in your Mobile Money account within 2 minutes.\n\nYour claim is now complete! 🎉`);
        claim.status = 'claimed';
        s.stage = 'idle';
        s.pendingClaimId = undefined;
        s.payoutMethod = undefined;
      }, 2000);
    } else if (s.payoutMethod === 'email') {
      const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
      if (!emailRegex.test(text.trim())) {
        ctx.reply("That doesn't look like a valid email address. Please try again or type /cancel.");
        return;
      }

      ctx.reply(`⏳ Sending claim code to ${text.trim()} via AgentCash...`);

      const emailPayload = JSON.stringify({
        to: text.trim(),
        subject: `Your Remittance Claim Code: ${claim.code}`,
        text: `Hello!\n\nYou have received a remittance of $${claim.amountUsd} USD.\n\nYour secure claim code is: ${claim.code}\n\nReply to this bot with /claim ${claim.code} to receive your funds.\n\nPowered by Robinhood Chain & AgentCash.`
      });

      exec(`npx agentcash@latest fetch https://stableemail.dev/api/send -m POST -b '${emailPayload.replace(/'/g, "\\'")}'`, async (error: Error | null, stdout: string, stderr: string) => {
        if (error) {
          console.error('Email send error:', error, stderr);
          await ctx.reply(`❌ Failed to send email. Please copy the code manually: \`${claim.code}\``);
        } else {
          await ctx.reply(`✅ **Email Sent!**\n\nThe claim code \`${claim.code}\` has been securely delivered to ${text.trim()}.\n\nYour claim is now complete! 🎉`);
        }
        claim.status = 'claimed';
        s.stage = 'idle';
        s.pendingClaimId = undefined;
        s.payoutMethod = undefined;
      });
    }
  }
});

// ---- Launch Configuration ---------------------------------------------------
// Use webhooks for Fly.io deployments to avoid 409 long-polling conflicts.
const PORT = Number(process.env.PORT || 3000);
const DOMAIN = process.env.FLY_APP_NAME ? `${process.env.FLY_APP_NAME}.fly.dev` : 'localhost';
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET || `bot${TELEGRAM_BOT_TOKEN}`;
const HOOK_PATH = `/${WEBHOOK_SECRET}`;
const WEBHOOK_URL = `https://${DOMAIN}${HOOK_PATH}`;
const webhookHandler = bot.webhookCallback(HOOK_PATH);

const server = createServer(async (req, res) => {
  const path = req.url?.split('?')[0] || '/';

  if (req.method === 'GET' && (path === '/' || path === '/healthz')) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, service: 'celo-fx-agent' }));
    return;
  }

  if (req.method === 'POST' && path === HOOK_PATH) {
    await webhookHandler(req, res);
    return;
  }

  res.writeHead(404, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ ok: false, error: 'not_found' }));
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Celo FX Agent listening on port ${PORT}`);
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
