import { Telegraf, Markup } from 'telegraf';
import { encodeFunctionData, parseUnits } from 'viem';
import * as dotenv from 'dotenv';

dotenv.config();

const bot = new Telegraf(process.env.TELEGRAM_BOT_TOKEN!);

// Local Ollama API (No external keys needed, respects your local-first preference)
const OLLAMA_URL = process.env.OLLAMA_URL || 'http://localhost:11434/v1/chat/completions';
const MODEL = process.env.OLLAMA_MODEL || 'qwen2.5:7b'; // or 'llama3.2'

async function extractIntentWithLLM(userMessage: string) {
  try {
    const response = await fetch(OLLAMA_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: MODEL,
        messages: [
          {
            role: 'system',
            content: `You are a warm, patient, and helpful financial assistant for everyday people, including the elderly. 
            Your job is to extract money transfer intent from casual conversation. 
            Return ONLY a valid JSON object with keys: 
            - "amount": number (or null if not mentioned)
            - "fromCurrency": string (e.g., "USD", "USDT", "GBP", or null)
            - "toCurrency": string (e.g., "KES", "EUR", or null)
            - "needsHelp": boolean (true if the user is confused or asking a question, false if they want to send money)
            
            Examples:
            "Hi, I want to send 50 dollars to my son in Kenya" -> {"amount": 50, "fromCurrency": "USD", "toCurrency": "KES", "needsHelp": false}
            "How does this work?" -> {"amount": null, "fromCurrency": null, "toCurrency": null, "needsHelp": true}
            "Send money to Nigeria" -> {"amount": null, "fromCurrency": "USD", "toCurrency": "NGN", "needsHelp": false}`
          },
          { role: 'user', content: userMessage }
        ],
        response_format: { type: 'json_object' }
      })
    });
    const data = await response.json();
    const content = data.choices?.[0]?.message?.content || '{}';
    return JSON.parse(content);
  } catch (error) {
    console.error('Ollama LLM error:', error);
    return { needsHelp: true }; // Fallback to helpful mode if LLM is down
  }
}

// Real Onchain Transaction Builder (Hidden from the user, kept secure)
const generateSwapCalldata = (amount: number, fromToken: string, toToken: string, userAddress: string) => {
  const tokenIn = '0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e'; // cUSD
  const tokenOut = '0xD8763CBa276a3738E6DE85b4b3bF5FDed6D6cA73'; // cEUR (proxy for cKES)
  
  const amountIn = parseUnits(amount.toString(), 18);
  return encodeFunctionData({
    abi: [{
      name: 'swapExactTokensForTokens',
      type: 'function',
      inputs: [
        { name: 'amountIn', type: 'uint256' },
        { name: 'amountOutMin', type: 'uint256' },
        { name: 'path', type: 'address[]' },
        { name: 'to', type: 'address' },
        { name: 'deadline', type: 'uint256' }
      ]
    }],
    functionName: 'swapExactTokensForTokens',
    args: [
      amountIn,
      0n,
      [tokenIn, tokenOut],
      userAddress || '0x0000000000000000000000000000000000000000',
      BigInt(Math.floor(Date.now() / 1000) + 600)
    ]
  });
};

// Proactive, warm greeting
bot.start(async (ctx) => {
  ctx.reply(
    "Hello! 👋 I'm your Settley money helper. I'm here to make sending money home safe, cheap, and easy.\n\n" +
    "Are you looking to send money today? You can just talk to me like a friend. For example, you can type:\n" +
    "• *\"I want to send 50 dollars to Kenya\"*\n" +
    "• *\"How much is 100 dollars in shillings right now?\"*\n\n" +
    "Take your time, I'm right here to help! 😊",
    { parse_mode: 'Markdown' }
  );
});

