-- Settley Send claims table
CREATE TABLE IF NOT EXISTS claims (
  code TEXT PRIMARY KEY,
  sender_chat_id BIGINT NOT NULL,
  sender_name TEXT,
  amount_usd NUMERIC(14, 4) NOT NULL,
  source_chain TEXT,
  source_token TEXT,
  source_tx_hash TEXT,
  currency TEXT NOT NULL,
  country TEXT NOT NULL,
  expected_local_amount NUMERIC(14, 4),
  rate NUMERIC(20, 8),
  status TEXT NOT NULL DEFAULT 'pending',
  payment_link TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL,
  payout_method TEXT,
  payout_details JSONB
);

CREATE INDEX IF NOT EXISTS claims_sender_chat_id_idx ON claims (sender_chat_id);
CREATE INDEX IF NOT EXISTS claims_status_idx ON claims (status);
CREATE INDEX IF NOT EXISTS claims_source_tx_hash_idx ON claims (source_tx_hash);
CREATE INDEX IF NOT EXISTS claims_created_at_idx ON claims (created_at DESC);
