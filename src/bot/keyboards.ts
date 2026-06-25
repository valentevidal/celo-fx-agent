import { Markup } from 'telegraf';
import { fetchSwitchCoverage } from '../switch';

/** Initial menu: send vs claim vs supported countries. */
export function onboardingKeyboard() {
  return Markup.inlineKeyboard([
    [Markup.button.callback('Send money', 'role_send')],
    [Markup.button.callback('Claim money', 'role_claim')],
    [Markup.button.callback('See supported countries', 'show_currencies')],
  ]);
}

/** Payout-method picker shown when a receiver claims a funded transfer. */
export async function payoutMethodKeyboard(currency?: string) {
  // If no currency provided, show all options (legacy behavior)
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

  // Fetch live coverage from Switch to see what channels are available for this currency
  const coverage = await fetchSwitchCoverage('offramp').catch(() => []);
  const entry = coverage.find((c) => c.currency === currency.toUpperCase());
  const channels = entry?.channel || [];

  const buttons = [];

  // Only show methods that Switch supports for this currency
  if (channels.includes('BANK')) {
    buttons.push(Markup.button.callback('🏦 Bank account', 'payout_bank'));
  }
  if (channels.includes('MOBILEMONEY')) {
    buttons.push(Markup.button.callback('📱 Airtime & data', 'payout_airtime'));
  }
  if (channels.includes('CARD')) {
    buttons.push(Markup.button.callback('💳 Virtual card', 'payout_card'));
  }
  // Crypto wallet is always available (not Switch-dependent)
  buttons.push(Markup.button.callback('🪙 Crypto wallet', 'payout_wallet'));

  // Arrange in rows of 2
  const rows = [];
  for (let i = 0; i < buttons.length; i += 2) {
    rows.push(buttons.slice(i, i + 2));
  }

  return Markup.inlineKeyboard(rows);
}
