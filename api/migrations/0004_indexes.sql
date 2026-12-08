-- 0004: indexes for the queries the API actually runs, plus the daily cleanup job.

-- The daily purge of expired sessions.
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);

-- Admin audit and ledger screens sort newest first and filter by action / kind.
CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_log(created_at);
CREATE INDEX IF NOT EXISTS idx_audit_action ON audit_log(action);
CREATE INDEX IF NOT EXISTS idx_journal_created ON journal_entries(created_at);
CREATE INDEX IF NOT EXISTS idx_journal_kind ON journal_entries(kind);
CREATE INDEX IF NOT EXISTS idx_journal_milestone ON journal_entries(milestone_id);

-- Evidence is looked up by project and by file upload state.
CREATE INDEX IF NOT EXISTS idx_evidence_project ON evidence(project_id);

-- Payments and payouts lists, and the settle-by-reference webhook path.
CREATE INDEX IF NOT EXISTS idx_payments_user_created ON payments(user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_payouts_user_created ON payouts(user_id, created_at);

-- Directory search filters on role + status.
CREATE INDEX IF NOT EXISTS idx_users_role_status ON users(role, status);
