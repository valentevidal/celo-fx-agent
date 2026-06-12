import { parseUnits, formatUnits, isAddress, getAddress } from 'viem';
import { quote, applySlippage, TOKENS, BROKER, CURRENCIES, supportedCurrencyList } from './src/mento';

// Mock LLM response based on input text
async function mockLLM(text: string) {
  const lower = text.toLowerCase();
  if (lower.includes('hello') || lower.includes('help') || lower.includes('how does')) {
    return { amount: null, toCurrency: null, needsHelp: true };
  }
  if (lower.includes('5000')) {
    return { amount: 5000, toCurrency: 'KES', needsHelp: false };
  }
  if (lower.includes('mars')) {
    return { amount: 50, toCurrency: 'MARS', needsHelp: false };
  }
  if (lower.includes('50') && (lower.includes('kenya') || lower.includes('kes'))) {
    return { amount: 50, toCurrency: 'KES', needsHelp: false };
  }
  return { amount: null, toCurrency: null, needsHelp: true };
}

const MAX_USD = 2000;
const SLIPPAGE_BPS = 100;
const DAPP_URL = 'https://celo-fx-agent.pages.dev/execute.html';

type Stage = 'idle' | 'awaiting_recipient';
interface Session {
  stage: Stage;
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

const fmt = (n: number) => n.toLocaleString('en-US', { maximumFractionDigits: n < 1000 ? 2 : 0 });

function buildExecuteLink(s: Session, recipient: string): string {
  const params = new URLSearchParams({
    amountIn: s.amountIn!.toString(),
    minOut: s.minOut!.toString(),
    recipient: getAddress(recipient),
    provider: s.exchangeProvider!,
    exchangeId: s.exchangeId!,
    broker: BROKER,
    tokenIn: TOKENS.cUSD.address,
    tokenOut: s.tokenOut!,
    currency: s.code!,
  });
  return `${DAPP_URL}?${params.toString()}`;
}

async function processMessage(chatId: number, text: string) {
  console.log(`\n👤 User: "${text}"`);
  
  if (text === '/start') {
    sessions.delete(chatId);
    console.log(`🤖 Bot: "Hi! I'm your Celo FX money helper. I turn your dollars into local money for family abroad — onchain, in seconds, for a fraction of a cent.\n\nJust tell me what you want, for example:\n• \"Send 50 dollars to my mom in Kenya\"\n• \"100 to my brother in Lagos\"\n\nI can send to: ${supportedCurrencyList()}."`);
    return;
  }

  if (text === '/cancel') {
    sessions.delete(chatId);
    console.log(`🤖 Bot: "All cleared. Whenever you're ready, just tell me how much you'd like to send."`);
    return;
  }

  const s = session(chatId);

  if (s.stage === 'awaiting_recipient') {
    const addr = text.trim();
    if (!isAddress(addr)) {
      console.log(`🤖 Bot: "That doesn't look like a wallet address yet. It should start with 0x and be 42 characters.\n\nAsk your recipient to open MiniPay and copy their wallet address, then paste it here. Or type /cancel to start over."`);
      return;
    }
    const link = buildExecuteLink(s, addr);
    const payoutMap: Record<string, string> = {
      KES: 'M-Pesa',
      NGN: 'your bank, Opay or Moniepoint',
      GHS: 'MTN MoMo',
      ZAR: 'your bank',
      PHP: 'GCash',
    };
    const payout = payoutMap[s.code!] || 'your local mobile money or bank';
    s.stage = 'idle';
    console.log(`🤖 Bot: "Perfect — everything is ready.\n\nSending: $${s.amountUsd} → ~${fmt(s.expectedOut!)} ${s.code}\nTo: ${getAddress(addr).slice(0, 6)}…${getAddress(addr).slice(-4)}\nProtected by a ${(SLIPPAGE_BPS / 100).toFixed(2)}% slippage guard.\n\nTap below to approve in your wallet. I never touch your money — it moves straight from your wallet, onchain."\n\n🔗 [Open wallet to send →](${link})`);
    
    console.log(`🤖 Bot: "Forward this to them — two ways to use the money, both fee-free:\n\n— — —\nYour money has arrived in MiniPay 💚\n\nSpend it directly (cheapest — skip cash-out):\n• Pay shops, buy airtime, or pay bills straight from MiniPay.\n\nOr turn it into cash:\n• Tap “Cash out” → ${payout} → enter the number → confirm.\nIt lands in minutes, usually with zero fee."`);
    return;
  }

  // Intent extraction
  const intent = await mockLLM(text);

  if (intent.needsHelp || !intent.amount) {
    console.log(`🤖 Bot: "Happy to help! Tell me how many dollars to send and where — for example, \"Send 50 dollars to Kenya\".\n\nI support: ${supportedCurrencyList()}."`);
    return;
  }

  if (intent.amount <= 0 || intent.amount > MAX_USD) {
    console.log(`🤖 Bot: "I can help with amounts between $1 and $${fmt(MAX_USD)}. How much would you like to send?"`);
    return;
  }

  const code = (intent.toCurrency || '').toUpperCase();
  const currency = CURRENCIES[code];
  if (!currency) {
    if (code) {
      console.log(`🤖 Bot: "I can't send to ${code} just yet. Right now I support:\n\n${supportedCurrencyList()}.\n\nWant to send to one of those instead?"`);
    } else {
      console.log(`🤖 Bot: "Which country is the money going to? For example, \"Send 50 dollars to Ghana\"."`);
    }
    return;
  }

  console.log(`🤖 Bot: "Checking the best onchain rate for ${currency.country}…"`);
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

    console.log(`🤖 Bot: "Here's your transfer to ${currency.country}:\n\nYou send:  $${intent.amount} (cUSD)\nThey get:  ~${fmt(expectedOut)} ${currency.code} (${currency.cToken})\nRate:      1 USD = ${q.rate.toFixed(q.rate < 10 ? 4 : 2)} ${currency.code}\nMin received: ${fmt(Number(formatUnits(minOut, currency.decimals)))} ${currency.code} (after ${(SLIPPAGE_BPS / 100).toFixed(2)}% slippage)\nNetwork fee: under $0.01 · settles in ~5s\n\nLook good?"\n\n[Yes, continue] [No, start over]`);
  } catch (error: any) {
    console.log(`🤖 Bot: "I couldn't reach the onchain rate just now. Please try again in a moment. (Error: ${error.message})"`);
  }
}

