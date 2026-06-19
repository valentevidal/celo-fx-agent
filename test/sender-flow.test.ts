import assert from 'node:assert/strict';
import test, { before } from 'node:test';
import { createCtx, lastReplyText } from './helpers/bot-harness';
import { wireBot, type WiredBot } from './helpers/wire-bot';

let wired: WiredBot;

before(async () => {
  wired = await wireBot();
});

test('captures transfer intent before sender name prompt', async () => {
  const { store, triggerText } = wired;
  store.reset();

  const ctx = createCtx({ chatId: 201, text: '$50 to Ada in Nigeria' });
  await triggerText(ctx);

  const session = await store.getSession(201);
  assert.equal(session.stage, 'awaiting_sender_name');
  assert.equal(session.pendingIntentData?.amountUsd, 50);
  assert.equal(session.pendingIntentData?.toCurrency, 'NGN');
  assert.equal(session.pendingIntentData?.recipientName, 'Ada');
  // The reply asks for the sender's name, not for the amount/country again —
  // proving the intent was captured and carried forward, not discarded.
  assert.match(lastReplyText(ctx), /what name should the receiver see/i);
});

test('resumes quote flow right after sender name when draft is complete', async () => {
  const { store, triggerText } = wired;
  store.reset();
  await store.saveSession(202, {
    stage: 'awaiting_sender_name',
    pendingIntentData: { amountUsd: 75, toCurrency: 'NGN', recipientName: 'Ada' },
  });

  const ctx = createCtx({ chatId: 202, text: 'John' });
  await triggerText(ctx);

  // Goes straight to the quote summary with the captured amount/recipient —
  // it does not re-ask "who are you sending to, how much, what country".
  const reply = lastReplyText(ctx);
  assert.match(reply, /You send: \$75/);
  assert.match(reply, /To: Ada/);
  assert.doesNotMatch(reply, /how much \(in USD\)/i);

  const session = await store.getSession(202);
  assert.equal(session.stage, 'awaiting_verification');
  assert.equal(session.senderName, 'John');
  assert.equal(session.pendingVerificationData?.amountUsd, 75);
  assert.equal(session.pendingVerificationData?.recipientName, 'Ada');
});
