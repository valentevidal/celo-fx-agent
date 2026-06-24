import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

// Sessions now live in Supabase (no local SQLite), so every session test needs
// the same SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY gate the claim tests use.
const SUPABASE_AVAILABLE = !!(process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY);

test('financial claims and deposits have no permanent-delete cleanup path', async () => {
  const state = await import('../src/state');
  const indexSource = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');

  assert.equal('purgeStaleExpiredClaims' in state, false);
  assert.equal('purgeDustDeposits' in state, false);
  assert.doesNotMatch(indexSource, /purgeStaleExpiredClaims|purgeDustDeposits|\[cleanup\] purged/);
});

test('prevents reusing a source transaction hash across different claims', { skip: !SUPABASE_AVAILABLE }, async () => {
  const { setClaim, markClaimFundedFromPending, getClaimBySourceTxHash } = await import('../src/state');
  const now = Date.now();

  await setClaim('PAY-A', {
    id: 'PAY-A',
    code: 'PAY-A',
    senderChatId: 1,
    amountUsd: 50,
    sourceChain: 'celo',
    sourceToken: 'USDT',
    sourceTxHash: '',
    currency: 'NGN',
    country: 'Nigeria',
    status: 'pending',
    paymentLink: 'https://example.com/pay-a',
    createdAt: now,
    expiresAt: now + 60_000,
  });

  await setClaim('PAY-B', {
    id: 'PAY-B',
    code: 'PAY-B',
    senderChatId: 2,
    amountUsd: 50,
    sourceChain: 'celo',
    sourceToken: 'USDT',
    sourceTxHash: '',
    currency: 'NGN',
    country: 'Nigeria',
    status: 'pending',
    paymentLink: 'https://example.com/pay-b',
    createdAt: now,
    expiresAt: now + 60_000,
  });

  const first = await markClaimFundedFromPending('PAY-A', 'celo', 'USDT', '0xabc123');
  const second = await markClaimFundedFromPending('PAY-B', 'celo', 'USDT', '0xabc123');

  assert.equal(first, true);
  assert.equal(second, false);
  assert.equal((await getClaimBySourceTxHash('0xabc123'))?.code, 'PAY-A');
});

test('locks wallet payout only once from funded status', { skip: !SUPABASE_AVAILABLE }, async () => {
  const { setClaim, lockClaimForPayout, getClaim } = await import('../src/state');
  const now = Date.now();

  await setClaim('STL-LOCKCHECK01', {
    id: 'STL-LOCKCHECK01',
    code: 'STL-LOCKCHECK01',
    senderChatId: 3,
    amountUsd: 75,
    sourceChain: 'celo',
    sourceToken: 'USDT',
    sourceTxHash: '0xlocktx',
    currency: 'NGN',
    country: 'Nigeria',
    status: 'funded',
    paymentLink: 'https://example.com/claim-lock',
    createdAt: now,
    expiresAt: now + 60_000,
  });

  const first = await lockClaimForPayout('STL-LOCKCHECK01', 'wallet', {
    address: '0x742d35Cc6634C0532925a3b844Bc454e4438f44e',
  });
  const second = await lockClaimForPayout('STL-LOCKCHECK01', 'wallet', {
    address: '0x742d35Cc6634C0532925a3b844Bc454e4438f44e',
  });

  assert.equal(first, true);
  assert.equal(second, false);
  assert.equal((await getClaim('STL-LOCKCHECK01'))?.status, 'paying');
});

test('persists sender verification and pending payment data before a claim exists', { skip: !SUPABASE_AVAILABLE }, async () => {
  const { getSession, saveSession } = await import('../src/state');
  const chatId = 901001;

  const session = await getSession(chatId);
  session.senderName = 'Temisan Gerrard';
  session.stage = 'awaiting_verification';
  session.pendingVerificationData = {
    amountUsd: 50,
    toCurrency: 'NGN',
    country: 'Nigeria',
    expectedOut: 75000,
    rate: 1500,
    senderName: 'Temisan Gerrard',
    recipientName: 'Ada Okafor',
  };
  session.stage = 'awaiting_payment';
  session.pendingPaymentData = session.pendingVerificationData;
  await saveSession(chatId, session);

  const reloaded = await getSession(chatId);

  assert.equal(reloaded.stage, 'awaiting_payment');
  assert.deepEqual(reloaded.pendingPaymentData, {
    amountUsd: 50,
    toCurrency: 'NGN',
    country: 'Nigeria',
    expectedOut: 75000,
    rate: 1500,
    senderName: 'Temisan Gerrard',
    recipientName: 'Ada Okafor',
  });
  assert.equal(reloaded.senderName, 'Temisan Gerrard');
  assert.equal(reloaded.pendingClaimCode, undefined);
});

test('persists partial sender intent while waiting for recipient name', { skip: !SUPABASE_AVAILABLE }, async () => {
  const { getSession, saveSession } = await import('../src/state');
  const chatId = 901002;

  const session = await getSession(chatId);
  session.senderName = 'Temisan Gerrard';
  session.stage = 'awaiting_recipient_name';
  session.amountUsd = 50;
  session.currencyCode = 'NGN';
  session.country = 'Nigeria';
  await saveSession(chatId, session);

  const reloaded = await getSession(chatId);

  assert.equal(reloaded.senderName, 'Temisan Gerrard');
  assert.equal(reloaded.stage, 'awaiting_recipient_name');
  assert.equal(reloaded.amountUsd, 50);
  assert.equal(reloaded.currencyCode, 'NGN');
  assert.equal(reloaded.country, 'Nigeria');
});

test('persists conversational sender intent draft between messages', { skip: !SUPABASE_AVAILABLE }, async () => {
  const { getSession, saveSession } = await import('../src/state');
  const chatId = 901003;

  const session = await getSession(chatId);
  session.stage = 'idle';
  session.pendingIntentData = {
    amountUsd: 50,
    recipientName: 'mum',
  };
  await saveSession(chatId, session);

  const reloaded = await getSession(chatId);

  assert.equal(reloaded.stage, 'idle');
  assert.deepEqual(reloaded.pendingIntentData, {
    amountUsd: 50,
    recipientName: 'mum',
  });
});

test('generates high-entropy claim codes in STL-<12 hex> format', { skip: !SUPABASE_AVAILABLE }, async () => {
  const { generateClaimCode } = await import('../src/state');
  const code = await generateClaimCode();
  assert.match(code, /^STL-[A-F0-9]{12}$/);
});
