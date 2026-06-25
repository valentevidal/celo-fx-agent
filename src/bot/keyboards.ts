import { Markup } from 'telegraf';

/** Initial menu: send vs claim vs supported countries. */
export function onboardingKeyboard() {
  return Markup.inlineKeyboard([
    [Markup.button.callback('Send money', 'role_send')],
    [Markup.button.callback('Claim money', 'role_claim')],
    [Markup.button.callback('See supported countries', 'show_currencies')],
  ]);
}

/** Payout-method picker shown when a receiver claims a funded transfer. */
export function payoutMethodKeyboard(currency?: string) {
  if (!currency) {
    return Markup.inlineKeyboard([
      [
        Markup.button.callback('🏦 Bank account', 'payout_bank'),
        Markup.button.callback('📱 Airtime & data', 'payout_airtime'),
      ],
      [
        Markup.button.callback('💳 Virtual card', 'payout_card'),
        Markup.button.callback('🪙 Crypto wallet', 'payout_wallet'),
      ],
    ]);
  }

  const switchCurrency = (process.env.SWITCH_CURRENCY || 'NGN').toUpperCase();
  const buttons = currency.toUpperCase() === switchCurrency
    ? [
        Markup.button.callback('🏦 Bank account', 'payout_bank'),
        Markup.button.callback('🪙 Crypto wallet', 'payout_wallet'),
      ]
    : [Markup.button.callback('🪙 Crypto wallet', 'payout_wallet')];

  const rows = [];
  for (let i = 0; i < buttons.length; i += 2) {
    rows.push(buttons.slice(i, i + 2));
  }

  return Markup.inlineKeyboard(rows);
}
