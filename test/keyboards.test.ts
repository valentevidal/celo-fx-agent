import assert from 'node:assert/strict';
import test from 'node:test';
import { CURRENCIES } from '../src/corridors';
import { payoutMethodKeyboard } from '../src/bot/keyboards';

function callbackData(markup: ReturnType<typeof payoutMethodKeyboard>): string[] {
  return (markup.reply_markup.inline_keyboard || [])
    .flat()
    .map((button: any) => button.callback_data);
}

test('payoutMethodKeyboard only shows implemented cashout methods', () => {
  CURRENCIES.TST = { code: 'TST', country: 'Testland', channels: ['MOBILEMONEY', 'AIRTIME', 'CARD'] };

  try {
    assert.deepEqual(callbackData(payoutMethodKeyboard('NGN')), ['payout_bank', 'payout_wallet']);
    assert.deepEqual(callbackData(payoutMethodKeyboard('KES')), ['payout_bank', 'payout_wallet']);
    assert.deepEqual(callbackData(payoutMethodKeyboard('TST')), ['payout_wallet']);
    assert.deepEqual(callbackData(payoutMethodKeyboard()), ['payout_bank', 'payout_wallet']);
  } finally {
    delete CURRENCIES.TST;
  }
});
