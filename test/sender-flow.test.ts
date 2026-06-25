import assert from 'node:assert/strict';
import test, { before } from 'node:test';
import { createCtx, lastReplyText } from './helpers/bot-harness';
import { wireBot, identityScanState, type WiredBot } from './helpers/wire-bot';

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

test('rejects an amount below the live corridor minimum', async () => {
  const { store, processQuote } = wired;
  store.reset();
  await store.saveSession(203, { stage: 'idle', senderName: 'John' });

  const ctx = createCtx({ chatId: 203 });
  await processQuote(ctx, 0.5, 'NGN', 'Ada');

  assert.match(lastReplyText(ctx), /minimum transfer to Nigeria \(NGN\) is \$1/i);
  const session = await store.getSession(203);
  assert.notEqual(session.stage, 'awaiting_verification');
});

test('allows the $1 minimum for Nigeria', async () => {
  const { store, processQuote } = wired;
  store.reset();
  await store.saveSession(204, { stage: 'idle', senderName: 'John' });

  const ctx = createCtx({ chatId: 204 });
  await processQuote(ctx, 1, 'NGN', 'Ada');

  assert.match(lastReplyText(ctx), /You send: \$1/);
  const session = await store.getSession(204);
  assert.equal(session.stage, 'awaiting_verification');
});

test('routes an unsupported currency to the live transfer form instead of a text wall', async () => {
  const { store, processQuote } = wired;
  store.reset();
  await store.saveSession(205, { stage: 'idle', senderName: 'John' });

  const ctx = createCtx({ chatId: 205 });
  await processQuote(ctx, 50, 'XYZ', 'Ada');

  assert.match(lastReplyText(ctx), /New Transfer/);
  const session = await store.getSession(205);
  assert.equal(session.stage, 'idle');
});

test('requires identity capture (name, DOB, country, ID, document, phone, email, wallet) before a payment link for crypto transfers over $200', async () => {
  const { store, processQuote, triggerAction, triggerText, triggerPhoto } = wired;
  store.reset();
  identityScanState.result = { matched: true, confidence: 1 };
  await store.saveSession(206, { stage: 'idle', senderName: 'John' });

  const quoteCtx = createCtx({ chatId: 206 });
  await processQuote(quoteCtx, 250, 'NGN', 'Ada');

  const confirmCtx = createCtx({ chatId: 206 });
  await triggerAction('confirm_payment', confirmCtx);
  assert.match(lastReplyText(confirmCtx), /over \$200.*verify your identity/is);
  let session = await store.getSession(206);
  assert.equal(session.stage, 'awaiting_kyc_name');
  // The verification draft must survive into the KYC stage so payment
  // creation can resume once identity capture completes.
  assert.equal(session.pendingVerificationData?.amountUsd, 250);

  const nameCtx = createCtx({ chatId: 206, text: 'Jane Doe' });
  await triggerText(nameCtx);
  session = await store.getSession(206);
  assert.equal(session.stage, 'awaiting_kyc_dob');
  assert.equal(session.pendingKycData?.fullName, 'Jane Doe');

  const dobCtx = createCtx({ chatId: 206, text: '1990-01-15' });
  await triggerText(dobCtx);
  session = await store.getSession(206);
  assert.equal(session.stage, 'awaiting_kyc_country');
  assert.equal(session.pendingKycData?.dateOfBirth, '1990-01-15');

  const countryCtx = createCtx({ chatId: 206, text: 'Nigeria' });
  await triggerText(countryCtx);
  session = await store.getSession(206);
  assert.equal(session.stage, 'awaiting_kyc_id');
  assert.equal(session.pendingKycData?.countryOfResidence, 'Nigeria');

  const idCtx = createCtx({ chatId: 206, text: 'A1234567' });
  await triggerText(idCtx);
  assert.match(lastReplyText(idCtx), /send a clear photo/i);
  session = await store.getSession(206);
  assert.equal(session.stage, 'awaiting_kyc_document');

  // A text message instead of a photo is rejected without losing the draft.
  const wrongKindCtx = createCtx({ chatId: 206, text: 'oops' });
  await triggerText(wrongKindCtx);
  assert.match(lastReplyText(wrongKindCtx), /send a photo/i);
  assert.equal((await store.getSession(206)).stage, 'awaiting_kyc_document');

  const photoCtx = createCtx({ chatId: 206, photo: true });
  await triggerPhoto(photoCtx);
  assert.match(lastReplyText(photoCtx), /document confirmed/i);
  session = await store.getSession(206);
  assert.equal(session.stage, 'awaiting_kyc_phone');
  assert.equal(session.pendingKycData?.documentVerified, true);

  const phoneCtx = createCtx({ chatId: 206, text: '+2348123456789' });
  await triggerText(phoneCtx);
  session = await store.getSession(206);
  assert.equal(session.stage, 'awaiting_kyc_email');
  assert.equal(session.pendingKycData?.phone, '+2348123456789');

  const emailCtx = createCtx({ chatId: 206, text: 'jane@example.com' });
  await triggerText(emailCtx);
  session = await store.getSession(206);
  assert.equal(session.stage, 'awaiting_kyc_wallet');
  assert.equal(session.pendingKycData?.email, 'jane@example.com');

  process.env.OPENSANCTIONS_API_KEY = 'test-key';
  globalThis.fetch = (async () => new Response(JSON.stringify({
    responses: { wallet: { results: [] } },
  }), { status: 200 })) as typeof fetch;
  const walletCtx = createCtx({ chatId: 206, text: '0x1234567890abcdef1234567890abcdef12345678' });
  await triggerText(walletCtx);
  // After wallet screening, the flow completes and shows the payment message
  assert.match(lastReplyText(walletCtx), /now send the payment/i);

  session = await store.getSession(206);
  assert.equal(session.stage, 'awaiting_payment');
  assert.equal(session.pendingKycData, undefined);

  const kyc = await store.getSenderKyc(206);
  assert.equal(kyc?.fullName, 'Jane Doe');
  assert.equal(kyc?.dateOfBirth, '1990-01-15');
  assert.equal(kyc?.countryOfResidence, 'Nigeria');
  assert.equal(kyc?.idNumber, 'A1234567');
  assert.equal(kyc?.phone, '+2348123456789');
  assert.equal(kyc?.email, 'jane@example.com');
  assert.equal(kyc?.walletAddress, '0x1234567890abcdef1234567890abcdef12345678');
  assert.equal(kyc?.documentVerified, true);
  assert.equal(kyc?.sanctionsScreened, true);
});

