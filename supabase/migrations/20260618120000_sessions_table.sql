-- Ephemeral per-chat session state for the Telegram bot.
--
-- This replaces the former local SQLite `sessions` table. All state now lives
-- in Supabase so it survives instance restarts/redeploys on Fly and there is a
-- single source of truth (see AGENTS.md: no local database, Supabase only).
--
-- chat_id is the Telegram chat id (one row per active conversation).
-- Nested draft objects are stored as JSONB. bigint JS values (amount_in/min_out)
-- are stored as TEXT and stringified on read.
CREATE TABLE IF NOT EXISTS sessions (
  chat_id BIGINT PRIMARY KEY,
  stage TEXT NOT NULL DEFAULT 'idle',
  language TEXT,
  amount_usd NUMERIC(14, 4),
  amount_in TEXT,
  min_out TEXT,
  expected_out NUMERIC(20, 8),
  currency_code TEXT,
  c_token TEXT,
  country TEXT,
  token_out TEXT,
  exchange_provider TEXT,
  exchange_id TEXT,
  sender_name TEXT,
  selected_chain TEXT,
  pending_claim_code TEXT,
  payout_method TEXT,
  pending_intent_data JSONB,
  pending_verification_data JSONB,
  pending_payment_data JSONB,
  pending_bank_details JSONB,
  referred_by TEXT,
  verified_claim_pin TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS sessions_stage_idx ON sessions (stage);
