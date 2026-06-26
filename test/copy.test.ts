import assert from 'node:assert/strict';
import test, { before } from 'node:test';
import { readFileSync } from 'node:fs';
import { makeClaim } from './helpers/fake-state';
import { createCtx, allReplyText, lastReplyText } from './helpers/bot-harness';
import { wireBot, type WiredBot } from './helpers/wire-bot';

let wired: WiredBot;

before(async () => {
  wired = await wireBot();
});

test('sender flow does not ask for relationship or purpose before payment', async () => {
  const { store, triggerText } = wired;
  store.reset();
  const forbiddenSenderCopy = [
    'Recipient name, relationship, purpose',
    'Before payment, please tell me who is receiving the money and why',
    'Before payment, tell me who is receiving the money and why',
    'Ada Okafor, mother, family support',
  ];

  const ctx = createCtx({ chatId: 101, text: 'send 50 dollars to my mom in Kenya' });
  await triggerText(ctx);
  for (const copy of forbiddenSenderCopy) {
    assert.equal(lastReplyText(ctx).includes(copy), false, `Unexpected sender hard-stop copy: ${copy}`);
  }

  // Sender name is now being requested — the follow-up reply must not
  // regress into asking for relationship/purpose either.
  const ctx2 = createCtx({ chatId: 101, text: 'John' });
  await triggerText(ctx2);
  for (const copy of forbiddenSenderCopy) {
    assert.equal(lastReplyText(ctx2).includes(copy), false, `Unexpected sender hard-stop copy: ${copy}`);
  }
});

test('payment confirmation and payout paths do not use simulation/demo fallbacks', async () => {
  const { store, triggerAction, triggerText, processQuote } = wired;
  store.reset();
  const forbiddenFlowCopy = [
    '0xSIMULATED...',
    'Demo payout recorded.',
    'For demo purposes, simulate a successful payment detection',
  ];

  await store.saveSession(102, { stage: 'idle', senderName: 'John' });
  const quoteCtx = createCtx({ chatId: 102 });
  await processQuote(quoteCtx, 50, 'NGN', 'Ada');
  const confirmCtx = createCtx({ chatId: 102 });
  await triggerAction('confirm_payment', confirmCtx);
  for (const copy of forbiddenFlowCopy) {
    assert.equal(allReplyText(confirmCtx).includes(copy), false, `Unexpected simulated/demo flow copy: ${copy}`);
  }

  // Card payout: no escrow/chain calls happen on this path (card payouts
  // aren't wired to a live provider), so it's safe to exercise directly.
  const cardClaim = makeClaim({ code: 'STL-CARD01', status: 'funded' });
  store.claims.set(cardClaim.code, cardClaim);
  await store.saveSession(103, {
    stage: 'awaiting_payout_details',
    pendingClaimCode: cardClaim.code,
    payoutMethod: 'card',
  });
  const cardCtx = createCtx({ chatId: 103, text: 'ok' });
  await triggerText(cardCtx);
  assert.match(lastReplyText(cardCtx), /not configured in this deployment yet/);
  for (const copy of forbiddenFlowCopy) {
    assert.equal(lastReplyText(cardCtx).includes(copy), false, `Unexpected simulated/demo flow copy: ${copy}`);
  }
});

