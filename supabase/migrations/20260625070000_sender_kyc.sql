-- Persisted sender identity capture, required once a sender's crypto-funded
-- transfer exceeds the KYC threshold (see KYC_THRESHOLD_USD in
-- src/bot/payment-flow.ts). Keyed by Telegram chat id, independent of the
-- ephemeral `sessions` row so it survives /cancel and session expiry.
CREATE TABLE IF NOT EXISTS sender_kyc (
  chat_id BIGINT PRIMARY KEY,
  full_name TEXT NOT NULL,
  id_number TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Holds the in-progress KYC draft (full name captured, ID number pending)
-- while the sender works through the awaiting_kyc_name/awaiting_kyc_id
-- session stages.
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS pending_kyc_data JSONB;