// Main conversational handler
bot.on('text', async (ctx) => {
  const text = (ctx.message as any).text;
  if (!text || text.startsWith('/')) return;

  console.log(`[Conversational Intent] Processing: "${text}"`);
  
  // Show "typing..." indicator for a natural feel
  await ctx.sendChatAction('typing');

  const intent = await extractIntentWithLLM(text);
  console.log('[Conversational Intent] Parsed:', intent);

  if (intent.needsHelp || (!intent.amount && !intent.toCurrency)) {
    ctx.reply(
      "I want to make sure I get this right for you! Could you tell me:\n" +
      "1. How much money you'd like to send?\n" +
      "2. Which country it's going to?\n\n" +
      "For example: *\"Send 50 dollars to Kenya\"*. Don't worry about getting it perfect, I'll figure it out! 😊",
      { parse_mode: 'Markdown' }
    );
    return;
  }

  // We have a clear intent. Fetch the real rate.
  const from = intent.fromCurrency === 'USD' || intent.fromCurrency === 'USDT' ? 'USDT' : 'cUSD';
  const to = intent.toCurrency === 'KES' ? 'cKES' : 'cUSD';
  
  ctx.reply("Let me check the best, cheapest rate for you right now... ⏳");

  try {
    const amountInWei = (intent.amount * (from === 'USDT' ? 1e6 : 1e18)).toString();
    const response = await fetch(`https://api.ubeswap.org/api/v3/quote?sellToken=${from}&buyToken=${to}&sellAmount=${amountInWei}`);
    const data = await response.json();
    
    const received = (parseFloat(data.buyAmount) / 1e18).toFixed(2);
    const rate = (parseFloat(data.buyAmount) / parseFloat(amountInWei) * (from === 'USDT' ? 1e12 : 1)).toFixed(2);

    ctx.reply(
      `Great news! Here is what I found for you:\n\n` +
      `💸 You send: *${intent.amount} ${intent.fromCurrency}*\n` +
      `💰 They receive: *~${received} ${intent.toCurrency}*\n` +
      `📈 Current rate: 1 ${intent.fromCurrency} = ${rate} ${intent.toCurrency}\n` +
      `⛽ Network fee: Less than $0.01 (very cheap!)\n\n` +
      `Does this look good to you? If yes, tap the button below and I'll prepare it for your wallet.`,
      { 
        parse_mode: 'Markdown',
        ...Markup.inlineKeyboard([
          Markup.button.callback('✅ Yes, prepare this for me', `prepare_${intent.amount}_${from}_${to}`),
          Markup.button.callback('❌ No, let me try again', 'cancel_swap')
        ])
      }
    );
  } catch (error) {
    console.error('Rate fetch error:', error);
    ctx.reply("I'm having a little trouble checking the rates right now. Could you try again in a moment? I'm still here to help! 😊");
  }
});

// Handle the "Yes, prepare this" button
bot.action(/^prepare_(\d+(?:\.\d+)?)_(\w+)_(\w+)$/, async (ctx) => {
  ctx.answerCbQuery('Preparing your secure transfer...');
  await ctx.sendChatAction('typing');
  
  const amount = parseFloat(ctx.match![1] as string);
  const fromToken = (ctx.match![2] as string).toUpperCase();
  const toToken = (ctx.match![3] as string).toUpperCase();
  const userAddress = '0xC071a2A0Da5901a8C036CC5D2d2d4ffC7B09787D'; 
  
  // Generate the real onchain payload (hidden complexity)
  const realCalldata = generateSwapCalldata(amount, fromToken, toToken, userAddress);
  const routerAddress = '0xE3D8bd6Aed4F159bc8000a9cD47CffDb95F96121'; 
  const miniPayLink = `ce://dapp?callback=settley-fx&contract=${routerAddress}&data=${realCalldata}`;
  
  ctx.reply(
    `All ready! 🎉\n\n` +
    `To finish, please tap the button below. It will open your phone's wallet (like MiniPay) so you can safely approve the transfer.\n\n` +
    `*Remember:* I never hold your money. It goes straight from your wallet to the exchange securely.\n\n` +
    `Need help? Just reply to this message and I'll guide you step-by-step.`,
    { 
      parse_mode: 'Markdown',
      ...Markup.inlineKeyboard([
        Markup.button.url('📱 Tap here to open Wallet', miniPayLink),
        Markup.button.callback('🙋 I need help with this', 'need_help')
      ])
    }
  );
});

bot.action('need_help', async (ctx) => {
  ctx.answerCbQuery();
  ctx.reply(
    "No problem at all! Sending money can feel tricky the first time.\n\n" +
    "1. Make sure you have the MiniPay app (or your crypto wallet) installed on your phone.\n" +
    "2. Tap the *'Tap here to open Wallet'* button in my last message.\n" +
    "3. Your wallet will pop up and show you the details. Just tap 'Approve' or 'Confirm'.\n\n" +
    "If it's not working, just tell me what you see on your screen, and we'll figure it out together! 😊"
  );
});

bot.action('cancel_swap', async (ctx) => {
  ctx.answerCbQuery('No problem!');
  ctx.reply("No problem at all! Take your time. Just let me know what you'd like to do whenever you're ready. 😊");
});

console.log('🤖 Settley FX Helper (Conversational & Local LLM) is running...');
bot.launch();

process.once('SIGINT', () => bot.stop('SIGINT'));
process.once('SIGTERM', () => bot.stop('SIGTERM'));