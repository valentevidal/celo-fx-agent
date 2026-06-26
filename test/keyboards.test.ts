import assert from 'node:assert/strict';
import test from 'node:test';
import { __resetSwitchCoverageCacheForTests, __seedSwitchCoverageCacheForTests } from '../src/switch';
import { payoutMethodKeyboard } from '../src/bot/keyboards';

function callbackData(markup: { reply_markup: { inline_keyboard: any[][] } }): string[] {
  return (markup.reply_markup.inline_keyboard || [])
    .flat()
    .map((button: any) => button.callback_data);
}

test('payoutMethodKeyboard shows correct buttons from live coverage', async () => {
  __seedSwitchCoverageCacheForTests([
    { country: 'NG', currency: 'NGN', channel: ['BANK'], onramp: false },
    { country: 'KE', currency: 'KES', channel: ['BANK', 'MOBILEMONEY'], onramp: false },
    { country: 'GH', currency: 'GHS', channel: ['MOBILEMONEY'], onramp: false },
  ]);

  try {
    const ngn = await payoutMethodKeyboard('NGN');
    assert.deepEqual(callbackData(ngn), ['payout_bank', 'payout_wallet']);

    const kes = await payoutMethodKeyboard('KES');
    assert.deepEqual(callbackData(kes), ['payout_bank', 'payout_mobile_money', 'payout_wallet']);

    const ghs = await payoutMethodKeyboard('GHS');
    assert.deepEqual(callbackData(ghs), ['payout_mobile_money', 'payout_wallet']);

    // Unknown currency — Switch has no entry, only wallet shown
    const unknown = await payoutMethodKeyboard('XYZ');
    assert.deepEqual(callbackData(unknown), ['payout_wallet']);

    // No currency — fallback static keyboard (no airtime)
    const fallback = await payoutMethodKeyboard();
    assert.deepEqual(callbackData(fallback), ['payout_bank', 'payout_card', 'payout_wallet']);
  } finally {
    __resetSwitchCoverageCacheForTests();
  }
});