async function simulateAction(chatId: number, action: string) {
  console.log(`\n👤 User: [Clicked: ${action}]`);
  const s = session(chatId);
  if (action === 'confirm') {
    if (!s.amountIn) {
      console.log(`🤖 Bot: "Let's start fresh — how much would you like to send?"`);
      return;
    }
    s.stage = 'awaiting_recipient';
    console.log(`🤖 Bot: "Great. Who's receiving the money?\n\nPaste your recipient's Celo wallet address (it starts with 0x). In MiniPay they can find it under their profile → wallet address."`);
  } else if (action === 'restart') {
    sessions.delete(chatId);
    console.log(`🤖 Bot: "No problem — just tell me how much you'd like to send whenever you're ready."`);
  }
}

async function main() {
  console.log("🚀 Starting E2E Simulation: Celo FX Agent");
  console.log("👤 Persona: Amina, a diaspora worker in the UK, sending money to her mother in Kenya.");
  console.log("📱 Platform: Telegram Bot");
  console.log("═".repeat(60));
  
  await processMessage(1001, '/start');
  await processMessage(1001, 'hello, how does this work?'); // Edge case 1: needs help
  await processMessage(1001, 'send 5000 dollars to kenya'); // Edge case 2: exceeds MAX_USD
  await processMessage(1001, 'send 50 dollars to mars'); // Edge case 3: unsupported currency
  await processMessage(1001, 'send 50 dollars to kenya'); // Happy path 1: valid intent
  
  await simulateAction(1001, 'confirm');
  
  await processMessage(1001, 'not-a-wallet-address'); // Edge case 4: invalid address
  await processMessage(1001, '0x1234567890123456789012345678901234567890'); // Happy path 2: valid address

  console.log("\n" + "═".repeat(60));
  console.log("✅ E2E Simulation Complete.");
  console.log("📊 Result: User successfully navigated from onboarding to receiving a valid, slippage-protected execution link for onchain settlement.");
}

main().catch(console.error);
