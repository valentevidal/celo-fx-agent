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

test('blocks over-threshold payment links until compliance review is approved', async () => {
  const { store, processQuote, triggerAction, triggerText, triggerDocument } = wired;
  store.reset();
  const previousOcrText = process.env.COMPLIANCE_TEST_OCR_TEXT;
  process.env.COMPLIANCE_TEST_OCR_TEXT = 'JANE SENDER\nDOB 1990-05-20\nID AB1234567';
  await store.saveSession(203, { stage: 'idle', senderName: 'John Sender' });

  try {
    const quoteCtx = createCtx({ chatId: 203 });
    await processQuote(quoteCtx, 250, 'NGN', 'Ada');

    const confirmCtx = createCtx({ chatId: 203 });
    await triggerAction('confirm_payment', confirmCtx);
    assert.match(lastReplyText(confirmCtx), /identity review/i);
    let session = await store.getSession(203);
    assert.equal(session.stage, 'awaiting_compliance_name');
    assert.equal(session.pendingVerificationData?.amountUsd, 250);

    await triggerText(createCtx({ chatId: 203, text: 'Jane Sender' }));
    await triggerText(createCtx({ chatId: 203, text: '1990-05-20' }));
    await triggerText(createCtx({ chatId: 203, text: 'GB' }));
    const idCtx = createCtx({ chatId: 203, text: 'AB1234567' });
    await triggerText(idCtx);

    assert.match(lastReplyText(idCtx), /upload/i);
    session = await store.getSession(203);
    assert.equal(session.stage, 'awaiting_compliance_document');
    assert.equal(session.pendingPaymentData, undefined);

    const documentCtx = createCtx({ chatId: 203 });
    documentCtx.message = {
      document: {
        file_id: 'id-file-203',
        file_name: 'passport.png',
        mime_type: 'image/png',
        file_size: 1024,
      },
    };
    await triggerDocument(documentCtx);

    assert.match(lastReplyText(documentCtx), /submitted for review/i);
    session = await store.getSession(203);
    assert.equal(session.stage, 'awaiting_verification');

    const pendingProfile = await store.getComplianceProfile(203);
    assert.equal(pendingProfile?.status, 'pending_review');
    assert.equal(pendingProfile?.idNumberHash.length, 64);
    assert.equal(pendingProfile?.idNumberLast4, '4567');
    assert.notEqual(pendingProfile?.idNumberHash, 'AB1234567');
    const documents = await store.listComplianceDocuments(203);
    assert.equal(documents.length, 1);
    assert.equal(documents[0].ocrStatus, 'completed');
    assert.equal(documents[0].matchStatus, 'matched');

    const pendingConfirmCtx = createCtx({ chatId: 203 });
    await triggerAction('confirm_payment', pendingConfirmCtx);
    assert.match(lastReplyText(pendingConfirmCtx), /still under review/i);

    await store.updateComplianceStatus(203, 'approved', { reviewedBy: 'admin', reviewedAt: '2026-06-25T00:00:00.000Z' });

    const approvedConfirmCtx = createCtx({ chatId: 203 });
    await triggerAction('confirm_payment', approvedConfirmCtx);
    assert.match(lastReplyText(approvedConfirmCtx), /now send the payment/i);
    session = await store.getSession(203);
    assert.equal(session.stage, 'awaiting_payment');
  } finally {
    if (previousOcrText === undefined) {
      delete process.env.COMPLIANCE_TEST_OCR_TEXT;
    } else {
      process.env.COMPLIANCE_TEST_OCR_TEXT = previousOcrText;
    }
  }
});

test('blocks underage and restricted-jurisdiction senders before payment link creation', async () => {
  const { store, processQuote, triggerAction, triggerText } = wired;
  store.reset();
  await store.saveSession(204, { stage: 'idle', senderName: 'John Sender' });

  await processQuote(createCtx({ chatId: 204 }), 250, 'NGN', 'Ada');
  await triggerAction('confirm_payment', createCtx({ chatId: 204 }));
  await triggerText(createCtx({ chatId: 204, text: 'Teen Sender' }));
  const dobCtx = createCtx({ chatId: 204, text: '2010-01-01' });
  await triggerText(dobCtx);

  assert.match(lastReplyText(dobCtx), /must be at least 18/i);
  let profile = await store.getComplianceProfile(204);
  assert.equal(profile?.status, 'blocked');
  assert.equal(profile?.riskReason, 'underage');
  let session = await store.getSession(204);
  assert.equal(session.stage, 'idle');

  await store.saveSession(205, { stage: 'idle', senderName: 'John Sender' });
  await processQuote(createCtx({ chatId: 205 }), 250, 'NGN', 'Ada');
  await triggerAction('confirm_payment', createCtx({ chatId: 205 }));
  await triggerText(createCtx({ chatId: 205, text: 'Restricted Sender' }));
  await triggerText(createCtx({ chatId: 205, text: '1990-01-01' }));
  const countryCtx = createCtx({ chatId: 205, text: 'IR' });
  await triggerText(countryCtx);

  assert.match(lastReplyText(countryCtx), /not supported from that country/i);
  profile = await store.getComplianceProfile(205);
  assert.equal(profile?.status, 'blocked');
  assert.equal(profile?.riskReason, 'restricted_jurisdiction');
  session = await store.getSession(205);
  assert.equal(session.stage, 'idle');
});