test('payment confirmation uses Base USDC for direct wallet funding', async () => {
  const previousSwitchAsset = process.env.SWITCH_ASSET;
  const previousDirectAsset = process.env.DIRECT_PAYMENT_ASSET;
  process.env.SWITCH_ASSET = 'arbitrum:usdc';
  delete process.env.DIRECT_PAYMENT_ASSET;
  try {
    const { store, triggerAction, processQuote } = wired;
    store.reset();
    await store.saveSession(1130, { stage: 'idle', senderName: 'John' });
    const quoteCtx = createCtx({ chatId: 1130 });
    await processQuote(quoteCtx, 50, 'NGN', 'Ada');
    const confirmCtx = createCtx({ chatId: 1130 });
    await triggerAction('confirm_payment', confirmCtx);

    const session = await store.getSession(1130);
    const paymentReference = session.pendingPaymentData?.paymentReference;
    assert.ok(paymentReference);
    const paymentClaim = await store.getClaim(paymentReference);
    assert.equal(paymentClaim?.sourceChain, 'base');
    assert.equal(paymentClaim?.sourceToken, 'USDC');
  } finally {
    if (previousSwitchAsset === undefined) {
      delete process.env.SWITCH_ASSET;
    } else {
      process.env.SWITCH_ASSET = previousSwitchAsset;
    }
    if (previousDirectAsset === undefined) {
      delete process.env.DIRECT_PAYMENT_ASSET;
    } else {
      process.env.DIRECT_PAYMENT_ASSET = previousDirectAsset;
    }
  }
});

test('/mycodes keeps refund-in-progress and funded-expired transfers visible and actionable', async () => {
  const { store, triggerCommand } = wired;
  store.reset();
  const chatId = 1140;
  const refunding = makeClaim({
    code: 'STL-REFUNDING', senderChatId: chatId, status: 'refunding',
    payoutDetails: { recipientName: 'Ada' },
  });
  const fundedExpired = makeClaim({
    code: 'STL-EXPIRED', senderChatId: chatId, status: 'expired', sourceTxHash: '0xfunded',
    payoutDetails: {
      recipientName: 'Mum',
      refundTransfers: JSON.stringify([{ token: 'USDC', amount: '1000000', decimals: 6, txHash: '0xfunded' }]),
    },
  });
  store.claims.set(refunding.code, refunding);
  store.claims.set(fundedExpired.code, fundedExpired);

  const ctx = createCtx({ chatId });
  await triggerCommand('mycodes', ctx);

  assert.match(lastReplyText(ctx), /STL-REFUNDING/);
  assert.match(lastReplyText(ctx), /STL-EXPIRED/);
  const callbacks = ctx.replies.flatMap((reply) =>
    (reply.extra?.reply_markup?.inline_keyboard || []).flat().map((button: any) => button.callback_data),
  );
  assert.ok(callbacks.includes('refund_self_STL-EXPIRED'));
});

test('/mycodes escapes recipient HTML and never hides an unknown status', async () => {
  const { store, triggerCommand } = wired;
  store.reset();
  const chatId = 1141;
  const claim = makeClaim({
    code: 'STL-FUTURE', senderChatId: chatId, status: 'future_status' as any,
    payoutDetails: { recipientName: '<Ada & Mum>' },
  });
  store.claims.set(claim.code, claim);

  const ctx = createCtx({ chatId });
  await triggerCommand('mycodes', ctx);

  assert.match(lastReplyText(ctx), /Other transfers/);
  assert.match(lastReplyText(ctx), /&lt;Ada &amp; Mum&gt;/);
  assert.doesNotMatch(lastReplyText(ctx), /<Ada & Mum>/);
  assert.equal(ctx.replies.at(-1)?.extra?.parse_mode, 'HTML');
});

test('/mycodes hides generated payment placeholders and shows receiver claim progress', async () => {
  const { store, triggerCommand } = wired;
  store.reset();
  const chatId = 1142;
  const payment = makeClaim({
    code: 'PAY-SENT01',
    senderChatId: chatId,
    status: 'claimed',
    payoutDetails: { recipientName: 'Ada', generatedClaimCode: 'STL-SENT01' },
  });
  const receiverClaim = makeClaim({
    code: 'STL-SENT01',
    senderChatId: chatId,
    status: 'paying',
    payoutDetails: { recipientName: 'Ada', generatedFromPaymentCode: 'PAY-SENT01' },
  });
  store.claims.set(payment.code, payment);
  store.claims.set(receiverClaim.code, receiverClaim);

  const ctx = createCtx({ chatId });
  await triggerCommand('mycodes', ctx);

  const reply = lastReplyText(ctx);
  assert.match(reply, /Receiver claimed/);
  assert.match(reply, /payout is processing/);
  assert.match(reply, /STL-SENT01/);
  assert.doesNotMatch(reply, /PAY-SENT01/);
});

