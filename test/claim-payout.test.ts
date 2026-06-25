import assert from 'node:assert/strict';
import test, { before } from 'node:test';
import { createCtx, lastReplyText } from './helpers/bot-harness';
import { makeClaim } from './helpers/fake-state';
import { wireBot, type WiredBot } from './helpers/wire-bot';

let wired: WiredBot;

before(async () => {
  wired = await wireBot();
});

test('failed wallet payout returns receiver to payout-method selection', async () => {
  const { store, processClaim, triggerAction, triggerText } = wired;
  store.reset();

  await store.setClaim('STL-RETRY', makeClaim({ code: 'STL-RETRY' }));

  const claimCtx = createCtx({ chatId: 301 });
  await processClaim(claimCtx, 'STL-RETRY');
  assert.match(lastReplyText(claimCtx), /How would you like to receive it/i);

  await triggerAction('payout_wallet', createCtx({ chatId: 301 }));

  const walletCtx = createCtx({
    chatId: 301,
    text: '0x742d35Cc6634C0532925a3b844Bc454e4438f44e',
  });
  await triggerText(walletCtx);

  assert.match(lastReplyText(walletCtx), /didn't go through/i);
  const session = await store.getSession(301);
  assert.equal(session.stage, 'awaiting_recipient_claim');
  assert.equal(session.pendingClaimCode, 'STL-RETRY');
  assert.equal(session.payoutMethod, undefined);

  const claim = await store.getClaim('STL-RETRY');
  assert.equal(claim?.status, 'funded');
});
