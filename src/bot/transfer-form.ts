import { Markup } from 'telegraf';
import { CURRENCIES } from '../corridors';
import type { SendIntentDraft } from '../llm';

/**
 * Inline transfer form.
 *
 * Previously this rendered an SVG card and sent it as a document/photo — but
 * Telegram cannot render SVG (it shows a blank file icon), so the form was
 * invisible to users. The interactive inline keyboard already carried every
 * field, so the image was redundant decoration. The form is now a short text
 * summary + the keyboard: renders everywhere, no image generation, faster.
 */

/** Human-readable summary of the current transfer draft. */
export function renderTransferFormText(draft: SendIntentDraft): string {
  const countryLabel = draft.toCurrency
    ? CURRENCIES[draft.toCurrency.toUpperCase()]?.country || 'Select country'
    : 'Select a country';
  const amountLabel = draft.amountUsd ? `$${draft.amountUsd}` : '—';
  const recipientLabel = draft.recipientName || '—';

  return (
    '✈️ *New Transfer*\n\n' +
    `🌍 To: *${countryLabel}*\n` +
    `💵 Amount: *${amountLabel}*\n` +
    `👤 Recipient: *${recipientLabel}*\n\n` +
    'Tap a field below to fill it in.'
  );
}

/** Inline keyboard with one button per field + a submit button when complete. */
export function transferFormKeyboard(draft: SendIntentDraft) {
  const countryLabel = draft.toCurrency
    ? CURRENCIES[draft.toCurrency.toUpperCase()]?.country || 'Select country'
    : 'Select country';
  const amountLabel = draft.amountUsd ? `$${draft.amountUsd}` : 'Enter amount';
  const recipientLabel = draft.recipientName || 'Enter name';

  const isComplete = draft.amountUsd && draft.toCurrency && draft.recipientName;

  return Markup.inlineKeyboard([
    [Markup.button.callback(`🌍 To: ${countryLabel}`, 'form_country')],
    [Markup.button.callback(`💵 Amount: ${amountLabel}`, 'form_amount')],
    [Markup.button.callback(`👤 Recipient: ${recipientLabel}`, 'form_recipient')],
    ...(isComplete ? [[Markup.button.callback('✓ Send Transfer', 'form_submit')]] : []),
  ]);
}

/** Send a fresh transfer form (text + keyboard) to the chat. */
export async function showTransferForm(ctx: any, draft: SendIntentDraft = {}): Promise<void> {
  await ctx.reply(renderTransferFormText(draft), {
    parse_mode: 'Markdown',
    ...transferFormKeyboard(draft),
  });
}

/** Update the existing form message in place; fall back to a new message. */
export async function updateTransferForm(ctx: any, draft: SendIntentDraft): Promise<void> {
  try {
    await ctx.editMessageText(renderTransferFormText(draft), {
      parse_mode: 'Markdown',
      ...transferFormKeyboard(draft),
    });
  } catch {
    // editMessageText fails if the message is too old or already edited —
    // send a fresh form instead.
    await showTransferForm(ctx, draft);
  }
}
