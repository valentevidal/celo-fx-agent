import type { Telegraf } from 'telegraf';
import { fmt } from '../format';
import { getClaimByProviderReference, updateClaimStatus } from '../state';

/**
 * Process a Switch payout-provider webhook payload after the HTTP route has
 * verified the HMAC signature and responded 200. Updates the claim status and
 * notifies sender + receiver over Telegram. Extracted from the inline IIFE in
 * the route handler so it's testable and the route stays thin.
 *
 * `bot` is injected so this module doesn't import the singleton directly.
 */
export async function processSwitchWebhook(
  payload: any,
  bot: Telegraf,
): Promise<void> {
  const data: Record<string, unknown> = (payload.data && typeof payload.data === 'object') ? payload.data : payload;
  const reference = (data.reference || data.id || payload.reference) as string | undefined;
  const rawStatus = String(data.status || payload.status || '').toUpperCase();

  if (!reference) {
    console.warn('Switch webhook: missing reference in payload', JSON.stringify(payload).slice(0, 300));
    return;
  }

  console.log(`Switch webhook: ref=${reference} status=${rawStatus}`);

  const claim = await getClaimByProviderReference(reference);
  if (!claim) {
    console.warn(`Switch webhook: no claim found for providerReference=${reference}`);
    return;
  }

  const isCompleted = ['COMPLETED', 'SUCCESS', 'SETTLED', 'PAID'].includes(rawStatus);
  const isFailed = ['FAILED', 'CANCELLED', 'REJECTED', 'EXPIRED'].includes(rawStatus);

  if (isCompleted && claim.status !== 'settled') {
    await updateClaimStatus(claim.code, 'settled', {
      payoutDetails: { ...(claim.payoutDetails || {}), settledAt: new Date().toISOString(), switchStatus: rawStatus },
    });
    console.log(`Switch webhook: settled claim ${claim.code}`);
    const localAmount = claim.expectedLocalAmount ? `${fmt(claim.expectedLocalAmount)} ${claim.currency}` : `$${claim.amountUsd}`;
    try {
      await bot.telegram.sendMessage(
        claim.senderChatId,
        `✅ Done! Your $${claim.amountUsd} transfer has been delivered. The recipient should have their money now.`,
      );
    } catch { /* sender may have blocked the bot */ }
    const receiverChatId = claim.payoutDetails?.receiverChatId ? Number(claim.payoutDetails.receiverChatId) : undefined;
    if (receiverChatId) {
      try {
        await bot.telegram.sendMessage(
          receiverChatId,
          `✅ **Your money is here!**\n\n${localAmount} has been sent to your bank account.\n\nIt may take a few minutes to appear — check your balance shortly.`,
        );
      } catch { /* receiver may have blocked the bot */ }
    }
  } else if (isFailed && (claim.status === 'paying' || claim.status === 'delivering')) {
    await updateClaimStatus(claim.code, 'funded', {
      payoutDetails: {
        ...(claim.payoutDetails || {}),
        switchStatus: rawStatus,
        switchFailedAt: new Date().toISOString(),
        priorStaleRef: claim.payoutDetails?.providerReference || reference,
      },
    });
    console.log(`Switch webhook: payout failed for claim ${claim.code}, reset to funded`);
    try {
      await bot.telegram.sendMessage(
        claim.senderChatId,
        `⚠️ The bank transfer for your $${claim.amountUsd} payment didn't go through. Your recipient can re-enter their bank details to try again.`,
      );
    } catch { /* ignore */ }
    const receiverChatId = claim.payoutDetails?.receiverChatId ? Number(claim.payoutDetails.receiverChatId) : undefined;
    if (receiverChatId) {
      try {
        await bot.telegram.sendMessage(
          receiverChatId,
          `⚠️ Your bank transfer didn't go through this time.\n\nOpen the bot to re-enter your bank details and try again — your money is still safe.`,
        );
      } catch { /* ignore */ }
    }
  }
}
