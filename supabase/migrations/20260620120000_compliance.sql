-- Compliance verification records: one row per sender chat, holding only
-- the minimal identity fields Settley itself stores. Government ID numbers,
-- document images, and biometric data must NOT be added to this table —
-- they stay with whichever KYC vendor is eventually chosen
-- (see docs/kyc-aml-policy.md §18, data protection).
CREATE TABLE IF NOT EXISTS compliance_records (
  chat_id BIGINT PRIMARY KEY,
  tier TEXT NOT NULL DEFAULT 'unverified',
  status TEXT NOT NULL DEFAULT 'none',
  provider TEXT NOT NULL,
  external_ref TEXT,
  notes TEXT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS compliance_records_status_idx ON compliance_records (status);

-- Append-only audit trail of every compliance gate decision (allow/warn/
-- block), independent of a record's current status. Required for the
-- 5-year recordkeeping commitment in docs/kyc-aml-policy.md §17 — a later
-- status change must not erase what was decided and why at the time.
CREATE TABLE IF NOT EXISTS compliance_decisions (
  id BIGSERIAL PRIMARY KEY,
  chat_id BIGINT NOT NULL,
  amount_usd NUMERIC NOT NULL,
  allowed BOOLEAN NOT NULL,
  flagged BOOLEAN NOT NULL,
  reason TEXT NOT NULL,
  enforcement TEXT NOT NULL,
  payment_reference TEXT,
  created_at BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS compliance_decisions_chat_id_idx ON compliance_decisions (chat_id);
CREATE INDEX IF NOT EXISTS compliance_decisions_created_at_idx ON compliance_decisions (created_at);
