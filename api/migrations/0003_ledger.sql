-- 0003: the money ledger (double entry), payments and payouts. All amounts are integer kobo.
--
-- Rules the DATABASE enforces, so no bug in the app can break them:
--   * Postings and journal entries are append-only (updates and deletes are refused).
--   * Account balances are kept in step with postings by a trigger.
--   * Every account except the two "external" ones refuses to go below zero.
--   * Each journal entry has a unique idempotency key, so a retried request cannot move money twice.
-- The app additionally guarantees that the postings of each entry add up to exactly zero.

CREATE TABLE ledger_accounts (
  id            TEXT PRIMARY KEY,
  kind          TEXT NOT NULL CHECK (kind IN ('user_wallet','project_escrow','platform_fees','external_funding','external_payout')),
  owner_user_id TEXT REFERENCES users(id),
  project_id    TEXT REFERENCES projects(id),
  balance_kobo  INTEGER NOT NULL DEFAULT 0,
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  -- Real accounts can never overdraw. The external accounts represent "the outside world", so they go negative.
  CHECK (kind IN ('external_funding','external_payout') OR balance_kobo >= 0)
);
CREATE UNIQUE INDEX uq_wallet_per_user ON ledger_accounts(owner_user_id) WHERE kind = 'user_wallet';
CREATE UNIQUE INDEX uq_escrow_per_project ON ledger_accounts(project_id) WHERE kind = 'project_escrow';

-- Fixed system accounts.
INSERT INTO ledger_accounts (id, kind) VALUES
  ('sys-external-funding', 'external_funding'),
  ('sys-external-payout',  'external_payout'),
  ('sys-platform-fees',    'platform_fees');

CREATE TABLE journal_entries (
  id              TEXT PRIMARY KEY,
  kind            TEXT NOT NULL CHECK (kind IN
                    ('wallet_funding','escrow_funding','milestone_release','escrow_refund','withdrawal','withdrawal_reversal')),
  project_id      TEXT REFERENCES projects(id),
  milestone_id    TEXT REFERENCES milestones(id),
  user_id         TEXT REFERENCES users(id),
  idempotency_key TEXT NOT NULL UNIQUE,
  description     TEXT,
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX idx_journal_project ON journal_entries(project_id);

CREATE TABLE postings (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  entry_id    TEXT NOT NULL REFERENCES journal_entries(id),
  account_id  TEXT NOT NULL REFERENCES ledger_accounts(id),
  amount_kobo INTEGER NOT NULL CHECK (amount_kobo != 0),
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX idx_postings_account ON postings(account_id);
CREATE INDEX idx_postings_entry ON postings(entry_id);

CREATE TRIGGER trg_postings_apply AFTER INSERT ON postings
BEGIN
  UPDATE ledger_accounts SET balance_kobo = balance_kobo + NEW.amount_kobo WHERE id = NEW.account_id;
END;

CREATE TRIGGER trg_postings_no_update BEFORE UPDATE ON postings
BEGIN
  SELECT RAISE(ABORT, 'postings are append-only');
END;

CREATE TRIGGER trg_postings_no_delete BEFORE DELETE ON postings
BEGIN
  SELECT RAISE(ABORT, 'postings are append-only');
END;

CREATE TRIGGER trg_journal_no_update BEFORE UPDATE ON journal_entries
BEGIN
  SELECT RAISE(ABORT, 'journal entries are append-only');
END;

CREATE TRIGGER trg_journal_no_delete BEFORE DELETE ON journal_entries
BEGIN
  SELECT RAISE(ABORT, 'journal entries are append-only');
END;

-- A customer paying money in. Settled by the payment provider's webhook (or the mock provider in testing).
CREATE TABLE payments (
  id               TEXT PRIMARY KEY,
  user_id          TEXT NOT NULL REFERENCES users(id),
  provider         TEXT NOT NULL,
  reference        TEXT NOT NULL UNIQUE,
  amount_kobo      INTEGER NOT NULL CHECK (amount_kobo > 0),
  status           TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','succeeded','failed')),
  created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  completed_at     TEXT
);
CREATE INDEX idx_payments_user ON payments(user_id);

-- Money going out to a bank account. Only the last four digits of the account are kept here.
CREATE TABLE payouts (
  id            TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL REFERENCES users(id),
  amount_kobo   INTEGER NOT NULL CHECK (amount_kobo > 0),
  bank_name     TEXT NOT NULL,
  account_last4 TEXT NOT NULL,
  account_name  TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','paid','failed')),
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  completed_at  TEXT
);
CREATE INDEX idx_payouts_user ON payouts(user_id);
