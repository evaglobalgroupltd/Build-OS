-- 0009: disputes. A client or contractor can dispute a milestone; an admin decides what happens to the money.
CREATE TABLE disputes (
  id                      TEXT PRIMARY KEY,
  project_id              TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  milestone_id            TEXT NOT NULL REFERENCES milestones(id) ON DELETE CASCADE,
  raised_by               TEXT NOT NULL REFERENCES users(id),
  raised_role             TEXT NOT NULL CHECK (raised_role IN ('owner','contractor')),
  reason                  TEXT NOT NULL,
  status                  TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','resolved')),
  milestone_status_before TEXT NOT NULL,
  resolution              TEXT CHECK (resolution IN ('release','refund','split','dismiss')),
  resolution_note         TEXT,
  contractor_bps          INTEGER CHECK (contractor_bps IS NULL OR (contractor_bps > 0 AND contractor_bps < 10000)),
  pay_kobo                INTEGER,
  refund_kobo             INTEGER,
  resolved_by             TEXT REFERENCES users(id),
  resolved_at             TEXT,
  created_at              TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at              TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
-- A milestone can have only one dispute open at a time.
CREATE UNIQUE INDEX idx_disputes_one_open ON disputes(milestone_id) WHERE status = 'open';
CREATE INDEX idx_disputes_project ON disputes(project_id, created_at);
CREATE INDEX idx_disputes_status ON disputes(status, created_at);

CREATE TABLE dispute_messages (
  id         TEXT PRIMARY KEY,
  dispute_id TEXT NOT NULL REFERENCES disputes(id) ON DELETE CASCADE,
  author_id  TEXT NOT NULL REFERENCES users(id),
  body       TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX idx_dispute_messages ON dispute_messages(dispute_id, created_at);
