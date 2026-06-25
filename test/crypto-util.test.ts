import assert from 'node:assert/strict';
import test from 'node:test';

process.env.TELEGRAM_BOT_TOKEN ||= 'test-telegram-token';
process.env.KYC_ENCRYPTION_KEY ||= '0'.repeat(64);

test('encryptPii/decryptPii round-trips a value', async () => {
  const { encryptPii, decryptPii } = await import('../src/crypto-util');

  const ciphertext = encryptPii('Jane Doe');
  assert.notEqual(ciphertext, 'Jane Doe');
  assert.equal(decryptPii(ciphertext), 'Jane Doe');
});

test('encryptPii produces a different ciphertext each time (random IV)', async () => {
  const { encryptPii } = await import('../src/crypto-util');

  assert.notEqual(encryptPii('Jane Doe'), encryptPii('Jane Doe'));
});

test('decryptPii throws if the ciphertext is tampered with', async () => {
  const { encryptPii, decryptPii } = await import('../src/crypto-util');

  const ciphertext = encryptPii('Jane Doe');
  const [iv, tag, ct] = ciphertext.split('.');
  const tampered = [iv, tag, Buffer.from('tampered-ciphertext').toString('base64')].join('.');

  assert.throws(() => decryptPii(tampered));
});

test('hashPii is deterministic and case/whitespace-insensitive', async () => {
  const { hashPii } = await import('../src/crypto-util');

  assert.equal(hashPii('A1234567'), hashPii('a1234567'));
  assert.equal(hashPii('A1234567'), hashPii('  A1234567  '));
  assert.notEqual(hashPii('A1234567'), hashPii('B7654321'));
});
