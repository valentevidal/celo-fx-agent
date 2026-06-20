import assert from 'node:assert/strict';
import test, { before } from 'node:test';
import { createCtx, lastReplyText } from './helpers/bot-harness';
import { wireBot, type WiredBot } from './helpers/wire-bot';

let wired: WiredBot;
let savedThreshold: string | undefined;
let savedEnforcement: string | undefined;

before(async () => {
  wired = await wireBot();
  savedThreshold = process.env.COMPLIANCE_THRESHOLD_USD;
  savedEnforcement = process.env.COMPLIANCE_ENFORCEMENT;
  process.env.COMPLIANCE_THRESHOLD_USD = '300';
});

test.after(() => {
  if (savedThreshold === undefined) delete process.env.COMPLIANCE_THRESHOLD_USD;
  else process.env.COMPLIANCE_THRESHOLD_USD = savedThreshold;
  if (savedEnforcement === undefined) delete process.env.COMPLIANCE_ENFORCEMENT;
  else process.env.COMPLIANCE_ENFORCEMENT = savedEnforcement;
});

test('blocks an unverified sender above the threshold in "block" mode and queues manual review', async () => {
  const { store, complianceStore, processQuote, triggerAction } = wired;
  store.reset();
  complianceStore.reset();
  process.env.COMPLIANCE_ENFORCEMENT = 'block';

  await store.saveSession(500, { stage: 'idle', senderName: 'John' });
  const quoteCtx = createCtx({ chatId: 500 });
  await processQuote(quoteCtx, 500, 'NGN', 'Ada');

  const confirmCtx = createCtx({ chatId: 500 });
  await triggerAction('confirm_payment', confirmCtx);

  assert.match(lastReplyText(confirmCtx), /identity check before we issue a payment link/);
  const claims = await store.getSenderClaims(500);
  assert.equal(claims.length, 0, 'no payment claim should be created for a blocked sender');

  const record = await complianceStore.getVerificationRecord(500);
  assert.equal(record?.status, 'pending');
  assert.equal(record?.provider, 'manual');

  const decisions = complianceStore.decisions;
  assert.equal(decisions.length, 1);
  assert.equal(decisions[0].allowed, false);
  assert.equal(decisions[0].enforcement, 'block');
});

test('allows but flags an unverified sender above the threshold in "warn" mode', async () => {
  const { store, complianceStore, processQuote, triggerAction } = wired;
  store.reset();
  complianceStore.reset();
  process.env.COMPLIANCE_ENFORCEMENT = 'warn';

  await store.saveSession(501, { stage: 'idle', senderName: 'John' });
  const quoteCtx = createCtx({ chatId: 501 });
  await processQuote(quoteCtx, 500, 'NGN', 'Ada');

  const confirmCtx = createCtx({ chatId: 501 });
  await triggerAction('confirm_payment', confirmCtx);

  assert.match(lastReplyText(confirmCtx), /Confirmed — now send the payment/);
  assert.equal(complianceStore.decisions.length, 1);
  assert.equal(complianceStore.decisions[0].allowed, true);
  assert.equal(complianceStore.decisions[0].flagged, true);
});

test('does not touch the compliance store for transfers below the threshold', async () => {
  const { store, complianceStore, processQuote, triggerAction } = wired;
  store.reset();
  complianceStore.reset();
  process.env.COMPLIANCE_ENFORCEMENT = 'block';

  await store.saveSession(502, { stage: 'idle', senderName: 'John' });
  const quoteCtx = createCtx({ chatId: 502 });
  await processQuote(quoteCtx, 50, 'NGN', 'Ada');

  const confirmCtx = createCtx({ chatId: 502 });
  await triggerAction('confirm_payment', confirmCtx);

  assert.match(lastReplyText(confirmCtx), /Confirmed — now send the payment/);
  assert.equal(complianceStore.decisions.length, 0);
  assert.equal((await complianceStore.getVerificationRecord(502)), undefined);
});
