import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const originalCwd = process.cwd();
const dbDir = mkdtempSync(join(tmpdir(), 'settley-state-'));
process.chdir(dbDir);

test.after(() => {
  process.chdir(originalCwd);
  rmSync(dbDir, { recursive: true, force: true });
});

test('persists sender verification and pending payment data before a claim exists', async () => {
  const { getSession, getClaim } = await import('../src/state');
  const chatId = 901001;

  const session = getSession(chatId);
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

  const reloaded = getSession(chatId);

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
  assert.equal(getClaim('STL-PHANTOM'), undefined);
});

test('persists partial sender intent while waiting for recipient name', async () => {
  const { getSession } = await import('../src/state');
  const chatId = 901002;

  const session = getSession(chatId);
  session.senderName = 'Temisan Gerrard';
  session.stage = 'awaiting_recipient_name';
  session.amountUsd = 50;
  session.currencyCode = 'NGN';
  session.country = 'Nigeria';

  const reloaded = getSession(chatId);

  assert.equal(reloaded.senderName, 'Temisan Gerrard');
  assert.equal(reloaded.stage, 'awaiting_recipient_name');
  assert.equal(reloaded.amountUsd, 50);
  assert.equal(reloaded.currencyCode, 'NGN');
  assert.equal(reloaded.country, 'Nigeria');
});

test('generates short claim codes in STL-XXXX format', async () => {
  const { generateClaimCode } = await import('../src/state');
  const code = generateClaimCode();
  assert.match(code, /^STL-[A-F0-9]{4}$/);
});