test('approves over-threshold payment when OpenSanctions returns clear screening', async () => {
  const { store, processQuote, triggerAction, triggerText, triggerPhoto } = wired;
  const originalFetch = globalThis.fetch;
  const originalKey = process.env.OPENSANCTIONS_API_KEY;
  const previousOcrText = process.env.COMPLIANCE_TEST_OCR_TEXT;
  process.env.OPENSANCTIONS_API_KEY = 'test-key';
  process.env.COMPLIANCE_TEST_OCR_TEXT = 'JANE SENDER DATE OF BIRTH 1990-05-20 DOCUMENT AB1234567';
  globalThis.fetch = (async () => new Response(JSON.stringify({
    responses: { sender: { results: [] } },
  }), { status: 200 })) as typeof fetch;

  try {
    store.reset();
    await store.saveSession(206, { stage: 'idle', senderName: 'John Sender' });
    await processQuote(createCtx({ chatId: 206 }), 250, 'NGN', 'Ada');
    await triggerAction('confirm_payment', createCtx({ chatId: 206 }));
    await triggerText(createCtx({ chatId: 206, text: 'Jane Sender' }));
    await triggerText(createCtx({ chatId: 206, text: '1990-05-20' }));
    await triggerText(createCtx({ chatId: 206, text: 'GB' }));
    const idCtx = createCtx({ chatId: 206, text: 'AB1234567' });
    await triggerText(idCtx);
    assert.match(lastReplyText(idCtx), /upload/i);

    const photoCtx = createCtx({ chatId: 206 });
    photoCtx.message = { photo: [{ file_id: 'small' }, { file_id: 'large', file_size: 1000, width: 1280, height: 720 }] };
    await triggerPhoto(photoCtx);

    assert.match(lastReplyText(photoCtx), /now send the payment/i);
    const profile = await store.getComplianceProfile(206);
    assert.equal(profile?.status, 'approved');
    assert.equal(profile?.provider, 'opensanctions');
    const documents = await store.listComplianceDocuments(206);
    assert.equal(documents[0].matchStatus, 'matched');
    const session = await store.getSession(206);
    assert.equal(session.stage, 'awaiting_payment');
  } finally {
    globalThis.fetch = originalFetch;
    if (originalKey === undefined) {
      delete process.env.OPENSANCTIONS_API_KEY;
    } else {
      process.env.OPENSANCTIONS_API_KEY = originalKey;
    }
    if (previousOcrText === undefined) {
      delete process.env.COMPLIANCE_TEST_OCR_TEXT;
    } else {
      process.env.COMPLIANCE_TEST_OCR_TEXT = previousOcrText;
    }
  }
});

test('blocks over-threshold payment when OpenSanctions returns a sanctions hit', async () => {
  const { store, processQuote, triggerAction, triggerText, triggerDocument } = wired;
  const originalFetch = globalThis.fetch;
  const originalKey = process.env.OPENSANCTIONS_API_KEY;
  const previousOcrText = process.env.COMPLIANCE_TEST_OCR_TEXT;
  process.env.OPENSANCTIONS_API_KEY = 'test-key';
  process.env.COMPLIANCE_TEST_OCR_TEXT = 'JANE SENDER DOB 1990-05-20 ID AB1234567';
  globalThis.fetch = (async () => new Response(JSON.stringify({
    responses: {
      sender: {
        results: [{
          id: 'NK-sanctioned',
          caption: 'Jane Sender',
          score: 0.96,
          datasets: ['us_ofac_sdn'],
          properties: { topics: ['sanction'] },
        }],
      },
    },
  }), { status: 200 })) as typeof fetch;

  try {
    store.reset();
    await store.saveSession(207, { stage: 'idle', senderName: 'John Sender' });
    await processQuote(createCtx({ chatId: 207 }), 250, 'NGN', 'Ada');
    await triggerAction('confirm_payment', createCtx({ chatId: 207 }));
    await triggerText(createCtx({ chatId: 207, text: 'Jane Sender' }));
    await triggerText(createCtx({ chatId: 207, text: '1990-05-20' }));
    await triggerText(createCtx({ chatId: 207, text: 'GB' }));
    const idCtx = createCtx({ chatId: 207, text: 'AB1234567' });
    await triggerText(idCtx);
    assert.match(lastReplyText(idCtx), /upload/i);

    const documentCtx = createCtx({ chatId: 207 });
    documentCtx.message = {
      document: {
        file_id: 'id-file-207',
        file_name: 'passport.png',
        mime_type: 'image/png',
        file_size: 1024,
      },
    };
    await triggerDocument(documentCtx);

    assert.match(lastReplyText(documentCtx), /blocked watchlist match/i);
    const profile = await store.getComplianceProfile(207);
    assert.equal(profile?.status, 'blocked');
    assert.equal(profile?.providerReference, 'NK-sanctioned');
    const session = await store.getSession(207);
    assert.equal(session.stage, 'idle');
    assert.equal(session.pendingPaymentData, undefined);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalKey === undefined) {
      delete process.env.OPENSANCTIONS_API_KEY;
    } else {
      process.env.OPENSANCTIONS_API_KEY = originalKey;
    }
    if (previousOcrText === undefined) {
      delete process.env.COMPLIANCE_TEST_OCR_TEXT;
    } else {
      process.env.COMPLIANCE_TEST_OCR_TEXT = previousOcrText;
    }
  }
});

