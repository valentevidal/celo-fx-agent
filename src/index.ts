import { Telegraf, Markup } from 'telegraf';
import { parseUnits, formatUnits, isAddress, getAddress } from 'viem';
import * as dotenv from 'dotenv';
import { quoteCusdToCkes, applySlippage, TOKENS, BROKER } from './mento';

dotenv.config();

const bot = new Telegraf(process.env.TELEGRAM_BOT_TOKEN!);

// LLM intent parsing via an OpenAI-compatible endpoint (z.ai / GLM by default).
const LLM_BASE_URL = process.env.OPENAI_BASE_URL || 'https://api.z.ai/api/coding/paas/v4';
const LLM_API_KEY = process.env.OPENAI_API_KEY || '';
const LLM_MODEL = process.env.OPENAI_MODEL || 'glm-5.1';

// The wallet page that actually executes the swap (deploy execute.html, set this).
const DAPP_URL = process.env.DAPP_URL || 'http://localhost:8080/execute.html';
// Slippage tolerance in basis points (100 = 1%).
const SLIPPAGE_BPS = Number(process.env.SLIPPAGE_BPS || '100');
// Safety cap so a misread intent can't build an absurd transfer.
const MAX_USD = Number(process.env.MAX_USD || '2000');

// ---- per-chat conversation state -------------------------------------------
type Stage = 'idle' | 'awaiting_recipient';
interface Session {
  stage: Stage;
  amountUsd?: number;
  amountIn?: bigint; // cUSD wei
  minOut?: bigint; // cKES wei
  expectedKes?: number;
  exchangeProvider?: string;
  exchangeId?: string;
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
            content: `You extract money-transfer intent for a remittance assistant.
Return ONLY a JSON object with keys:
- "amount": number of US dollars to send (or null)
- "toCurrency": destination currency code (currently ONLY "KES" is supported)
- "needsHelp": true if the user is confused, asking a question, or wants to send to a country OTHER than Kenya. false if they want to send to Kenya.

Examples:
"send 50 dollars to my mom in Kenya" -> {"amount": 50, "toCurrency": "KES", "needsHelp": false}
"send 30 dollars to Nigeria" -> {"amount": 30, "toCurrency": "NGN", "needsHelp": true}
"how does this work?" -> {"amount": null, "toCurrency": null, "needsHelp": true}
"100 to nairobi" -> {"amount": 100, "toCurrency": "KES", "needsHelp": false}`,
          },
          { role: 'user', content: userMessage },
        ],
        response_format: { type: 'json_object' },
      }),
    });
    const data = await response.json();
    const raw = data.choices?.[0]?.message?.content || '{}';
    // GLM/reasoning models can wrap JSON in ```json fences — extract the object.
    const match = raw.match(/\{[\s\S]*\}/);
    return JSON.parse(match ? match[0] : raw);
  } catch (error) {
    console.error('LLM intent error:', error);
    return { amount: null, toCurrency: null, needsHelp: true };
  }
}

// ---- helpers ----------------------------------------------------------------
const fmt = (n: number) => n.toLocaleString('en-US', { maximumFractionDigits: 0 });

function buildExecuteLink(s: Session, recipient: string): string {
  const params = new URLSearchParams({
    amountIn: s.amountIn!.toString(),
    minOut: s.minOut!.toString(),
    recipient: getAddress(recipient),
    provider: s.exchangeProvider!,
    exchangeId: s.exchangeId!,
    broker: BROKER,
    tokenIn: TOKENS.cUSD.address,
    tokenOut: TOKENS.cKES.address,
  });
  return `${DAPP_URL}?${params.toString()}`;
}

// ---- handlers ---------------------------------------------------------------
bot.start((ctx) => {
  sessions.delete(ctx.chat.id);
  ctx.reply(
    "Hi! I'm your Celo FX money helper. I send dollars home as Kenyan shillings — onchain, in seconds, for a fraction of a cent.\n\n" +
      'Just tell me what you want, for example:\n' +
      '• "Send 50 dollars to my mom in Kenya"\n' +
      '• "How much is 100 dollars in shillings?"\n\n' +
      "Take your time — I'm right here.",
  );
});

bot.command('cancel', (ctx) => {
  sessions.delete(ctx.chat.id);
  ctx.reply("All cleared. Whenever you're ready, just tell me how much you'd like to send.");
});