test('/mycodes tells senders when a claim code was delivered', async () => {
  const { store, triggerCommand } = wired;
  store.reset();
  const chatId = 1143;
  const delivered = makeClaim({
    code: 'STL-DONE01',
    senderChatId: chatId,
    status: 'settled',
    payoutDetails: { recipientName: 'Mum', settledAt: '2026-06-25T10:00:00.000Z' },
  });
  store.claims.set(delivered.code, delivered);

  const ctx = createCtx({ chatId });
  await triggerCommand('mycodes', ctx);

  const reply = lastReplyText(ctx);
  assert.match(reply, /Delivered to receiver/);
  assert.match(reply, /Delivered on 25 Jun/);
  assert.match(reply, /STL-DONE01/);
});

test('sender intake does not hardcode narrow transfer examples', async () => {
  const { senderNameReply, transferDetailsReply, composeMissingDetailsPrompt } = await import('../src/llm');
  const forbiddenSenderExamples = [
    'Send $50 to Mum in Lagos',
    'Send 100 dollars to my brother in Kenya',
    'Send $50 to Ada in Nigeria',
    'send 50 dollars to my mom in Kenya',
    'enviar 100 dólares a Ada en Nigeria',
  ];

  const renderedCopy = [
    transferDetailsReply({}),
    transferDetailsReply({ senderName: 'John' }),
    transferDetailsReply({ missing: ['amountUsd'] }),
    transferDetailsReply({ missing: ['recipientName'], amountUsd: 50, country: 'Nigeria' }),
    transferDetailsReply({ reason: 'sender_started_over' }),
    senderNameReply({}),
    senderNameReply({ previousInputCouldNotBeUsed: true }),
    composeMissingDetailsPrompt({}),
    composeMissingDetailsPrompt({ amountUsd: 50 }),
  ];

  for (const copy of renderedCopy) {
    for (const example of forbiddenSenderExamples) {
      assert.equal(copy.includes(example), false, `Unexpected hardcoded sender example "${example}" in: ${copy}`);
    }
  }
});

test('payment links use the clean pay route so query params survive static hosting', async () => {
  const { paymentUrl } = await import('../src/http-helpers');
  const link = paymentUrl('PAY-ABC123', 50, { botUsername: 'settleysendbot' });

  assert.equal(link.includes('/pay.html?'), false, 'Payment links must not use /pay.html because static hosting redirects it and drops query params');
  assert.equal(link.includes('/pay?'), true, 'Payment links should target the clean /pay route with query params');
});

test('payment page keeps copy-address flow through deterministic deposit addresses', () => {
  const source = readFileSync(new URL('../public/pay.html', import.meta.url), 'utf8');

  assert.match(source, /\/api\/payment-address/);
  assert.doesNotMatch(source, /id="methodAddress"[^>]*disabled/);
  assert.doesNotMatch(source, /Manual address payments are not active/);
});

