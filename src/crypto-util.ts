import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'crypto';
import { config } from './config';

// AES-256-GCM at-rest encryption for sender PII (KYC name/ID/phone/email).
// Reversible — needed so we can still show/contact the sender for legitimate
// compliance or support purposes — unlike a one-way hash, which can only ever
// be compared, never displayed.
const ALGO = 'aes-256-gcm';
const IV_LENGTH = 12;

function getKey(): Buffer {
  const hex = config.KYC_ENCRYPTION_KEY;
  if (!hex) {
    throw new Error('KYC_ENCRYPTION_KEY is required to encrypt/decrypt sender PII');
  }
  const key = Buffer.from(hex, 'hex');
  if (key.length !== 32) {
    throw new Error('KYC_ENCRYPTION_KEY must be a 64-character hex string (32 bytes). Generate one with: openssl rand -hex 32');
  }
  return key;
}

/** Encrypt a PII value for storage. Output is `iv.authTag.ciphertext`, each base64. */
export function encryptPii(plaintext: string): string {
  const iv = randomBytes(IV_LENGTH);
  const cipher = createCipheriv(ALGO, getKey(), iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return [iv, authTag, ciphertext].map((b) => b.toString('base64')).join('.');
}

/** Decrypt a value produced by encryptPii. Throws if the payload was tampered with. */
export function decryptPii(payload: string): string {
  const [ivB64, tagB64, ctB64] = payload.split('.');
  if (!ivB64 || !tagB64 || !ctB64) {
    throw new Error('Malformed encrypted PII payload');
  }
  const decipher = createDecipheriv(ALGO, getKey(), Buffer.from(ivB64, 'base64'));
  decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
  const plaintext = Buffer.concat([decipher.update(Buffer.from(ctB64, 'base64')), decipher.final()]);
  return plaintext.toString('utf8');
}

/**
 * One-way HMAC-SHA256 hash for matching/deduplicating a PII value (e.g. an ID
 * number) without ever storing or exposing it in reversible form. Same input
 * always yields the same hash; the hash cannot be turned back into the value.
 */
export function hashPii(value: string): string {
  return createHmac('sha256', getKey()).update(value.trim().toLowerCase()).digest('hex');
}
