import { Markup, type Telegraf } from 'telegraf';
import { chainLabel, type ChainId } from '../chains';
import { txExplorerUrl, fmt } from '../format';
import { estimateUsdToCurrency } from '../fx';
import { CURRENCIES, minPayoutUsd } from '../corridors';
import { transferDetailsReply } from '../llm';
import { paymentScanPayoutDetails, scanForPaymentClaim } from '../payment-scan';
import { paymentUrl, createPaymentReference } from '../http-helpers';
import { getDirectPaymentAsset } from '../settlement-asset';
import { showTransferForm } from './transfer-form';
import {
  parseWalletTransferPlan, executeWalletRefundPlan,
  parseCompletedRefundSourceTxHashes, pendingRefundTransfers,
} from '../payout';
import {
  getSession, saveSession, deleteSession, getClaim, setClaim, generateClaimCode,
  updateClaimStatus, markClaimFundedFromPending, getClaimBySourceTxHash, matchDeposit,
  getSenderKyc, saveSenderKyc, getComplianceProfile, saveComplianceProfile,
  type Claim, type Session,
} from '../state';

/** Crypto transfers above this USD amount require identity verification before payment. */
export const KYC_THRESHOLD_USD = Number(process.env.KYC_THRESHOLD_USD || '200');

/**
 * Quote a USD→currency transfer and present the confirm/change summary to the
 * sender. Exported because the text router and alt_currency handler both call it.
 */
