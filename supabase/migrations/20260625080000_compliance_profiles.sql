-- Compliance profile and review state for over-threshold sender checks.
--
-- This is not a full automated KYC provider integration. It stores the
-- minimum identity-review packet needed to gate high-value crypto-funded
-- transfers while keeping raw government ID numbers out of the database.
CREATE TABLE IF NOT EXISTS compliance_profiles (
  chat_id BIGINT PRIMARY KEY,
  full_name TEXT NOT NULL,
  date_of_birth DATE NOT NULL,
  country_of_residence TEXT NOT NULL,
  id_number_hash TEXT NOT NULL,
  id_number_last4 TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending_review'
    CHECK (status IN ('pending_review', 'approved', 'rejected', 'blocked')),
  risk_reason TEXT,
  provider TEXT NOT NULL DEFAULT 'manual',
  provider_reference TEXT,
  screening_result JSONB,
  reviewed_by TEXT,
  reviewed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Idempotent hardening for environments where this table already exists from
-- an earlier branch/manual Supabase push.
ALTER TABLE compliance_profiles ADD COLUMN IF NOT EXISTS full_name TEXT;
ALTER TABLE compliance_profiles ADD COLUMN IF NOT EXISTS date_of_birth DATE;
ALTER TABLE compliance_profiles ADD COLUMN IF NOT EXISTS country_of_residence TEXT;
ALTER TABLE compliance_profiles ADD COLUMN IF NOT EXISTS id_number_hash TEXT;
ALTER TABLE compliance_profiles ADD COLUMN IF NOT EXISTS id_number_last4 TEXT;
ALTER TABLE compliance_profiles ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'pending_review';
ALTER TABLE compliance_profiles ADD COLUMN IF NOT EXISTS risk_reason TEXT;
ALTER TABLE compliance_profiles ADD COLUMN IF NOT EXISTS provider TEXT NOT NULL DEFAULT 'manual';
ALTER TABLE compliance_profiles ADD COLUMN IF NOT EXISTS provider_reference TEXT;
ALTER TABLE compliance_profiles ADD COLUMN IF NOT EXISTS screening_result JSONB;
ALTER TABLE compliance_profiles ADD COLUMN IF NOT EXISTS reviewed_by TEXT;
ALTER TABLE compliance_profiles ADD COLUMN IF NOT EXISTS reviewed_at TIMESTAMPTZ;
ALTER TABLE compliance_profiles ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT now();
ALTER TABLE compliance_profiles ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now();

ALTER TABLE compliance_profiles ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE compliance_profiles FROM anon, authenticated;

CREATE INDEX IF NOT EXISTS compliance_profiles_status_idx
  ON compliance_profiles (status, updated_at DESC);

CREATE INDEX IF NOT EXISTS compliance_profiles_country_idx
  ON compliance_profiles (country_of_residence);

-- In-progress identity-review draft while the Telegram flow asks for name,
-- DOB, country, and ID number across separate messages.
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS pending_compliance_data JSONB;
