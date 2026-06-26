import { Telegraf, Markup } from 'telegraf';
import * as dotenv from 'dotenv';
import { formatUnits } from 'viem';
import { ALL_CHAINS, chainLabel } from './chains';
import { reconcileDeposits } from './scanner';
import { paymentScanPayoutDetails, scanForPaymentClaim } from './payment-scan';
import { executeEscrowTransferTo } from './payout';
import { type AdminEscrowBalance } from './admin';
import {
  getClaim, updateClaimStatus, getPendingClaims,
  markClaimFundedFromPending, getExpiredUnmatchedClaims, reviveExpiredToFunded,
  matchDeposit, type Claim,
} from './state';
import { config, ERC20_BALANCE_ABI } from './config';
import { refreshCurrencies } from './corridors';
import { startServer } from './server';
import { processClaim, registerClaimHandlers } from './bot/claim';
import { registerPayoutHandlers } from './bot/payout';
import { registerTextRouter } from './bot/text-router';
import { processQuote, registerPaymentFlowHandlers } from './bot/payment-flow';
import { registerOnboardingHandlers } from './bot/onboarding';

dotenv.config();

const { TELEGRAM_BOT_TOKEN } = config;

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

// Onboarding (start, cancel, help, role selection, inline transfer form) — see src/bot/onboarding.ts
registerOnboardingHandlers(bot, { processQuote });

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
      const paymentScan = await scanForPaymentClaim(claim);
      const scan = paymentScan.scan;
      const match = scan.match;
      if (paymentScan.blockedReason) {
        await updateClaimStatus(claim.code, 'pending', {
          payoutDetails: {
            ...(claim.payoutDetails || {}),
            ...paymentScanPayoutDetails(paymentScan),
            sweepReviewAt: new Date().toISOString(),
          },
        });
        continue;
      }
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
          ...paymentScanPayoutDetails(paymentScan),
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
      const paymentScan = await scanForPaymentClaim(claim);
      const scan = paymentScan.scan;
      const match = scan.match;
      if (paymentScan.blockedReason) {
        await updateClaimStatus(claim.code, 'expired', {
          payoutDetails: {
            ...(claim.payoutDetails || {}),
            ...paymentScanPayoutDetails(paymentScan),
            sweepReviewAt: new Date().toISOString(),
          },
        });
        continue;
      }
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
          ...paymentScanPayoutDetails(paymentScan),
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

// Refresh the live country/currency picker from Switch's real offramp coverage
// at start only — refreshes afterward run hourly in the background and never
// block a request.
(async () => {
  await refreshCurrencies().catch((error) => console.error('Initial currency refresh failed:', error));
  startServer(bot, {
    fetchAdminEscrowBalances,
    getBotUsername,
    botNotifySender: async (chatId, code, claimLink, amountUsd, chain) => {
      await bot.telegram.sendMessage(
        chatId,
        `✅ Your payment has been received and a claim code has been issued by our team.\n\n` +
        `Amount: $${amountUsd} on ${chain}\n` +
        `Claim code: \`${code}\`\n\n` +
        `Share this link with the recipient so they can choose where it lands:`,
        {
          parse_mode: 'Markdown',
          reply_markup: {
            inline_keyboard: [[{ text: '🔗 Claim link', url: claimLink }]],
          },
        },
      );
    },
  });
  setInterval(() => {
    refreshCurrencies().catch((error) => console.error('Currency refresh failed:', error));
  }, 60 * 60 * 1000);
})();
