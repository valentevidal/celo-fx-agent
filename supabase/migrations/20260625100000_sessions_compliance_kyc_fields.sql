-- Add pending_compliance_data and pending_kyc_data JSONB columns to sessions table
-- These store the draft compliance identity data and KYC capture data during the
-- multi-step identity verification flows.

ALTER TABLE sessions ADD COLUMN IF NOT EXISTS pending_compliance_data JSONB;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS pending_kyc_data JSONB;