export async function processQuote(ctx: any, amount: number, code: string, recipientName: string): Promise<void> {
  const s = await getSession(ctx.chat!.id);
  const currency = CURRENCIES[code];

  if (!currency) {
    s.stage = 'idle';
    await saveSession(ctx.chat!.id, s);
    ctx.reply(`I can't send to ${code} just yet — let's pick from the live list instead.`);
    await showTransferForm(ctx, { amountUsd: amount, recipientName });
    return;
  }

  const minUsd = minPayoutUsd(code);
  if (amount < minUsd) {
    ctx.reply(`The minimum transfer to ${currency.country} (${code}) is $${minUsd}. Please enter at least $${minUsd}.`);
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

/** Convert a funded PAY- payment into an STL- claim code the receiver can use. */
export async function generateClaimFromFundedPayment(ctx: any, paymentClaim: Claim | undefined): Promise<void> {
  if (!paymentClaim || !paymentClaim.code.startsWith('PAY-') || paymentClaim.status !== 'funded') {
    ctx.reply('This payment is not ready for claim-code generation.');
    return;
  }

  const existingGeneratedCode = paymentClaim.payoutDetails?.generatedClaimCode;
  if (existingGeneratedCode) {
    const existingPin = paymentClaim.payoutDetails?.generatedClaimPin;
    const showExistingPin = paymentClaim.payoutDetails?.requireClaimPin === 'true' && existingPin;
    ctx.reply(
      `This payment already has a claim code:\n\n` +
        `\`${existingGeneratedCode}\`\n` +
        (showExistingPin ? `Receiver PIN: \`${existingPin}\`\n\n` : '\n') +
        `Share it with the receiver so they can choose bank or wallet payout.`
    );
    return;
  }

  const claimCode = await generateClaimCode();
  const requiresClaimPin = paymentClaim.payoutDetails?.requireClaimPin === 'true';
  const claimPin = requiresClaimPin ? paymentClaim.payoutDetails?.claimPin : undefined;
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
      ...(claimPin ? { generatedClaimPin: claimPin } : {}),
      generatedAt: new Date().toISOString(),
    },
  });

  ctx.reply(
    `Claim code generated.\n\n` +
      `Code: \`${claimCode}\`\n` +
      (claimPin ? `Receiver PIN: \`${claimPin}\`\n\n` : '\n') +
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

/**
 * Create the payment reference/link and the pending claim, then prompt the
 * sender to pay. Split out from the confirm_payment action so the KYC name/ID
 * capture flow (text-router.ts) can call back into it once verification
 * completes, without duplicating the payment-creation logic.
 */
export async function finalizeConfirmedPayment(
  ctx: any,
  s: Session,
  verified: NonNullable<Session['pendingVerificationData']>,
  recipientName: string,
): Promise<void> {
  const PAY_API_BASE_URL = process.env.PAY_API_BASE_URL || '';

  // Transition to payment phase. No claim code exists yet.
  const paymentReference = createPaymentReference();
  const data = { ...verified, recipientName, paymentReference };
  s.stage = 'awaiting_payment';
  s.pendingVerificationData = undefined;
  s.pendingPaymentData = data;
  await saveSession(ctx.chat!.id, s);

  const paymentLink = paymentUrl(paymentReference, data.amountUsd, {
    apiBase: PAY_API_BASE_URL,
    botUsername: ctx.botInfo.username,
  });
  const settlementAsset = getDirectPaymentAsset();
  const now = Date.now();
  await setClaim(paymentReference, {
    id: paymentReference,
    code: paymentReference,
    senderChatId: ctx.chat!.id,
    senderName: data.senderName || s.senderName,
    amountUsd: data.amountUsd,
    sourceChain: settlementAsset.chain,
    sourceToken: settlementAsset.token,
    sourceTxHash: '',
    currency: data.toCurrency,
    country: data.country,
    expectedLocalAmount: data.expectedOut,
    rate: data.rate,
    status: 'pending',
    paymentLink,
    createdAt: now,
    expiresAt: now + 5 * 60 * 1000,
    payoutDetails: {
      recipientName: data.recipientName,
    },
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
}

/** Wire the quote/payment/delivery/recovery actions onto the bot. */
export function registerPaymentFlowHandlers(bot: Telegraf): void {
  const PAY_API_BASE_URL = process.env.PAY_API_BASE_URL || '';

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
    const recipientName = verified.recipientName;

    // Over-threshold transfers need identity verification before payment.
    // We have two flows:
    // 1. Compliance flow (full screening with OpenSanctions) - for new senders
    // 2. KYC flow (simpler identity capture) - for senders who already have KYC from before
    //
    // Priority:
    // - If sender has KYC captured, skip both compliance and KYC flows, go to payment
    // - If sender has an approved compliance profile, skip compliance but check KYC
    // - If sender has a pending/blocked/rejected compliance profile, handle accordingly
    // - If sender has no compliance profile and no KYC, start compliance flow
    if (verified.amountUsd > KYC_THRESHOLD_USD) {
      // First check if sender already has KYC captured (from a prior transfer)
      const kyc = await getSenderKyc(ctx.chat!.id);
      if (kyc) {
        // Already have KYC - skip both flows and go to payment
        await finalizeConfirmedPayment(ctx, s, verified, recipientName);
        return;
      }

      // No KYC yet - check compliance profile
      const compliance = await getComplianceProfile(ctx.chat!.id);
      if (compliance) {
        if (compliance.status === 'blocked') {
          ctx.reply('We cannot continue with this transfer because your identity review is blocked.');
          return;
        }
        if (compliance.status === 'pending_review') {
          ctx.reply('Your identity review is still pending. We will unlock the payment link once review is approved.');
          return;
        }
        if (compliance.status === 'rejected') {
          ctx.reply('Your identity review was rejected. Please contact support for assistance.');
          return;
        }
        // status === 'approved' - fall through to KYC check
      } else {
        // No compliance profile yet - start the compliance identity capture flow
        s.stage = 'awaiting_compliance_name';
        s.pendingComplianceData = {};
        await saveSession(ctx.chat!.id, s);
        ctx.reply(
          `Since this transfer is over $${KYC_THRESHOLD_USD}, we need to verify the sender identity first.\\n\\n` +
          `We'll ask for the sender full legal name, date of birth, country of residence, and ID number. ` +
          `Then we'll OCR a government ID photo and screen against sanctions lists.\\n\\n` +
          `What's the sender full legal name?`
        );
        return;
      }
    }

    // Crypto-funded transfers above the KYC threshold need identity capture
    // (full name + ID number) before we hand the sender a payment link.
    // Skip if this sender has already completed it on a prior transfer.
    if (verified.amountUsd > KYC_THRESHOLD_USD) {
      const kyc = await getSenderKyc(ctx.chat!.id);
      if (!kyc) {
        s.stage = 'awaiting_kyc_name';
        await saveSession(ctx.chat!.id, s);
        ctx.reply(
          `Since this transfer is over $${KYC_THRESHOLD_USD} and funded with crypto, we need a quick identity check first.\\n\\n` +
          `We'll ask for your full name, ID number, a photo of that ID, your phone number, and email. ` +
          `It's stored encrypted and used only to verify your identity and stay compliant — you can request deletion anytime with /forgetme.\\n\\n` +
          `What's your full legal name?`
        );
        return;
      }
    }

    await finalizeConfirmedPayment(ctx, s, verified, recipientName);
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
    s.pendingKycData = undefined;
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
      const paymentScan = pendingPaymentClaim
        ? await scanForPaymentClaim(pendingPaymentClaim, {
          preferredChain: s.selectedChain,
          expectedPayer: pendingPaymentClaim.payoutDetails?.payer,
        })
        : undefined;
      const scan = paymentScan?.scan;
      if (!scan) {
        ctx.reply('Payment reference was not found. Please start a new transfer.');
        return;
      }
      if (paymentScan?.blockedReason) {
        await updateClaimStatus(paymentReference, 'pending', {
          payoutDetails: {
            ...(pendingPaymentClaim?.payoutDetails || {}),
            ...paymentScanPayoutDetails(paymentScan),
            sweepReviewAt: new Date().toISOString(),
          },
        });
        ctx.reply(
          `We found your payment, but it is not ready for payout yet.\n\n` +
          `The funds are in the payment vault and need operator review before a claim code can be issued.`
        );
        return;
      }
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
            ...(paymentScan ? paymentScanPayoutDetails(paymentScan) : {}),
          },
        );
        if (funded) {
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
}
