import { Markup, type Telegraf } from 'telegraf';
import { fmt } from '../format';
import { type ChainId } from '../chains';
import {
  bankPayoutExample, initiateSwitchBankPayout, initiateSwitchMobileMoneyPayout,
  type ParsedBankDetails, type ParsedMobileMoneyDetails, type SwitchPayoutOrder,
} from '../switch';
import { executeEscrowTransferTo } from '../payout';
import {
  getSession, saveSession, getClaim, updateClaimStatus, lockClaimForPayout,
  type PayoutMethod,
} from '../state';

/** Map raw Switch bank-payout errors to user-friendly messages. */
function toFriendlyBankError(error: unknown): string {
  const msg = error instanceof Error ? error.message.toLowerCase() : '';
  if (msg.includes('insufficient funds') || msg.includes('exceeds balance') || msg.includes('escrow wallet')) {
    return 'The bank payout was created, but our payout wallet could not send the partner deposit. Your money is still safe — try again shortly or choose another payout method.';
  }
  if (msg.includes('account') && (msg.includes('not found') || msg.includes('invalid') || msg.includes('mismatch'))) {
    return "We couldn't find that account. Please check the account number and bank name.";
  }
  if (msg.includes('bank') && (msg.includes('unsupported') || msg.includes('unknown'))) {
    return "That bank isn't supported yet. Try entering the bank code directly, or choose a different payout method.";
  }
  if ((msg.includes('country') || msg.includes('currency') || msg.includes('corridor')) && (msg.includes('unsupported') || msg.includes('not supported') || msg.includes('invalid'))) {
    return "Bank payout isn't available for this currency yet. Please choose another payout method.";
  }
  if (msg.includes('timeout') || msg.includes('network') || msg.includes('failed to fetch')) {
    return "We couldn't reach the bank network right now. Please try again in a moment.";
  }
  return "Something went wrong with the bank transfer. Please check your details and try again.";
}

function bankPayoutDetails(
  parsedDetails: ParsedBankDetails,
  payoutOrder: SwitchPayoutOrder,
  receiverChatId: number,
  depositTxHash?: string,
): Record<string, string> {
  return {
    ...(parsedDetails as unknown as Record<string, string>),
    provider: payoutOrder.provider,
    providerStatus: payoutOrder.status,
    providerReference: payoutOrder.reference || '',
    depositAddress: payoutOrder.depositAddress || '',
    depositAmount: payoutOrder.depositAmount || '',
    depositAsset: payoutOrder.depositAsset || '',
    receiverChatId: String(receiverChatId),
    ...(depositTxHash ? { depositTxHash } : {}),
  };
}

