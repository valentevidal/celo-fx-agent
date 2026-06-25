-- Extends sender_kyc to capture phone + email alongside name/ID (per the
-- GDPR-compliant identity capture tool — see src/crypto-util.ts). full_name,
-- id_number, phone, and email are now encrypted ciphertext (AES-256-GCM,
-- encryptPii) rather than plaintext; existing rows written before this
-- change predate encryption and must be re-captured or backfilled manually.
-- id_number_hash is a one-way HMAC-SHA256 (hashPii) for deduplication
-- without ever exposing the plaintext ID number.
ALTER TABLE sender_kyc ADD COLUMN IF NOT EXISTS id_number_hash TEXT;
ALTER TABLE sender_kyc ADD COLUMN IF NOT EXISTS phone TEXT;
ALTER TABLE sender_kyc ADD COLUMN IF NOT EXISTS email TEXT;
ALTER TABLE sender_kyc ADD COLUMN IF NOT EXISTS document_verified BOOLEAN NOT NULL DEFAULT false;

CREATE INDEX IF NOT EXISTS sender_kyc_id_number_hash_idx ON sender_kyc (id_number_hash);
