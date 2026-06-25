-- Persisted sender identity capture, required once a sender's crypto-funded
-- transfer exceeds the KYC threshold (see KYC_THRESHOLD_USD in
-- src/bot/payment-flow.ts). Keyed by Telegram chat id, independent of the
-- ephemeral `sessions` row so it survives /cancel and session expiry.
CREATE TABLE IF NOT EXISTS sender_kyc (
  chat_id BIGINT PRIMARY KEY,
  full_name TEXT NOT NULL,
  date_of_birth TEXT,
  country_of_residence TEXT,
  id_number TEXT NOT NULL,
  id_number_hash TEXT,
  id_number_last4 TEXT,
  phone TEXT,
  email TEXT,
  wallet_address TEXT,
  document_verified BOOLEAN NOT NULL DEFAULT false,
  sanctions_screened BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Keep this migration safe for databases where an earlier/manual branch
-- already created sender_kyc with fewer columns.
ALTER TABLE sender_kyc ADD COLUMN IF NOT EXISTS full_name TEXT;
ALTER TABLE sender_kyc ADD COLUMN IF NOT EXISTS date_of_birth TEXT;
ALTER TABLE sender_kyc ADD COLUMN IF NOT EXISTS country_of_residence TEXT;
ALTER TABLE sender_kyc ADD COLUMN IF NOT EXISTS id_number TEXT;
ALTER TABLE sender_kyc ADD COLUMN IF NOT EXISTS id_number_hash TEXT;
ALTER TABLE sender_kyc ADD COLUMN IF NOT EXISTS id_number_last4 TEXT;
ALTER TABLE sender_kyc ADD COLUMN IF NOT EXISTS phone TEXT;
ALTER TABLE sender_kyc ADD COLUMN IF NOT EXISTS email TEXT;
ALTER TABLE sender_kyc ADD COLUMN IF NOT EXISTS wallet_address TEXT;
ALTER TABLE sender_kyc ADD COLUMN IF NOT EXISTS document_verified BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE sender_kyc ADD COLUMN IF NOT EXISTS sanctions_screened BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE sender_kyc ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT now();

ALTER TABLE sender_kyc ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE sender_kyc FROM anon, authenticated;

-- Holds the in-progress KYC draft (full name captured, ID number pending)
-- while the sender works through the awaiting_kyc_name/awaiting_kyc_id
-- session stages.
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS pending_kyc_data JSONB;
