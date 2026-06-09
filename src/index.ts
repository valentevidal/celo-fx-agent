import { Telegraf, Markup } from 'telegraf';
import { encodeFunctionData, parseUnits } from 'viem';
import * as dotenv from 'dotenv';

dotenv.config();

const bot = new Telegraf(process.env.TELEGRAM_BOT_TOKEN!);

// TEST: Triggering the automated PR review bot
const OLLAMA_URL = process.env.OLLAMA_URL || 'http://localhost:11434/api/chat';
const MODEL = process.env.OLLAMA_MODEL || 'llama3.2';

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
            content: `You are a warm, patient financial assistant. Extract money transfer intent from casual conversation. 
            Return ONLY a valid JSON object with these exact keys: 
            - "amount": number (or null if not mentioned)
            - "fromCurrency": string (e.g., "USD", "USDT", "GBP", "EUR", or null)
            - "toCurrency": string (e.g., "KES" for Kenya, "NGN" for Nigeria, "GHS" for Ghana, or null)
            - "needsHelp": boolean (true if confused/asking a question, false if clear intent to send)
            
            Examples:
            "Send 50 dollars to Kenya" -> {"amount": 50, "fromCurrency": "USD", "toCurrency": "KES", "needsHelp": false}
            "I need to send 100 pounds to Nigeria" -> {"amount": 100, "fromCurrency": "GBP", "toCurrency": "NGN", "needsHelp": false}
            "How does this work?" -> {"amount": null, "fromCurrency": null, "toCurrency": null, "needsHelp": true}`
          },
          { role: 'user', content: userMessage }
        ],
        format: 'json',
        stream: false
      })
    });
    const data = await response.json();
    const content = data.message?.content || '{}';
    return JSON.parse(content);
  } catch (error) {
    console.error('Ollama LLM error:', error);
    return { needsHelp: true };
  }
}

const generateSwapCalldata = (amount: number, fromToken: string, toToken: string, userAddress: string) => {
  const tokenIn = '0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e';
  const tokenOut = '0xD8763CBa276a3738E6DE85b4b3bF5FDed6D6cA73';
  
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

bot.start(async (ctx) => {
  ctx.reply(
    "Hello! I am your Settley money helper. I make sending money home safe, cheap, and easy.\n\n" +
    "Are you looking to send money today? You can just talk to me like a friend. For example:\n" +
    "• Send 50 dollars to Kenya\n" +
    "• How much is 100 dollars in shillings right now?\n\n" +
    "Take your time, I am here to help!",
    { parse_mode: 'Markdown' }
  );
});

bot.on('text', async (ctx) => {
  const text = (ctx.message as any).text;
  if (!text || text.startsWith('/')) return;

  console.log(`[Intent] Processing: ${text}`);
  await ctx.sendChatAction('typing');

  const intent = await extractIntentWithLLM(text);
  console.log('[Intent] Parsed:', intent);

  if (intent.needsHelp || (!intent.amount && !intent.toCurrency)) {
    ctx.reply(
      "I want to make sure I get this right for you! Could you tell me:\n" +
      "1. How much money you would like to send?\n" +
      "2. Which country is it going to?\n\n" +
      "For example: Send 50 dollars to Kenya. Do not worry about getting it perfect, I will figure it out!",
      { parse_mode: 'Markdown' }
    );
    return;
  }

  const from = intent.fromCurrency === 'USD' || intent.fromCurrency === 'USDT' ? 'USDT' : 'cUSD';
  const to = intent.toCurrency === 'KES' ? 'cKES' : 'cUSD';
  
  ctx.reply("Let me check the best, cheapest rate for you right now...");

  try {
    const amountInWei = (intent.amount * (from === 'USDT' ? 1e6 : 1e18)).toString();
    const response = await fetch(`https://api.ubeswap.org/api/v3/quote?sellToken=${from}&buyToken=${to}&sellAmount=${amountInWei}`);
    const data = await response.json();
    
    const received = (parseFloat(data.buyAmount) / 1e18).toFixed(2);
    const rate = (parseFloat(data.buyAmount) / parseFloat(amountInWei) * (from === 'USDT' ? 1e12 : 1)).toFixed(2);

    ctx.reply(
      `Great news! Here is what I found for you:\n\n` +
      `You send: *${intent.amount} ${intent.fromCurrency}*\n` +
      `They receive: *~${received} ${intent.toCurrency}*\n` +
      `Current rate: 1 ${intent.fromCurrency} = ${rate} ${intent.toCurrency}\n` +
      `Network fee: Less than $0.01 (very cheap!)\n\n` +
      `Does this look good to you? If yes, tap the button below and I will prepare it for your wallet.`,
      { 
        parse_mode: 'Markdown',
        ...Markup.inlineKeyboard([
          Markup.button.callback('Yes, prepare this for me', `prepare_${intent.amount}_${from}_${to}`),
          Markup.button.callback('No, let me try again', 'cancel_swap')
        ])
      }
    );
  } catch (error) {
    console.error('Rate fetch error:', error);
    ctx.reply("I am having a little trouble checking the rates right now. Could you try again in a moment? I am still here to help!");
  }
});

bot.action(/^prepare_(\d+(?:\.\d+)?)_(\w+)_(\w+)$/, async (ctx) => {
  ctx.answerCbQuery('Preparing your secure transfer...');
  await ctx.sendChatAction('typing');
  
  const amount = parseFloat(ctx.match![1] as string);
  const fromToken = (ctx.match![2] as string).toUpperCase();
  const toToken = (ctx.match![3] as string).toUpperCase();
  const userAddress = '0xC071a2A0Da5901a8C036CC5D2d2d4ffC7B09787D'; 
  
  const realCalldata = generateSwapCalldata(amount, fromToken, toToken, userAddress);
  const routerAddress = '0xE3D8bd6Aed4F159bc8000a9cD47CffDb95F96121'; 
  const miniPayLink = `ce://dapp?callback=settley-fx&contract=${routerAddress}&data=${realCalldata}`;
  
  ctx.reply(
    `All ready!\n\n` +
    `To finish, please tap the button below. It will open your phone wallet so you can safely approve the transfer.\n\n` +
    `Remember: I never hold your money. It goes straight from your wallet to the exchange securely.\n\n` +
    `Need help? Just reply to this message and I will guide you step-by-step.`,
    { 
      parse_mode: 'Markdown',
      ...Markup.inlineKeyboard([
        Markup.button.url('Open Wallet', miniPayLink),
        Markup.button.callback('I need help with this', 'need_help')
      ])
    }
  );
});

bot.action('need_help', async (ctx) => {
  ctx.answerCbQuery();
  ctx.reply(
    "No problem at all! Sending money can feel tricky the first time.\n\n" +
    "1. Make sure you have the MiniPay app installed on your phone.\n" +
    "2. Tap the 'Open Wallet' button in my last message.\n" +
    "3. Your wallet will pop up and show you the details. Just tap Approve or Confirm.\n\n" +
    "If it is not working, just tell me what you see on your screen, and we will figure it out together!"
  );
});

bot.action('cancel_swap', async (ctx) => {
  ctx.answerCbQuery('No problem!');
  ctx.reply("No problem at all! Take your time. Just let me know what you would like to do whenever you are ready.");
});

console.log('Settley FX Helper is running...');
bot.launch();

process.once('SIGINT', () => bot.stop('SIGINT'));
process.once('SIGTERM', () => bot.stop('SIGTERM'));