test('pauses over-threshold payment when wallet screening is not explicitly clear', async () => {
  const { store, processQuote, triggerAction, triggerText, triggerPhoto } = wired;
  store.reset();
  identityScanState.result = { matched: true, confidence: 1 };
  delete process.env.OPENSANCTIONS_API_KEY;
  await store.saveSession(211, { stage: 'idle', senderName: 'John' });

  const quoteCtx = createCtx({ chatId: 211 });
  await processQuote(quoteCtx, 250, 'NGN', 'Ada');
  await triggerAction('confirm_payment', createCtx({ chatId: 211 }));
  await triggerText(createCtx({ chatId: 211, text: 'Jane Doe' }));
  await triggerText(createCtx({ chatId: 211, text: '1990-01-15' }));
  await triggerText(createCtx({ chatId: 211, text: 'Nigeria' }));
  await triggerText(createCtx({ chatId: 211, text: 'A1234567' }));
  await triggerPhoto(createCtx({ chatId: 211, photo: true }));
  await triggerText(createCtx({ chatId: 211, text: '+2348123456789' }));
  await triggerText(createCtx({ chatId: 211, text: 'jane@example.com' }));

  const walletCtx = createCtx({ chatId: 211, text: '0x1234567890abcdef1234567890abcdef12345678' });
  await triggerText(walletCtx);

  assert.match(lastReplyText(walletCtx), /paused for manual review/i);
  assert.equal((await store.getSenderKyc(211)), undefined);
  assert.equal((await store.getSession(211)).stage, 'awaiting_verification');
  assert.equal((await store.getComplianceProfile(211))?.status, 'pending_review');
});

