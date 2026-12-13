-- 0010: identity and business verification (KYC). People upload documents, submit them, and an admin decides.
-- users.verification_status already exists (unverified, pending, verified, rejected, resubmission_required).
ALTER TABLE users ADD COLUMN verification_note TEXT;
ALTER TABLE users ADD COLUMN verification_submitted_at TEXT;

CREATE TABLE verification_documents (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  doc_type   TEXT NOT NULL CHECK (doc_type IN ('national_id','passport','drivers_license','voters_card','proof_of_address','business_registration','professional_license')),
  file_key   TEXT NOT NULL,
  file_type  TEXT NOT NULL,
  file_size  INTEGER NOT NULL,
  status     TEXT NOT NULL DEFAULT 'uploaded' CHECK (status IN ('uploaded','approved','rejected')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (user_id, doc_type)
);
CREATE INDEX idx_users_verification ON users(verification_status, verification_submitted_at);
