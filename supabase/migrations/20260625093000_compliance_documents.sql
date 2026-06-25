-- Private compliance document storage metadata.
-- Uploaded ID files are stored in Supabase Storage; this table stores only
-- metadata, redacted OCR evidence, and match results used for manual review.

INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
  'compliance-documents',
  'compliance-documents',
  false,
  8388608,
  ARRAY['image/jpeg', 'image/png', 'image/webp']
)
ON CONFLICT (id) DO UPDATE SET
  public = EXCLUDED.public,
  file_size_limit = EXCLUDED.file_size_limit,
  allowed_mime_types = EXCLUDED.allowed_mime_types;

CREATE TABLE IF NOT EXISTS compliance_documents (
  id UUID PRIMARY KEY,
  chat_id BIGINT NOT NULL,
  storage_bucket TEXT NOT NULL DEFAULT 'compliance-documents',
  storage_path TEXT NOT NULL,
  original_file_name TEXT,
  mime_type TEXT NOT NULL,
  file_size BIGINT NOT NULL,
  ocr_status TEXT NOT NULL CHECK (ocr_status IN ('pending', 'completed', 'failed')),
  ocr_text_hash TEXT,
  ocr_text_excerpt TEXT,
  match_status TEXT NOT NULL CHECK (match_status IN ('matched', 'mismatch', 'needs_review')),
  match_result JSONB,
  retention_expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS compliance_documents_chat_id_idx ON compliance_documents (chat_id);
CREATE INDEX IF NOT EXISTS compliance_documents_retention_idx ON compliance_documents (retention_expires_at);

ALTER TABLE compliance_documents ENABLE ROW LEVEL SECURITY;
