import { Telegraf, Markup } from 'telegraf';
import * as dotenv from 'dotenv';
import { formatUnits } from 'viem';
import { CURRENCIES, supportedCurrencyList } from './corridors';
import {
  cleanName, extractIntent, mergeIntentDraft, composeMissingDetailsPrompt,
  senderNameReply, transferDetailsReply,
  type SendIntentDraft,
} from './llm';
import { ALL_CHAINS, chainLabel, type ChainId } from './chains';
import { fmt, txExplorerUrl } from './format';
import { estimateUsdToCurrency } from './fx';
import { sendEmail, buildClaimEmail } from './email';
import { paymentUrl, createPaymentReference } from './http-helpers';
import { processSwitchWebhook } from './http/switch-webhook';
import { handlePublicRoute } from './http/public-routes';
import { handleAdminRoute } from './http/admin-routes';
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
import { type AdminEscrowBalance } from './admin';
import {
  refundClaimToPayer, refundDepositToSender, issueClaimFromDeposit,
  findUnmatchedDeposit,
} from './recovery';
import {
  getSession, deleteSession, saveSession, setClaim, getClaim, generateClaimCode,
  updateClaimStatus, getPendingClaims, getAllClaims, getClaimBySourceTxHash,
  markClaimFundedFromPending, lockClaimForPayout, getSenderClaims,
  getExpiredUnmatchedClaims, reviveExpiredToFunded, getUnmatchedDeposits, matchDeposit,
  type Claim, type PayoutMethod, type ClaimStatus
} from './state';
import { config, ERC20_BALANCE_ABI } from './config';
import { startServer } from './server';
import { onboardingKeyboard, payoutMethodKeyboard } from './bot/keyboards';
import { showTransferForm, updateTransferForm } from './bot/transfer-form';
import { processClaim, registerClaimHandlers } from './bot/claim';
import { registerPayoutHandlers } from './bot/payout';
import { registerTextRouter } from './bot/text-router';
import { processQuote, registerPaymentFlowHandlers } from './bot/payment-flow';

dotenv.config();

// Destructure for readable call sites (these are read once at startup).
const {
  TELEGRAM_BOT_TOKEN, MAX_USD, PAY_API_BASE_URL,
  SWITCH_PAYOUT_CURRENCY,
} = config;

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

// Claim handlers (command, mycodes, refund, resend, claim button) — see src/bot/claim.ts
registerClaimHandlers(bot);

// Payout handlers (method selection + bank payout confirmation) — see src/bot/payout.ts
registerPayoutHandlers(bot);
// Text router (the main bot.on('text') state machine) — see src/bot/text-router.ts
// Registered below, after processQuote is defined (it's passed as a dep).

// ---- Reusable Quote & Verification Logic ------------------------------------

// Payment flow (quote, confirm, change, delivery, check, recover/refund) — see src/bot/payment-flow.ts
registerPaymentFlowHandlers(bot);
// Text router depends on processClaim + processQuote (both now in modules).
registerTextRouter(bot, { processClaim, processQuote });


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
// HTTP server (Fly.io webhook + API) — see src/server.ts
// ---------------------------------------------------------------------------

startServer(bot, { fetchAdminEscrowBalances, getBotUsername });