/** Wire the payout-method selection + bank-payout confirmation handlers. */
export function registerPayoutHandlers(bot: Telegraf): void {
  function payoutHandler(method: PayoutMethod, prompt: string) {
    return async (ctx: any) => {
      await ctx.answerCbQuery();
      const s = await getSession(ctx.chat!.id);

      if (!s.pendingClaimCode) {
        ctx.reply('Please start a claim with /claim <CODE> first.');
        return;
      }

      s.payoutMethod = method;
      s.stage = 'awaiting_payout_details';
      await saveSession(ctx.chat!.id, s);
      ctx.reply(prompt);
    };
  }

  bot.action('payout_bank', async (ctx) => {
    await ctx.answerCbQuery();
    const s = await getSession(ctx.chat!.id);

    if (!s.pendingClaimCode) {
      ctx.reply('Please start a claim with /claim <CODE> first.');
      return;
    }

    const claim = await getClaim(s.pendingClaimCode);

    s.payoutMethod = 'bank';
    s.stage = 'awaiting_payout_details';
    await saveSession(ctx.chat!.id, s);
    ctx.reply(`Enter your bank name and account number.\n\nExample: \`${bankPayoutExample(claim?.currency || '')}\`\n\nWe'll look up your account name automatically.`);
  });
  bot.action('payout_mobile_money', payoutHandler('mobile_money', 'Enter the mobile money phone number to send to.\nExample: +254 712 345 678'));
  bot.action('payout_card', payoutHandler('card', 'A virtual Visa card will be generated for you. Type "ok" to confirm.'));
  bot.action('payout_wallet', payoutHandler('wallet', 'Paste your EVM wallet address (starts with 0x). No gas needed — we send directly to you.'));

  bot.action('confirm_bank_payout', async (ctx) => {
    await ctx.answerCbQuery();
    const s = await getSession(ctx.chat!.id);

    if (!s.pendingClaimCode || !s.pendingBankDetails) {
      ctx.reply('Session expired. Please start over with /claim <CODE>.');
      return;
    }

    const claim = await getClaim(s.pendingClaimCode);
    if (!claim) {
      ctx.reply('Session expired. Please start over with /claim <CODE>.');
      s.stage = 'idle';
      await saveSession(ctx.chat!.id, s);
      return;
    }

    if (claim.expiresAt < Date.now()) {
      await updateClaimStatus(s.pendingClaimCode, 'expired');
      ctx.reply('❌ This claim has expired. Please ask the sender to generate a new one.');
      s.stage = 'idle';
      s.pendingClaimCode = undefined;
      s.pendingBankDetails = undefined;
      await saveSession(ctx.chat!.id, s);
      return;
    }

    const parsedDetails = s.pendingBankDetails as ParsedBankDetails;

    const bankLocked = await lockClaimForPayout(s.pendingClaimCode, 'bank', {
      ...(parsedDetails as unknown as Record<string, string>),
      lockedAt: new Date().toISOString(),
    });
    if (!bankLocked) {
      const latest = await getClaim(s.pendingClaimCode);
      if (latest?.status === 'paying' || latest?.status === 'settled') {
        ctx.reply('⏳ This payout is already in progress. Please wait for confirmation.');
      } else {
        ctx.reply('This claim is no longer available for payout. Please restart.');
        s.stage = 'idle';
        s.pendingClaimCode = undefined;
        s.pendingBankDetails = undefined;
        s.payoutMethod = undefined;
        await saveSession(ctx.chat!.id, s);
      }
      return;
    }

    await ctx.reply('Processing your bank transfer...');
    await ctx.sendChatAction('typing');

    let payoutOrder: SwitchPayoutOrder | undefined;
    try {
      payoutOrder = await initiateSwitchBankPayout(claim, parsedDetails);

      if (!payoutOrder.depositAddress) {
        throw new Error('Bank payout service did not respond correctly. Please try again.');
      }

      const depositDisplayAmount = payoutOrder.depositAmount ?? String(claim.amountUsd);
      console.log(`Switch deposit: ${depositDisplayAmount} ${payoutOrder.depositToken} on ${payoutOrder.depositChain} → ${payoutOrder.depositAddress}`);
      await updateClaimStatus(s.pendingClaimCode, 'paying', {
        payoutDetails: bankPayoutDetails(parsedDetails, payoutOrder, ctx.chat!.id),
      });

      const depositResult = await executeEscrowTransferTo(
        payoutOrder.depositChain as ChainId,
        payoutOrder.depositToken,
        payoutOrder.depositAddress as `0x${string}`,
        depositDisplayAmount,
      );
      const depositTxHash = depositResult.txHash;

      await updateClaimStatus(s.pendingClaimCode, 'paying', {
        payoutDetails: bankPayoutDetails(parsedDetails, payoutOrder, ctx.chat!.id, depositTxHash),
      });

      s.stage = 'idle';
      s.pendingClaimCode = undefined;
      s.pendingBankDetails = undefined;
      s.payoutMethod = undefined;
      await saveSession(ctx.chat!.id, s);

      ctx.reply(
        `✅ **Transfer on its way.**\n\n` +
        `${fmt(claim.expectedLocalAmount ?? claim.amountUsd)} ${claim.currency} to ${parsedDetails.accountName} · ${parsedDetails.bank} · ****${parsedDetails.accountNumber.slice(-4)}\n\n` +
        `Funds usually arrive within a few minutes.`
      );
    } catch (error) {
      const claimCode = s.pendingClaimCode;
      if (claimCode) {
        await updateClaimStatus(claimCode, 'funded', payoutOrder ? {
          payoutDetails: {
            ...bankPayoutDetails(parsedDetails, payoutOrder, ctx.chat!.id),
            partnerDepositFailedAt: new Date().toISOString(),
          },
        } : {});
      }
      s.stage = claimCode ? 'awaiting_recipient_claim' : 'idle';
      s.pendingClaimCode = claimCode;
      s.pendingBankDetails = undefined;
      s.payoutMethod = undefined;
      await saveSession(ctx.chat!.id, s);
      console.error('Bank payout failed:', error);
      ctx.reply(
        `Something went wrong.\n\n${toFriendlyBankError(error)}`,
        Markup.inlineKeyboard([
          [Markup.button.callback('Try again', 'payout_bank')],
          [Markup.button.callback('Cancel', 'restart')],
        ])
      );
    }
  });

  bot.action('confirm_mobile_money_payout', async (ctx) => {
    await ctx.answerCbQuery();
    const s = await getSession(ctx.chat!.id);

    if (!s.pendingClaimCode || !s.pendingMobileMoneyDetails) {
      ctx.reply('Session expired. Please start over with /claim <CODE>.');
      return;
    }

    const claim = await getClaim(s.pendingClaimCode);
    if (!claim) {
      ctx.reply('Session expired. Please start over with /claim <CODE>.');
      s.stage = 'idle';
      await saveSession(ctx.chat!.id, s);
      return;
    }

    if (claim.expiresAt < Date.now()) {
      await updateClaimStatus(s.pendingClaimCode, 'expired');
      ctx.reply('❌ This claim has expired. Please ask the sender to generate a new one.');
      s.stage = 'idle';
      s.pendingClaimCode = undefined;
      s.pendingMobileMoneyDetails = undefined;
      await saveSession(ctx.chat!.id, s);
      return;
    }

    const parsedDetails = s.pendingMobileMoneyDetails as ParsedMobileMoneyDetails;

    const locked = await lockClaimForPayout(s.pendingClaimCode, 'mobile_money', {
      ...(parsedDetails as unknown as Record<string, string>),
      lockedAt: new Date().toISOString(),
    });
    if (!locked) {
      const latest = await getClaim(s.pendingClaimCode);
      if (latest?.status === 'paying' || latest?.status === 'settled') {
        ctx.reply('⏳ This payout is already in progress. Please wait for confirmation.');
      } else {
        ctx.reply('This claim is no longer available for payout. Please restart.');
        s.stage = 'idle';
        s.pendingClaimCode = undefined;
        s.pendingMobileMoneyDetails = undefined;
        s.payoutMethod = undefined;
        await saveSession(ctx.chat!.id, s);
      }
      return;
    }

    await ctx.reply('Processing your mobile money transfer...');
    await ctx.sendChatAction('typing');

    let payoutOrder: SwitchPayoutOrder | undefined;
    try {
      payoutOrder = await initiateSwitchMobileMoneyPayout(claim, parsedDetails);

      if (!payoutOrder.depositAddress) {
        throw new Error('Mobile money payout service did not respond correctly. Please try again.');
      }

      const depositDisplayAmount = payoutOrder.depositAmount ?? String(claim.amountUsd);
      await updateClaimStatus(s.pendingClaimCode, 'paying', {
        payoutDetails: {
          ...(parsedDetails as unknown as Record<string, string>),
          provider: payoutOrder.provider,
          providerStatus: payoutOrder.status,
          providerReference: payoutOrder.reference || '',
          depositAddress: payoutOrder.depositAddress || '',
          depositAmount: payoutOrder.depositAmount || '',
          depositAsset: payoutOrder.depositAsset || '',
          receiverChatId: String(ctx.chat!.id),
        },
      });

      const depositResult = await executeEscrowTransferTo(
        payoutOrder.depositChain as ChainId,
        payoutOrder.depositToken,
        payoutOrder.depositAddress as `0x${string}`,
        depositDisplayAmount,
      );

      await updateClaimStatus(s.pendingClaimCode, 'paying', {
        payoutDetails: {
          ...(parsedDetails as unknown as Record<string, string>),
          provider: payoutOrder.provider,
          providerStatus: payoutOrder.status,
          providerReference: payoutOrder.reference || '',
          depositAddress: payoutOrder.depositAddress || '',
          depositAmount: payoutOrder.depositAmount || '',
          depositAsset: payoutOrder.depositAsset || '',
          receiverChatId: String(ctx.chat!.id),
          depositTxHash: depositResult.txHash,
        },
      });

      s.stage = 'idle';
      s.pendingClaimCode = undefined;
      s.pendingMobileMoneyDetails = undefined;
      s.payoutMethod = undefined;
      await saveSession(ctx.chat!.id, s);

      ctx.reply(
        `✅ **Transfer on its way.**\n\n` +
        `${fmt(claim.expectedLocalAmount ?? claim.amountUsd)} ${claim.currency} to ${parsedDetails.phoneNumber}\n\n` +
        `Funds usually arrive within a few minutes.`
      );
    } catch (error) {
      const claimCode = s.pendingClaimCode;
      if (claimCode) {
        await updateClaimStatus(claimCode, 'funded', {});
      }
      s.stage = claimCode ? 'awaiting_recipient_claim' : 'idle';
      s.pendingClaimCode = claimCode;
      s.pendingMobileMoneyDetails = undefined;
      s.payoutMethod = undefined;
      await saveSession(ctx.chat!.id, s);
      console.error('Mobile money payout failed:', error);
      ctx.reply(
        `Something went wrong with the mobile money transfer. Your money is safe — try again or choose another payout method.`,
        Markup.inlineKeyboard([
          [Markup.button.callback('Try again', 'payout_mobile_money')],
          [Markup.button.callback('Cancel', 'restart')],
        ])
      );
    }
  });

  bot.action('reenter_bank_details', async (ctx) => {
    await ctx.answerCbQuery();
    const s = await getSession(ctx.chat!.id);
    s.pendingBankDetails = undefined;
    s.stage = 'awaiting_payout_details';
    await saveSession(ctx.chat!.id, s);
    const claim = s.pendingClaimCode ? await getClaim(s.pendingClaimCode) : undefined;
    ctx.reply(
      `No problem — please enter your bank name and account number.\n\nExample: \`${bankPayoutExample(claim?.currency || '')}\``
    );
  });
}
