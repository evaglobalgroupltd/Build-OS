-- 0005: password reset links. Only a hash of each token is stored, so a database leak cannot be used to reset anyone's password.
CREATE TABLE password_resets (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  expires_at TEXT NOT NULL,
  used_at    TEXT
);
CREATE INDEX idx_password_resets_user ON password_resets(user_id, created_at);