test('keeps over-threshold payment in manual review when document OCR mismatches identity', async () => {
  const { store, processQuote, triggerAction, triggerText, triggerDocument } = wired;
  const originalFetch = globalThis.fetch;
  const originalKey = process.env.OPENSANCTIONS_API_KEY;
  const previousOcrText = process.env.COMPLIANCE_TEST_OCR_TEXT;
  process.env.OPENSANCTIONS_API_KEY = 'test-key';
  process.env.COMPLIANCE_TEST_OCR_TEXT = 'ALEX DIFFERENT DOB 1975-01-01';
  globalThis.fetch = (async () => new Response(JSON.stringify({
    responses: { sender: { results: [] } },
  }), { status: 200 })) as typeof fetch;

  try {
    store.reset();
    await store.saveSession(208, { stage: 'idle', senderName: 'John Sender' });
    await processQuote(createCtx({ chatId: 208 }), 250, 'NGN', 'Ada');
    await triggerAction('confirm_payment', createCtx({ chatId: 208 }));
    await triggerText(createCtx({ chatId: 208, text: 'Jane Sender' }));
    await triggerText(createCtx({ chatId: 208, text: '1990-05-20' }));
    await triggerText(createCtx({ chatId: 208, text: 'GB' }));
    await triggerText(createCtx({ chatId: 208, text: 'AB1234567' }));

    const documentCtx = createCtx({ chatId: 208 });
    documentCtx.message = {
      document: {
        file_id: 'id-file-208',
        file_name: 'passport.png',
        mime_type: 'image/png',
        file_size: 1024,
      },
    };
    await triggerDocument(documentCtx);

    assert.match(lastReplyText(documentCtx), /submitted for review/i);
    const profile = await store.getComplianceProfile(208);
    assert.equal(profile?.status, 'pending_review');
    assert.equal(profile?.riskReason, 'document_mismatch');
    const documents = await store.listComplianceDocuments(208);
    assert.equal(documents[0].matchStatus, 'mismatch');
    const session = await store.getSession(208);
    assert.equal(session.stage, 'awaiting_verification');
  } finally {
    globalThis.fetch = originalFetch;
    if (originalKey === undefined) {
      delete process.env.OPENSANCTIONS_API_KEY;
    } else {
      process.env.OPENSANCTIONS_API_KEY = originalKey;
    }
    if (previousOcrText === undefined) {
      delete process.env.COMPLIANCE_TEST_OCR_TEXT;
    } else {
      process.env.COMPLIANCE_TEST_OCR_TEXT = previousOcrText;
    }
  }
});

test('rejects unsupported and oversized compliance document uploads', async () => {
  const { store, processQuote, triggerAction, triggerText, triggerDocument } = wired;
  const previousMaxUpload = process.env.COMPLIANCE_MAX_UPLOAD_MB;
  process.env.COMPLIANCE_MAX_UPLOAD_MB = '1';

  try {
    store.reset();
    await store.saveSession(209, { stage: 'idle', senderName: 'John Sender' });
    await processQuote(createCtx({ chatId: 209 }), 250, 'NGN', 'Ada');
    await triggerAction('confirm_payment', createCtx({ chatId: 209 }));
    await triggerText(createCtx({ chatId: 209, text: 'Jane Sender' }));
    await triggerText(createCtx({ chatId: 209, text: '1990-05-20' }));
    await triggerText(createCtx({ chatId: 209, text: 'GB' }));
    await triggerText(createCtx({ chatId: 209, text: 'AB1234567' }));

    const unsupportedCtx = createCtx({ chatId: 209 });
    unsupportedCtx.message = {
      document: {
        file_id: 'pdf-file',
        file_name: 'passport.pdf',
        mime_type: 'application/pdf',
        file_size: 1024,
      },
    };
    await triggerDocument(unsupportedCtx);
    assert.match(lastReplyText(unsupportedCtx), /JPEG, PNG, or WebP/i);

    const oversizedCtx = createCtx({ chatId: 209 });
    oversizedCtx.message = {
      document: {
        file_id: 'huge-file',
        file_name: 'passport.png',
        mime_type: 'image/png',
        file_size: 2 * 1024 * 1024,
      },
    };
    await triggerDocument(oversizedCtx);
    assert.match(lastReplyText(oversizedCtx), /too large/i);
    assert.equal((await store.listComplianceDocuments(209)).length, 0);
  } finally {
    if (previousMaxUpload === undefined) {
      delete process.env.COMPLIANCE_MAX_UPLOAD_MB;
    } else {
      process.env.COMPLIANCE_MAX_UPLOAD_MB = previousMaxUpload;
    }
  }
});