bot.on('text', async (ctx) => {
  const text = (ctx.message as any).text as string;
  if (!text || text.startsWith('/')) return;
  const s = session(ctx.chat.id);

  // Step 2: we asked for the recipient's wallet address.
  if (s.stage === 'awaiting_recipient') {
    const addr = text.trim();
    if (!isAddress(addr)) {
      ctx.reply(
        "That doesn't look like a wallet address yet. It should start with 0x and be 42 characters.\n\n" +
          'Ask your recipient to open MiniPay and copy their wallet address, then paste it here. ' +
          'Or type /cancel to start over.',
      );
      return;
    }
    const link = buildExecuteLink(s, addr);
    s.stage = 'idle';
    ctx.reply(
      `Perfect — everything is ready.\n\n` +
        `Sending: $${s.amountUsd} → ~${fmt(s.expectedKes!)} KES\n` +
        `To: ${getAddress(addr).slice(0, 6)}…${getAddress(addr).slice(-4)}\n` +
        `Protected by a ${(SLIPPAGE_BPS / 100).toFixed(2)}% slippage guard.\n\n` +
        `Tap below to approve in your wallet. I never touch your money — it moves straight from your wallet, onchain.`,
      Markup.inlineKeyboard([[Markup.button.url('Open wallet to send →', link)]]),
    );
    return;
  }

  // Step 1: parse intent.
  await ctx.sendChatAction('typing');
  const intent = await extractIntent(text);

  if (intent.needsHelp || !intent.amount) {
    if (intent.toCurrency && intent.toCurrency !== 'KES') {
      ctx.reply(
        `I'd love to help with that! Right now, I only support sending money to **Kenya (KES)**.\n\n` +
        `Would you like to send dollars to Kenya instead? Just let me know how much!`,
      );
    } else {
      ctx.reply(
        'Happy to help! Just tell me how many dollars you want to send to Kenya — for example, "Send 50 dollars to Kenya".',
      );
    }
    return;
  }

  if (intent.amount <= 0 || intent.amount > MAX_USD) {
    ctx.reply(`I can help with amounts between $1 and $${fmt(MAX_USD)}. How much would you like to send?`);
    return;
  }

  // Live onchain quote.
  await ctx.reply('Checking the best onchain rate for you…');
  try {
    const amountIn = parseUnits(intent.amount.toString(), TOKENS.cUSD.decimals);
    const q = await quoteCusdToCkes(amountIn);
    const minOut = applySlippage(q.amountOut, SLIPPAGE_BPS);
    const expectedKes = Number(formatUnits(q.amountOut, TOKENS.cKES.decimals));

    s.amountUsd = intent.amount;
    s.amountIn = amountIn;
    s.minOut = minOut;
    s.expectedKes = expectedKes;
    s.exchangeProvider = q.exchange.provider;
    s.exchangeId = q.exchange.exchangeId;

    ctx.reply(
      `Here's your transfer:\n\n` +
        `You send:  $${intent.amount} (cUSD)\n` +
        `They get:  ~${fmt(expectedKes)} KES (cKES)\n` +
        `Rate:      1 USD = ${q.rate.toFixed(2)} KES\n` +
        `Min received: ${fmt(Number(formatUnits(minOut, 18)))} KES (after ${(SLIPPAGE_BPS / 100).toFixed(2)}% slippage)\n` +
        `Network fee: under $0.01 · settles in ~5s\n\n` +
        `Look good?`,
      Markup.inlineKeyboard([
        [Markup.button.callback('Yes, continue', 'confirm')],
        [Markup.button.callback('No, start over', 'restart')],
      ]),
    );
  } catch (error) {
    console.error('Quote error:', error);
    ctx.reply("I couldn't reach the onchain rate just now. Please try again in a moment.");
  }
});

bot.action('confirm', async (ctx) => {
  await ctx.answerCbQuery();
  const s = session(ctx.chat!.id);
  if (!s.amountIn) {
    ctx.reply("Let's start fresh — how much would you like to send?");
    return;
  }
  s.stage = 'awaiting_recipient';
  ctx.reply(
    "Great. Who's receiving the money?\n\n" +
      "Paste your recipient's Celo wallet address (it starts with 0x). " +
      'In MiniPay they can find it under their profile → wallet address.',
  );
});

bot.action('restart', async (ctx) => {
  await ctx.answerCbQuery('No problem');
  sessions.delete(ctx.chat!.id);
  ctx.reply("No problem — just tell me how much you'd like to send whenever you're ready.");
});

bot.launch().then(() => console.log('Celo FX Helper running (live Mento quotes + real execution handoff).'));

process.once('SIGINT', () => bot.stop('SIGINT'));
process.once('SIGTERM', () => bot.stop('SIGTERM'));
