import { Markup } from 'telegraf';
import { CURRENCIES } from '../corridors';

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

  const channels = CURRENCIES[currency.toUpperCase()]?.channels || [];
  const buttons = [
    ...(channels.includes('BANK') ? [Markup.button.callback('🏦 Bank account', 'payout_bank')] : []),
    ...(channels.includes('MOBILEMONEY') || channels.includes('AIRTIME')
      ? [Markup.button.callback('📱 Airtime & data', 'payout_airtime')]
      : []),
    ...(channels.includes('CARD') ? [Markup.button.callback('💳 Virtual card', 'payout_card')] : []),
    Markup.button.callback('🪙 Crypto wallet', 'payout_wallet'),
  ];

  const rows = [];
  for (let i = 0; i < buttons.length; i += 2) {
    rows.push(buttons.slice(i, i + 2));
  }

  return Markup.inlineKeyboard(rows);
}
