-- 0012: bidding. A client opens a project for bids (a "tender"), contractors bid once each, and the client awards one.
CREATE TABLE tenders (
  id             TEXT PRIMARY KEY,
  project_id     TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  status         TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','awarded','closed')),
  brief          TEXT,
  budget_kobo    INTEGER CHECK (budget_kobo IS NULL OR budget_kobo >= 0),
  -- The last day bids are accepted, as YYYY-MM-DD (inclusive).
  deadline       TEXT,
  awarded_bid_id TEXT,
  opened_by      TEXT NOT NULL REFERENCES users(id),
  created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  closed_at      TEXT,
  updated_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
-- A project can have only one tender open at a time.
CREATE UNIQUE INDEX idx_tenders_one_open ON tenders(project_id) WHERE status = 'open';
CREATE INDEX idx_tenders_status ON tenders(status, created_at);

CREATE TABLE bids (
  id            TEXT PRIMARY KEY,
  tender_id     TEXT NOT NULL REFERENCES tenders(id) ON DELETE CASCADE,
  contractor_id TEXT NOT NULL REFERENCES users(id),
  amount_kobo   INTEGER NOT NULL CHECK (amount_kobo > 0),
  duration_days INTEGER NOT NULL CHECK (duration_days > 0 AND duration_days <= 3650),
  proposal      TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'submitted' CHECK (status IN ('submitted','shortlisted','withdrawn','awarded','rejected')),
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  -- One bid per contractor per tender. Changing a bid edits this row.
  UNIQUE (tender_id, contractor_id)
);
CREATE INDEX idx_bids_contractor ON bids(contractor_id, created_at);