test('payment page requests deposit addresses for the selected chain and token', () => {
  const source = readFileSync(new URL('../public/pay.html', import.meta.url), 'utf8');
  const publicRoutes = readFileSync(new URL('../src/http/public-routes.ts', import.meta.url), 'utf8');

  assert.match(source, /\/api\/payment-address`/);
  assert.match(source, /method:\s*'POST'/);
  assert.match(source, /'content-type':\s*'application\/json'/);
  assert.match(source, /JSON\.stringify\(\{\s*code,/);
  assert.match(publicRoutes, /req\.method === 'POST' && path === '\/api\/payment-address'/);
  assert.doesNotMatch(publicRoutes, /req\.method === 'GET' && path === '\/api\/payment-address'/);
  assert.doesNotMatch(source, /\/api\/payment-address\?code=/);
  assert.doesNotMatch(source, /Send only Base USDC to the address shown/);
});

test('payment page does not render query-controlled Telegram bot values as HTML', () => {
  const source = readFileSync(new URL('../public/pay.html', import.meta.url), 'utf8');

  assert.match(source, /function sanitizeBotUsername/);
  assert.match(source, /function setStatusLink/);
  assert.doesNotMatch(source, /const botUsername = params\.get\('bot'\) \|\| 'settleysendbot'/);
  assert.doesNotMatch(source, /depositStatus\.innerHTML = `Payment link expired\. <a href="\$\{telegramStartLink\}"/);
  assert.doesNotMatch(source, /depositStatus\.innerHTML = `Waiting for payment… <a href="\$\{telegramStartLink\}"/);
});

test('payment page ignores untrusted query-controlled API origins', () => {
  const source = readFileSync(new URL('../public/pay.html', import.meta.url), 'utf8');

  assert.match(source, /const TRUSTED_PAYMENT_API_ORIGINS = new Set/);
  assert.match(source, /function normalizeTrustedApiBase/);
  assert.match(source, /normalizeTrustedApiBase\(fromQuery\)/);
  assert.doesNotMatch(source, /if \(fromQuery\) return normalizeBase\(fromQuery\)/);
});

test('public copy is rail-agnostic but honest about the live funding rail', () => {
  const files = [
    '../README.md',
    '../public/index.html',
    '../public/send-to.html',
    '../public/llms.txt',
  ].map((path) => readFileSync(new URL(path, import.meta.url), 'utf8'));
  const combined = files.join('\n');

  assert.match(combined, /rail-agnostic/i);
  assert.match(combined, /Base USDC|USDC on Base/i);
  assert.match(combined, /Solana/i);

  const staleLiveClaims = [
    /send USDT or USDC on Celo, Arbitrum, or Base/i,
    /Supported tokens:\*\* USDT and USDC/i,
    /Supported chains:\*\* Celo, Arbitrum, Base/i,
    /Sender pays USDT\/USDC/i,
  ];
  for (const pattern of staleLiveClaims) {
    assert.doesNotMatch(combined, pattern);
  }
});

test('payment page is strict for the current invoice but data-driven for future rails', () => {
  const source = readFileSync(new URL('../public/pay.html', import.meta.url), 'utf8');

  assert.match(source, /send only the exact amount of USDC on Base/i);
  assert.match(source, /PAYMENT_RAILS/);
  assert.match(source, /solana:\s*\{/);
  assert.match(source, /status:\s*'planned'/);
  assert.match(source, /status:\s*'active'/);
});

test('customer-facing copy only advertises payout methods that can complete today', () => {
  const files = [
    '../README.md',
    '../public/index.html',
    '../src/bot/onboarding.ts',
    '../src/bot/payment-flow.ts',
    '../src/email.ts',
  ].map((path) => readFileSync(new URL(path, import.meta.url), 'utf8'));
  const combined = files.join('\n');

  const unavailableLiveClaims = [
    /bank,\s*airtime,\s*card/i,
    /Bank\s*·\s*Airtime\s*·\s*Card/i,
    /Airtime\s*&amp;\s*data/i,
    /<h3>Virtual card<\/h3>/i,
    /mobile-money payout coverage/i,
    /where it lands:\s*bank,\s*airtime,\s*card/i,
  ];

  for (const pattern of unavailableLiveClaims) {
    assert.doesNotMatch(combined, pattern);
  }
});

test('admin orphaned-deposit actions use exact deposit ledger keys', () => {
  const adminRoutes = readFileSync(new URL('../src/http/admin-routes.ts', import.meta.url), 'utf8');
  const adminHtml = readFileSync(new URL('../public/admin.html', import.meta.url), 'utf8');
  const recovery = readFileSync(new URL('../src/recovery.ts', import.meta.url), 'utf8');

  // Both the original import-tx route (PR 64) and our ingest route must be present
  assert.match(adminRoutes, /importDepositTx/);
  assert.match(adminRoutes, /\/api\/admin\/deposits\/import-tx/);
  assert.match(adminRoutes, /\/api\/admin\/deposits\/ingest/);
  // Our UI: tx-hash lookup input + ingest endpoint call
  assert.match(adminHtml, /id="ingestTxInput"/);
  assert.match(adminHtml, /\/api\/admin\/deposits\/ingest/);
  // Deposit rows pass logIndex for precise ledger targeting
  assert.match(adminHtml, /logIndex: d\.log_index/);
  // Issue-claim modal passes logIndex and senderChatId to the API
  assert.match(adminHtml, /logIndex: pendingIssueLogIndex/);
  assert.match(adminHtml, /senderChatId/);
  assert.match(recovery, /findUnmatchedDeposit\(txHash: string, logIndex: number \| null\)/);
  assert.match(adminRoutes, /logIndex is required/);
  assert.match(adminRoutes, /findUnmatchedDeposit\(body\.txHash, body\.logIndex \?\? null\)/);
  // Vault config values come from env/database-backed admin APIs and must be escaped before innerHTML rendering.
  assert.match(adminHtml, /\$\{esc\(c\.factoryAddress \|\| '—'\)\}/);
  assert.match(adminHtml, /\$\{esc\(c\.escrowWallet \|\| '—'\)\}/);
  // Admin can hide noisy orphan rows locally without deleting ledger records, and the vault filter uses one default rule.
  assert.match(adminHtml, /settley_dismissed_deposits/);
  assert.match(adminHtml, /data-dismiss=/);
  assert.match(adminHtml, /data-restore=/);
  assert.match(adminHtml, /function defaultVisibleVaults/);
  assert.match(adminHtml, /claimed', 'delivering'/);
});

test('admin page keeps credentials in memory and restricts API origins', () => {
  const adminHtml = readFileSync(new URL('../public/admin.html', import.meta.url), 'utf8');

  assert.match(adminHtml, /const TRUSTED_ADMIN_API_ORIGINS = new Set/);
  assert.match(adminHtml, /function normalizeTrustedApiBase/);
  assert.match(adminHtml, /state\.authHeader = ''/);
  assert.doesNotMatch(adminHtml, /params\.get\('api'\)/);
  assert.doesNotMatch(adminHtml, /sessionStorage\.getItem\('settley_admin_basic_auth'\)/);
  assert.doesNotMatch(adminHtml, /sessionStorage\.setItem\('settley_admin_basic_auth'/);
  assert.doesNotMatch(adminHtml, /localStorage\.getItem\('settley_admin_api_base'\)/);
  assert.doesNotMatch(adminHtml, /localStorage\.setItem\('settley_admin_api_base'/);
});

test('static deployment includes baseline browser security headers', () => {
  const headers = readFileSync(new URL('../public/_headers', import.meta.url), 'utf8');

  assert.match(headers, /X-Content-Type-Options:\s*nosniff/);
  assert.match(headers, /Referrer-Policy:\s*strict-origin-when-cross-origin/);
  assert.match(headers, /X-Frame-Options:\s*DENY/);
  assert.match(headers, /Content-Security-Policy:.*base-uri 'self'/);
  assert.match(headers, /Content-Security-Policy:.*object-src 'none'/);
  assert.match(headers, /Content-Security-Policy:.*frame-ancestors 'none'/);
});

test('deployed public pages do not load third-party scripts or stylesheets', () => {
  const files = [
    '../public/index.html',
    '../public/admin.html',
    '../public/pay.html',
    '../public/send-to.html',
    '../public/trust.html',
    '../public/video.html',
    '../public/onramp-demo.html',
    '../public/blog/index.html',
    '../build-blog.js',
  ].map((path) => readFileSync(new URL(path, import.meta.url), 'utf8'));
  const combined = files.join('\n');

  assert.doesNotMatch(combined, /<script[^>]+src=["']https?:\/\//i);
  assert.doesNotMatch(combined, /<link[^>]+rel=["']stylesheet["'][^>]+href=["']https?:\/\//i);
  assert.doesNotMatch(combined, /fonts\.googleapis|fonts\.gstatic/i);
});

test('README documents happy and unhappy paths for user activities', () => {
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');

  assert.match(readme, /Sender Happy Paths/);
  assert.match(readme, /Receiver Happy Paths/);
  assert.match(readme, /Unhappy Paths And Controls/);
  assert.match(readme, /Wrong network or token/);
  assert.match(readme, /Underpayment/);
  assert.match(readme, /Overpayment/);
  assert.match(readme, /Provider webhook success/);
  assert.match(readme, /Compliance OCR mismatch/);
});

test('sender name step resumes a captured transfer instead of restarting intake', async () => {
  const { store, triggerText } = wired;
  store.reset();

  // Complete draft (amount + currency + recipient already known) resumes
  // straight to the quote instead of re-asking for transfer details.
  await store.saveSession(104, {
    stage: 'awaiting_sender_name',
    pendingIntentData: { amountUsd: 50, toCurrency: 'NGN', recipientName: 'Ada' },
  });
  const ctx = createCtx({ chatId: 104, text: 'John' });
  await triggerText(ctx);

  assert.match(allReplyText(ctx), /Here's your transfer summary/);
  assert.match(allReplyText(ctx), /To: Ada/);
  const session = await store.getSession(104);
  assert.equal(session.stage, 'awaiting_verification');
  assert.equal(session.pendingIntentData, undefined);

  // Partial draft (recipient still missing) asks specifically for the
  // recipient — not a full restart of the intake conversation.
  await store.saveSession(105, {
    stage: 'awaiting_sender_name',
    pendingIntentData: { amountUsd: 50, toCurrency: 'NGN' },
  });
  const ctx2 = createCtx({ chatId: 105, text: 'Mary' });
  await triggerText(ctx2);

  assert.doesNotMatch(lastReplyText(ctx2), /Here's your transfer summary/);
  assert.match(lastReplyText(ctx2), /Who is receiving the \$50 in Nigeria\?/);
  const session2 = await store.getSession(105);
  assert.equal(session2.stage, 'awaiting_recipient_name');
});

test('send entrypoints collect transfer details before sender display name', async () => {
  const { store, triggerText, triggerAction } = wired;
  store.reset();

  // role_send button -> shows the transfer form, doesn't ask for sender name yet.
  const roleCtx = createCtx({ chatId: 106 });
  await triggerAction('role_send', roleCtx);
  assert.match(lastReplyText(roleCtx), /New Transfer/);
  assert.doesNotMatch(lastReplyText(roleCtx), /what name should the receiver see/i);
  assert.equal((await store.getSession(106)).stage, 'idle');

  // Typed "send" keyword -> same: the form, not a sender-name prompt.
  const textSendCtx = createCtx({ chatId: 107, text: 'send money' });
  await triggerText(textSendCtx);
  assert.match(lastReplyText(textSendCtx), /New Transfer/);
  assert.equal((await store.getSession(107)).stage, 'idle');

  // Once the form is filled in and submitted, *then* it asks for the
  // sender's display name (only when it isn't already known).
  await store.saveSession(108, {
    stage: 'idle',
    pendingIntentData: { amountUsd: 50, toCurrency: 'NGN', recipientName: 'Ada' },
  });
  const submitCtx = createCtx({ chatId: 108 });
  await triggerAction('form_submit', submitCtx);
  assert.match(lastReplyText(submitCtx), /what name should the receiver see/i);
  assert.equal((await store.getSession(108)).stage, 'awaiting_sender_name');
});

test('raw claim codes route to receiver claim flow before sender intake', async () => {
  const { store, triggerText } = wired;
  store.reset();
  const claim = makeClaim({ code: 'STL-RAW0001', status: 'funded' });
  store.claims.set(claim.code, claim);

  // senderName is intentionally unset: if sender-intent parsing ran first,
  // this text would be treated as free-form intake input instead.
  const ctx = createCtx({ chatId: 109, text: claim.code });
  await triggerText(ctx);

  assert.match(lastReplyText(ctx), /How would you like to receive it\?/);
  const session = await store.getSession(109);
  assert.equal(session.pendingClaimCode, claim.code);
});

test('legacy claim PIN values do not block payout selection unless PIN protection is enabled', async () => {
  const { store, processClaim } = wired;
  store.reset();
  const claim = makeClaim({
    code: 'STL-LEGACYPIN',
    status: 'funded',
    payoutDetails: { claimPin: '482913' },
  });
  store.claims.set(claim.code, claim);

  const claimCtx = createCtx({ chatId: 113 });
  await processClaim(claimCtx, claim.code);

  assert.match(lastReplyText(claimCtx), /How would you like to receive it\?/);
  assert.doesNotMatch(lastReplyText(claimCtx), /Enter the receiver PIN/);
  const session = await store.getSession(113);
  assert.equal(session.stage, 'awaiting_recipient_claim');
  assert.equal(session.pendingClaimCode, claim.code);
});

test('protected claim codes require the receiver PIN before payout selection', async () => {
  const { store, processClaim, triggerText } = wired;
  store.reset();
  const claim = makeClaim({
    code: 'STL-PIN001',
    status: 'funded',
    payoutDetails: { claimPin: '482913', requireClaimPin: 'true' },
  });
  store.claims.set(claim.code, claim);

  const claimCtx = createCtx({ chatId: 113 });
  await processClaim(claimCtx, claim.code);

  assert.match(lastReplyText(claimCtx), /Enter the receiver PIN/);
  assert.doesNotMatch(lastReplyText(claimCtx), /How would you like to receive it\?/);
  assert.deepEqual(await store.getSession(113), {
    stage: 'awaiting_claim_pin',
    pendingClaimCode: claim.code,
  });

  const wrongPinCtx = createCtx({ chatId: 113, text: '000000' });
  await triggerText(wrongPinCtx);
  assert.match(lastReplyText(wrongPinCtx), /PIN doesn't match/);
  assert.equal((await store.getSession(113)).stage, 'awaiting_claim_pin');

  const rightPinCtx = createCtx({ chatId: 113, text: '482913' });
  await triggerText(rightPinCtx);
  assert.match(lastReplyText(rightPinCtx), /How would you like to receive it\?/);
  const session = await store.getSession(113);
  assert.equal(session.stage, 'awaiting_recipient_claim');
  assert.equal(session.pendingClaimCode, claim.code);
  assert.equal(session.verifiedClaimPin, claim.code);
});

test('claim delivery email is branded html with text fallback', async () => {
  const { buildClaimEmail } = await import('../src/email');
  const result = buildClaimEmail({
    claimCode: 'STL-EMAIL01',
    amountUsd: 50,
    senderName: 'John',
    botUsername: 'settleysendbot',
    expectedLocalAmount: 75000,
    currency: 'NGN',
  });

  assert.match(result.subject, /John sent you money/);
  assert.match(result.text, /STL-EMAIL01/);
  assert.match(result.text, /t\.me\/settleysendbot\?start=claim_STL-EMAIL01/);
  assert.match(result.html, /Settley Send/);
  assert.match(result.html, /settleysend-logo/);
  assert.match(result.html, /STL-EMAIL01/);
});

test('funded payment references can recover claim code or refund sender wallet', async () => {
  const { store, triggerAction } = wired;
  store.reset();

  // Recover: turns a funded PAY- reference into a claim code the receiver can use.
  const payClaim = makeClaim({ code: 'PAY-ABC123', status: 'funded', sourceTxHash: '0xpay1' });
  store.claims.set(payClaim.code, payClaim);
  const recoverCtx = createCtx({ chatId: 110 });
  await triggerAction(`recover_payment_${payClaim.code}`, recoverCtx);

  assert.match(lastReplyText(recoverCtx), /Claim code generated/);
  assert.doesNotMatch(lastReplyText(recoverCtx), /Receiver PIN/);
  const updatedPayClaim = await store.getClaim(payClaim.code);
  assert.equal(updatedPayClaim?.status, 'claimed');
  assert.equal(updatedPayClaim?.payoutDetails?.generatedClaimCode?.startsWith('STL-'), true);
  assert.equal(updatedPayClaim?.payoutDetails?.generatedClaimPin, undefined);
  const generatedClaim = await store.getClaim(updatedPayClaim!.payoutDetails!.generatedClaimCode!);
  assert.equal(generatedClaim?.payoutDetails?.claimPin, undefined);

  // Refund: no recorded token breakdown -> queued for manual reconciliation
  // rather than silently failing or attempting an unsafe automatic refund.
  const payClaim2 = makeClaim({
    code: 'PAY-DEF456',
    status: 'funded',
    sourceTxHash: '0xpay2',
    payoutDetails: { payer: '0x1234567890123456789012345678901234567890' },
  });
  store.claims.set(payClaim2.code, payClaim2);
  const refundCtx = createCtx({ chatId: 111 });
  await triggerAction(`refund_payment_${payClaim2.code}`, refundCtx);

  assert.match(lastReplyText(refundCtx), /queued for manual reconciliation/);
  const updatedPayClaim2 = await store.getClaim(payClaim2.code);
  assert.equal(updatedPayClaim2?.status, 'refund_pending');
});

test('receiver claim flow only asks for code and payout destination', async () => {
  const { store, processClaim, triggerAction } = wired;
  store.reset();
  const claim = makeClaim({ code: 'STL-FLOW01', status: 'funded' });
  store.claims.set(claim.code, claim);

  const claimCtx = createCtx({ chatId: 112 });
  await processClaim(claimCtx, claim.code);
  const claimReply = lastReplyText(claimCtx);
  assert.match(claimReply, /How would you like to receive it\?/);

  const bankCtx = createCtx({ chatId: 112 });
  await triggerAction('payout_bank', bankCtx);
  const walletCtx = createCtx({ chatId: 112 });
  await triggerAction('payout_wallet', walletCtx);

  const forbidden = ['extra verification', 'relationship', 'purpose', 'source of funds'];
  for (const text of [claimReply, lastReplyText(bankCtx), lastReplyText(walletCtx)]) {
    for (const phrase of forbidden) {
      assert.equal(text.toLowerCase().includes(phrase), false, `Receiver flow should not mention "${phrase}"`);
    }
  }
  assert.match(lastReplyText(bankCtx), /bank name and account number/);
  assert.match(lastReplyText(walletCtx), /wallet address/);
});

test('failed bank payout keeps the claim in session so receiver can retry without re-entering code', async () => {
  const { store, triggerAction } = wired;
  store.reset();
  const claim = makeClaim({
    code: 'STL-BANKFAIL',
    status: 'funded',
    currency: 'KES',
    country: 'Kenya',
  });
  store.claims.set(claim.code, claim);
  await store.saveSession(114, {
    stage: 'awaiting_bank_confirmation',
    pendingClaimCode: claim.code,
    payoutMethod: 'bank',
    pendingBankDetails: {
      bank: 'KCB',
      accountNumber: '1234567890',
      accountName: 'Test Receiver',
    },
  });

  const confirmCtx = createCtx({ chatId: 114 });
  await triggerAction('confirm_bank_payout', confirmCtx);

  assert.match(lastReplyText(confirmCtx), /Something went wrong/);
  assert.equal((await store.getClaim(claim.code))?.status, 'funded');

  const retryCtx = createCtx({ chatId: 114 });
  await triggerAction('payout_bank', retryCtx);

  assert.match(lastReplyText(retryCtx), /Enter your bank name and account number/);
  const session = await store.getSession(114);
  assert.equal(session.pendingClaimCode, claim.code);
  assert.equal(session.stage, 'awaiting_payout_details');
});