test('flags the document for manual review after repeated mismatches instead of blocking the sender', async () => {
  const { store, processQuote, triggerAction, triggerText, triggerPhoto } = wired;
  store.reset();
  identityScanState.result = { matched: false, confidence: 0 };
  await store.saveSession(209, { stage: 'idle', senderName: 'John' });

  const quoteCtx = createCtx({ chatId: 209 });
  await processQuote(quoteCtx, 250, 'NGN', 'Ada');
  const confirmCtx = createCtx({ chatId: 209 });
  await triggerAction('confirm_payment', confirmCtx);

  await triggerText(createCtx({ chatId: 209, text: 'Jane Doe' }));
  await triggerText(createCtx({ chatId: 209, text: '1990-01-15' }));
  await triggerText(createCtx({ chatId: 209, text: 'Nigeria' }));
  await triggerText(createCtx({ chatId: 209, text: 'A1234567' }));

  await triggerPhoto(createCtx({ chatId: 209, photo: true }));
  assert.equal((await store.getSession(209)).stage, 'awaiting_kyc_document');
  await triggerPhoto(createCtx({ chatId: 209, photo: true }));
  assert.equal((await store.getSession(209)).stage, 'awaiting_kyc_document');
  const thirdPhotoCtx = createCtx({ chatId: 209, photo: true });
  await triggerPhoto(thirdPhotoCtx);

  assert.match(lastReplyText(thirdPhotoCtx), /flagged for manual review/i);
  const session = await store.getSession(209);
  assert.equal(session.stage, 'awaiting_kyc_phone');
  assert.equal(session.pendingKycData?.documentVerified, false);

  identityScanState.result = { matched: true, confidence: 1 };
});

test('reuses a previously captured identity without re-prompting', async () => {
  const { store, processQuote, triggerAction } = wired;
  store.reset();
  await store.saveSenderKyc(207, {
    fullName: 'Jane Doe',
    dateOfBirth: '1990-01-15',
    countryOfResidence: 'Nigeria',
    idNumber: 'A1234567',
    phone: '+2348123456789',
    email: 'jane@example.com',
    walletAddress: '0x1234567890abcdef1234567890abcdef12345678',
    documentVerified: true,
    sanctionsScreened: true,
  });
  await store.saveSession(207, { stage: 'idle', senderName: 'John' });

  const quoteCtx = createCtx({ chatId: 207 });
  await processQuote(quoteCtx, 250, 'NGN', 'Ada');

  const confirmCtx = createCtx({ chatId: 207 });
  await triggerAction('confirm_payment', confirmCtx);

  assert.match(lastReplyText(confirmCtx), /now send the payment/i);
  const session = await store.getSession(207);
  assert.equal(session.stage, 'awaiting_payment');
});

test('/forgetme deletes stored identity data', async () => {
  const { store, triggerCommand } = wired;
  store.reset();
  await store.saveSenderKyc(210, {
    fullName: 'Jane Doe',
    dateOfBirth: '1990-01-15',
    countryOfResidence: 'Nigeria',
    idNumber: 'A1234567',
    phone: '+1234567890',
    email: 'jane@example.com',
    walletAddress: '0x1234567890abcdef1234567890abcdef12345678',
    documentVerified: true,
    sanctionsScreened: true,
  });

  const ctx = createCtx({ chatId: 210 });
  await triggerCommand('forgetme', ctx);

  assert.match(lastReplyText(ctx), /deleted your stored identity data/i);
  assert.equal(await store.getSenderKyc(210), undefined);

  const againCtx = createCtx({ chatId: 210 });
  await triggerCommand('forgetme', againCtx);
  assert.match(lastReplyText(againCtx), /don't have any stored identity data/i);
});

test('does not require identity capture under the $200 threshold', async () => {
  const { store, processQuote, triggerAction } = wired;
  store.reset();
  await store.saveSession(208, { stage: 'idle', senderName: 'John' });

  const quoteCtx = createCtx({ chatId: 208 });
  await processQuote(quoteCtx, 150, 'NGN', 'Ada');

  const confirmCtx = createCtx({ chatId: 208 });
  await triggerAction('confirm_payment', confirmCtx);

  assert.match(lastReplyText(confirmCtx), /now send the payment/i);
  const session = await store.getSession(208);
  assert.equal(session.stage, 'awaiting_payment');
});
