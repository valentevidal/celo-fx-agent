import { Markup, type Telegraf } from 'telegraf';
import { fmt } from '../format';
import { parseWalletTransferPlan } from '../payout';
import { refundClaimToPayer } from '../recovery';
import {
  getSession, saveSession, getClaim, updateClaimStatus, getSenderClaims,
  type Claim, type ClaimStatus,
} from '../state';
import { payoutMethodKeyboard } from './keyboards';

const SELF_REFUNDABLE_STATUSES: ClaimStatus[] = ['pending', 'funded', 'bridging', 'delivering', 'expired', 'refund_pending'];

function escapeTelegramHtml(value: unknown): string {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

function isSelfRefundable(claim: Claim): boolean {
  return SELF_REFUNDABLE_STATUSES.includes(claim.status) && parseWalletTransferPlan(claim.payoutDetails).length > 0;
}

/**
 * Validate a claim code and present the payout-method picker to the receiver.
 * Reusable for the /claim command, the deep-link button, and raw-code text.
 * Exported because the text router and claim_btn handler both call it.
 */
export async function processClaim(ctx: any, code: string): Promise<void> {
  if (!code || !code.startsWith('STL-')) {
    ctx.reply('Please provide a valid claim code. Example: /claim STL-8F29');
    return;
  }

  let claim = await getClaim(code);
  if (!claim) {
    ctx.reply("❌ Invalid code. Please check with the sender and try again.");
    return;
  }

  // Expiration check
  if (claim.expiresAt < Date.now()) {
    await updateClaimStatus(code, 'expired');
    ctx.reply("❌ This claim code has expired. Please ask the sender to generate a new one.");
    return;
  }

  if (claim.status === 'claimed' || claim.status === 'settled') {
    ctx.reply("❌ This code has already been claimed.");
    return;
  }

  // Stale payout: order was created but USDC was never deposited to the provider.
  // Reset to funded so the receiver can choose a payout method and retry.
  if (claim.status === 'paying' && !claim.payoutDetails?.depositTxHash) {
    await updateClaimStatus(code, 'funded', {
      payoutMethod: undefined,
      payoutDetails: {
        ...(claim.payoutDetails || {}),
        priorStaleRef: claim.payoutDetails?.providerReference || '',
        staleResetAt: new Date().toISOString(),
      },
    });
    claim = (await getClaim(code))!;
    await ctx.reply('⚠️ Your previous payout did not complete. Please choose a payout method to try again.');
  }

  if (claim.status === 'paying') {
    ctx.reply('⏳ This payout is already in progress. Please wait for confirmation.');
    return;
  }

  if (claim.status !== 'funded' && claim.status !== 'delivering') {
    ctx.reply('This claim is not ready for payout yet. Please ask the sender to confirm payment first.');
    return;
  }

  const s = await getSession((ctx as any).chat.id);
  const claimPin = claim.payoutDetails?.claimPin;
  const requiresClaimPin = claim.payoutDetails?.requireClaimPin === 'true';
  if (requiresClaimPin && claimPin && s.verifiedClaimPin !== code) {
    s.stage = 'awaiting_claim_pin';
    s.pendingClaimCode = code;
    await saveSession((ctx as any).chat.id, s);
    ctx.reply(
      'Enter the receiver PIN for this claim. Ask the sender for the PIN if they sent it separately.',
      Markup.inlineKeyboard([
        [Markup.button.callback("I don't have a PIN", 'cancel_claim')],
      ])
    );
    return;
  }

  s.stage = 'awaiting_recipient_claim';
  s.pendingClaimCode = code;
  await saveSession((ctx as any).chat.id, s);

  const estimatedLocal = claim.expectedLocalAmount ?? claim.amountUsd;
  const senderLine = claim.senderName ? `From: ${claim.senderName}\n` : '';

  ctx.reply(
    `🎉 **${fmt(estimatedLocal)} ${claim.currency}** is waiting for you.\n\n` +
      senderLine +
      `How would you like to receive it?`,
    await payoutMethodKeyboard(claim.currency)
  );
}

/** Wire all claim-related commands + actions onto the bot. */
export function registerClaimHandlers(bot: Telegraf): void {
  bot.command('claim', async (ctx) => {
    const args = (ctx.message as any).text.split(' ');
    const code = args[1]?.toUpperCase();
    await processClaim(ctx, code);
  });

  bot.command('mycodes', async (ctx) => {
    const chatId = ctx.chat!.id;
    const codes = await getSenderClaims(chatId);

    if (!codes.length) {
      ctx.reply(
        "You haven't sent any transfers yet.\n\nStart one by telling me who you'd like to send money to."
      );
      return;
    }

    const statusLabel: Record<string, string> = {
      pending: '⏳ Awaiting payment',
      funded: '✅ Ready to claim',
      delivering: '📤 Sent to receiver',
      claimed: '🎯 Claimed',
      paying: '⚙️ Processing payout',
      settled: '✅ Completed',
      expired: '⚠️ Expired',
      refund_pending: '💰 Refund pending',
      refunding: '💰 Refunding',
      refunded: '💰 Refunded',
      bridging: '🌉 Bridging',
    };

    // Separate by status for better UX
    const expiredUnpaid = codes.filter(c => c.status === 'expired' && !c.sourceTxHash);
    const active = codes.filter(c => [
      'pending', 'funded', 'bridging', 'delivering', 'paying', 'refund_pending', 'refunding',
    ].includes(c.status));
    const completed = codes.filter(c => ['claimed', 'settled', 'refunded'].includes(c.status));
    const otherExpired = codes.filter(c => c.status === 'expired' && c.sourceTxHash);
    const categorized = new Set([...active, ...completed, ...expiredUnpaid, ...otherExpired]);
    const uncategorized = codes.filter(c => !categorized.has(c));

    const lines: string[] = [];
    const buttons: any[][] = [];

    const formatClaim = (c: typeof codes[0]) => {
      const recipient = escapeTelegramHtml(c.payoutDetails?.recipientName || 'Unknown recipient');
      const country = escapeTelegramHtml(c.country || '');
      const amount = c.expectedLocalAmount 
        ? `~${fmt(c.expectedLocalAmount)} ${escapeTelegramHtml(c.currency || '')}`.trim()
        : `$${c.amountUsd}`;
      const date = new Date(c.createdAt).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
      const status = escapeTelegramHtml(statusLabel[c.status] || c.status);
      
      return {
        header: `<b>${recipient}</b>${country ? ` · ${country}` : ''}`,
        details: `${amount} · ${status} · ${date}`,
        code: `<code>${escapeTelegramHtml(c.code)}</code>`,
      };
    };

    const appendActions = (c: typeof codes[0]) => {
      buttons.push([
        Markup.button.callback('Copy link', `mycodes_link_${c.code}`),
        Markup.button.callback('Send email', `resend_email_${c.code}`),
      ]);
      if (isSelfRefundable(c)) {
        buttons.push([Markup.button.callback('Refund me', `refund_self_${c.code}`)]);
      }
    };

    if (active.length) {
      lines.push('<b>🔄 Active transfers</b>');
      for (const c of active) {
        const { header, details, code } = formatClaim(c);
        lines.push(`${header}\n${details}\n${code}`);

        appendActions(c);
      }
    }

    if (completed.length) {
      lines.push('\n<b>✅ Completed</b>');
      for (const c of completed) {
        const { header, details, code } = formatClaim(c);
        lines.push(`${header}\n${details}\n${code}`);
      }
    }

    if (expiredUnpaid.length) {
      lines.push('\n<b>⚠️ Expired (payment not received)</b>');
      lines.push('<i>These transfers expired before payment arrived. No charge was made.</i>');
      for (const c of expiredUnpaid) {
        const { header, details, code } = formatClaim(c);
        lines.push(`${header}\n${details}\n${code}`);
      }
    }

    if (otherExpired.length) {
      lines.push('\n<b>⚠️ Other expired</b>');
      for (const c of otherExpired) {
        const { header, details, code } = formatClaim(c);
        lines.push(`${header}\n${details}\n${code}`);
        appendActions(c);
      }
    }

    if (uncategorized.length) {
      lines.push('\n<b>Other transfers</b>');
      for (const c of uncategorized) {
        const { header, details, code } = formatClaim(c);
        lines.push(`${header}\n${details}\n${code}`);
        appendActions(c);
      }
    }

    await ctx.reply(
      lines.join('\n') + (buttons.length ? '\n\nTap below to copy a link, send an email, or request a refund.' : ''),
      buttons.length
        ? { parse_mode: 'HTML', ...Markup.inlineKeyboard(buttons) }
        : { parse_mode: 'HTML' }
    );
  });

  bot.action(/^mycodes_link_(STL-.+)$/, async (ctx) => {
    await ctx.answerCbQuery();
    const code = ctx.match[1];
    const claim = await getClaim(code);
    if (!claim || claim.senderChatId !== ctx.chat!.id) {
      ctx.reply('Claim not found.');
      return;
    }
    const claimLink = claim.paymentLink || `https://t.me/${ctx.botInfo.username}?start=claim_${code}`;
    ctx.reply(
      `Claim link for \`${code}\`:\n\n${claimLink}\n\nShare this with the receiver.`,
      { disable_notification: true }
    );
  });

  bot.action(/^refund_self_(STL-.+)$/, async (ctx) => {
    await ctx.answerCbQuery();
    const code = ctx.match[1];
    const claim = await getClaim(code);
    if (!claim || claim.senderChatId !== ctx.chat!.id) {
      ctx.reply('Claim not found.');
      return;
    }
    if (!isSelfRefundable(claim)) {
      ctx.reply(`\`${code}\` isn't refundable right now (status: ${claim.status}).`);
      return;
    }
    const wallet = claim.payoutDetails?.payer || '';
    const masked = wallet ? `${wallet.slice(0, 6)}…${wallet.slice(-4)}` : 'your wallet';
    ctx.reply(
      `Refund **$${claim.amountUsd}** from \`${code}\` back to ${masked}?\n\nThis can't be undone.`,
      Markup.inlineKeyboard([
        [Markup.button.callback('✅ Yes, refund me', `confirm_refund_self_${code}`)],
        [Markup.button.callback('Cancel', 'restart')],
      ])
    );
  });

  bot.action(/^confirm_refund_self_(STL-.+)$/, async (ctx) => {
    await ctx.answerCbQuery();
    const code = ctx.match[1];
    const claim = await getClaim(code);
    if (!claim || claim.senderChatId !== ctx.chat!.id || !isSelfRefundable(claim)) {
      ctx.reply(`\`${code}\` is no longer refundable.`);
      return;
    }
    try {
      const { txHashes } = await refundClaimToPayer(claim, { source: `sender:${ctx.chat!.id}` });
      ctx.reply(`✅ Refunded. Tx: \`${txHashes[0]?.slice(0, 18)}…\``);
    } catch (e: any) {
      ctx.reply(`⚠️ Refund failed: ${e.message}. It's queued — try again shortly or contact support.`);
    }
  });

  bot.action(/^resend_email_(STL-.+)$/, async (ctx) => {
    await ctx.answerCbQuery();
    const code = ctx.match[1];
    const claim = await getClaim(code);
    if (!claim) {
      ctx.reply('Claim not found. It may have expired.');
      return;
    }
    const s = await getSession(ctx.chat!.id);
    s.pendingClaimCode = code;
    s.stage = 'awaiting_email_input';
    await saveSession(ctx.chat!.id, s);
    ctx.reply(`📧 What email should I resend the claim code \`${code}\` to?`);
  });

  bot.action(/^claim_btn_(.+)/, async (ctx) => {
    await ctx.answerCbQuery();
    const code = ctx.match[1].toUpperCase();
    await processClaim(ctx, code);
  });
}
