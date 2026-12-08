-- 0001: accounts, sessions, login throttling, audit log.
-- Money is never stored here. Money columns elsewhere are integer kobo (1 naira = 100 kobo).

CREATE TABLE users (
  id                  TEXT PRIMARY KEY,
  email               TEXT NOT NULL UNIQUE COLLATE NOCASE,
  phone               TEXT,
  password_hash       TEXT NOT NULL,
  full_name           TEXT NOT NULL,
  role                TEXT NOT NULL CHECK (role IN
                        ('client','diaspora_client','contractor','market_place','project_manager','professional','admin')),
  professional_type   TEXT,
  country             TEXT NOT NULL DEFAULT 'Nigeria',
  company             TEXT,
  status              TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended')),
  verification_status TEXT NOT NULL DEFAULT 'unverified' CHECK (verification_status IN
                        ('unverified','pending','verified','rejected','resubmission_required')),
  trust_score         INTEGER NOT NULL DEFAULT 50 CHECK (trust_score BETWEEN 0 AND 100),
  -- Bumped to invalidate every access token this user holds (logout everywhere, suspension, password change).
  token_version       INTEGER NOT NULL DEFAULT 0,
  created_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX idx_users_role ON users(role);
CREATE INDEX idx_users_status ON users(status);

-- Refresh tokens are stored only as SHA-256 hashes, so a database leak cannot be replayed.
-- family_id links a chain of rotated tokens: presenting an already-used token revokes the whole family.
CREATE TABLE sessions (
  id           TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  family_id    TEXT NOT NULL,
  refresh_hash TEXT NOT NULL UNIQUE,
  user_agent   TEXT,
  ip           TEXT,
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  expires_at   TEXT NOT NULL,
  revoked_at   TEXT,
  replaced_by  TEXT
);
CREATE INDEX idx_sessions_user ON sessions(user_id);
CREATE INDEX idx_sessions_family ON sessions(family_id);

-- Failed-login counter, keyed by "email|ip" so an attacker cannot lock a real user out from elsewhere.
CREATE TABLE login_attempts (
  key          TEXT PRIMARY KEY,
  failures     INTEGER NOT NULL DEFAULT 0,
  window_start TEXT NOT NULL,
  locked_until TEXT
);

-- Append-only record of who did what. Written in the same transaction as the change itself.
CREATE TABLE audit_log (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_id    TEXT,
  action      TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id   TEXT,
  meta        TEXT,
  ip          TEXT,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX idx_audit_entity ON audit_log(entity_type, entity_id);
CREATE INDEX idx_audit_actor ON audit_log(actor_id);
