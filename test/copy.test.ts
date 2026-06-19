import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { readSrcText } from './helpers/src-text';

test('sender flow does not ask for relationship or purpose before payment', () => {
  const source = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
  const forbiddenSenderCopy = [
    'Recipient name, relationship, purpose',
    'Before payment, please tell me who is receiving the money and why',
    'Before payment, tell me who is receiving the money and why',
    'Ada Okafor, mother, family support',
  ];

  for (const copy of forbiddenSenderCopy) {
    assert.equal(source.includes(copy), false, `Unexpected sender hard-stop copy: ${copy}`);
  }
});

test('payment confirmation and payout paths do not use simulation/demo fallbacks', () => {
  const source = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
  const forbiddenFlowCopy = [
    '0xSIMULATED...',
    'Demo payout recorded.',
    'For demo purposes, simulate a successful payment detection',
  ];

  for (const copy of forbiddenFlowCopy) {
    assert.equal(source.includes(copy), false, `Unexpected simulated/demo flow copy: ${copy}`);
  }
});

test('sender intake does not hardcode narrow transfer examples', () => {
  const source = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
  const forbiddenSenderExamples = [
    'Send $50 to Mum in Lagos',
    'Send 100 dollars to my brother in Kenya',
    'Send $50 to Ada in Nigeria',
    'send 50 dollars to my mom in Kenya',
    'enviar 100 dólares a Ada en Nigeria',
  ];

  for (const copy of forbiddenSenderExamples) {
    assert.equal(source.includes(copy), false, `Unexpected hardcoded sender example: ${copy}`);
  }
});

test('payment links use the clean pay route so query params survive static hosting', () => {
  const source = readSrcText();

  assert.equal(source.includes('/pay.html?'), false, 'Payment links must not use /pay.html because static hosting redirects it and drops query params');
  assert.equal(source.includes('/pay?'), true, 'Payment links should target the clean /pay route with query params');
});

test('payment page keeps copy-address flow through deterministic deposit addresses', () => {
  const source = readFileSync(new URL('../public/pay.html', import.meta.url), 'utf8');

  assert.match(source, /\/api\/payment-address/);
  assert.doesNotMatch(source, /id="methodAddress"[^>]*disabled/);
  assert.doesNotMatch(source, /Manual address payments are not active/);
});

test('sender name step resumes a captured transfer instead of restarting intake', () => {
  const source = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
  const senderNameBlock = source.slice(
    source.indexOf("if (s.stage === 'awaiting_sender_name')"),
    source.indexOf('// --- Missing recipient continuation ---')
  );

  assert.match(senderNameBlock, /const draft = s\.pendingIntentData;/);
  assert.match(senderNameBlock, /await processQuote\(ctx, draft\.amountUsd, code, draft\.recipientName\);/);
  assert.match(senderNameBlock, /s\.pendingIntentData = undefined;/);
});

test('send entrypoints collect transfer details before sender display name', () => {
  const source = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
  const roleSendBlock = source.slice(
    source.indexOf("bot.action('role_send'"),
    source.indexOf("bot.action('role_send'") + 300  // Just the role_send handler
  );
  const textSendBlock = source.slice(
    source.indexOf("if (/^(send|send money|send funds|new transfer|start over|restart)$/i.test(normalizedText))"),
    source.indexOf("if (/^(send|send money|send funds|new transfer|start over|restart)$/i.test(normalizedText))") + 500  // Just the text send handler
  );
  const formSubmitBlock = source.slice(
    source.indexOf("bot.action('form_submit'"),
    source.indexOf("bot.action('form_submit'") + 1000  // Just the form_submit handler
  );

  assert.match(roleSendBlock, /s\.stage = 'idle';/);
  assert.match(roleSendBlock, /showTransferForm/);
  assert.doesNotMatch(roleSendBlock, /awaiting_sender_name/);
  assert.match(textSendBlock, /next\.stage = 'idle';/);
  assert.match(textSendBlock, /transferDetailsReply|showTransferForm/);
  assert.doesNotMatch(textSendBlock, /awaiting_sender_name/);
  // Form submit should check for sender name before processing quote
  assert.match(formSubmitBlock, /awaiting_sender_name/);
  assert.match(formSubmitBlock, /senderNameReply/);
});

test('raw claim codes route to receiver claim flow before sender intake', () => {
  const source = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
  const textHandlerBlock = source.slice(
    source.indexOf("bot.on('text'"),
    source.indexOf('// --- Sender onboarding input ---')
  );
  const rawClaimIndex = textHandlerBlock.indexOf('rawClaimCodeMatch');
  const senderCommandIndex = textHandlerBlock.indexOf("send|send money|send funds");

  assert.notEqual(rawClaimIndex, -1, 'Expected text handler to detect raw STL claim codes');
  assert.notEqual(senderCommandIndex, -1, 'Expected sender command branch to still exist');
  assert.equal(rawClaimIndex < senderCommandIndex, true, 'Raw claim codes must be processed before sender intake branches');
  assert.match(textHandlerBlock, /await processClaim\(ctx, rawClaimCodeMatch\[1\]\.toUpperCase\(\)\);/);
});

test('claim delivery email is branded html with text fallback', () => {
  const source = readSrcText();

  assert.match(source, /function buildClaimEmail/);
  assert.match(source, /html:/);
  assert.match(source, /Settley Send/);
  assert.match(source, /settleysend-logo/);
  assert.match(source, /sendEmail\(emailPayload\.to, emailPayload\.subject, emailPayload\.text, emailPayload\.html\)/);
});

test('funded payment references can recover claim code or refund sender wallet', () => {
  const source = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');

  assert.equal(source.includes('`recover_payment_${claim.code}`'), true);
  assert.equal(source.includes('`refund_payment_${claim.code}`'), true);
  assert.equal(source.includes("bot.action(/^recover_payment_(PAY-.+)$/"), true);
  assert.equal(source.includes("bot.action(/^refund_payment_(PAY-.+)$/"), true);
  assert.match(source, /executeWalletRefundPlan/);
  assert.match(source, /refund_pending/);
});

test('receiver claim flow only asks for code and payout destination', () => {
  const source = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
  const claimBlock = source.slice(
    source.indexOf('async function processClaim'),
    source.indexOf('// ---- Claim command')
  );
  const payoutBlock = source.slice(
    source.indexOf('function payoutHandler'),
    source.indexOf('// ---- Text handler')
  );

  for (const forbidden of ['extra verification', 'relationship', 'purpose', 'source of funds']) {
    assert.equal(claimBlock.toLowerCase().includes(forbidden), false, `Receiver claim copy should not ask for ${forbidden}`);
    assert.equal(payoutBlock.toLowerCase().includes(forbidden), false, `Receiver payout copy should not ask for ${forbidden}`);
  }
  assert.match(claimBlock, /How would you like to receive it\?/);
  assert.match(payoutBlock, /bank details|wallet address|phone number|virtual Visa card/s);
});
