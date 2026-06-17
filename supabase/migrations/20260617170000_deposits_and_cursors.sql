-- Deposits ledger: every inbound transfer to the escrow wallet, matched
-- or not. Unmatched rows are the admin's "orphaned funds" view — money
-- in escrow with no linked claim. Idempotent on (tx_hash, log_index).
CREATE TABLE IF NOT EXISTS deposits (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  detected_at BIGINT NOT NULL,             -- epoch ms
  chain TEXT NOT NULL,                      -- celo | arbitrum | base | solana
  token TEXT NOT NULL,                      -- USDC | USDT | ...
  amount_raw TEXT NOT NULL,                 -- raw units (string, avoids bigint loss)
  amount_usd NUMERIC(14,6) NOT NULL,
  from_address TEXT NOT NULL,
  tx_hash TEXT NOT NULL,
  log_index INT,                            -- null for Solana (no log index)
  matched_claim_code TEXT,                  -- FK-ish to claims.code, nullable while unmatched
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Idempotency: the same transfer event should only be recorded once.
-- For EVM, (tx_hash, log_index) is unique. For Solana (log_index null),
-- (tx_hash, chain) covers it since one signature = one transfer here.
CREATE UNIQUE INDEX IF NOT EXISTS deposits_tx_log_idx
  ON deposits (tx_hash, log_index);
CREATE UNIQUE INDEX IF NOT EXISTS deposits_tx_chain_idx
  ON deposits (tx_hash, chain)
  WHERE log_index IS NULL;

CREATE INDEX IF NOT EXISTS deposits_matched_idx ON deposits (matched_claim_code);
CREATE INDEX IF NOT EXISTS deposits_unmatched_idx ON deposits (detected_at)
  WHERE matched_claim_code IS NULL;
CREATE INDEX IF NOT EXISTS deposits_from_idx ON deposits (from_address);

-- Scan cursors: replaces the file-based last_blocks.json. Atomic UPSERT,
-- no lost updates across concurrent scans.
CREATE TABLE IF NOT EXISTS scan_cursors (
  chain TEXT PRIMARY KEY,
  last_block NUMERIC(20,0) NOT NULL,        -- NUMERIC to hold full uint256 block numbers
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
