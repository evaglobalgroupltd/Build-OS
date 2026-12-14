-- 0011: project messages. Each project has a team channel (client, contractor, project manager) and private
-- one-to-one conversations between any two of them.
CREATE TABLE messages (
  id           TEXT PRIMARY KEY,
  project_id   TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  sender_id    TEXT NOT NULL REFERENCES users(id),
  -- NULL means the whole project team; otherwise a private message to that person.
  recipient_id TEXT REFERENCES users(id),
  body         TEXT NOT NULL,
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX idx_messages_project ON messages(project_id, created_at);
CREATE INDEX idx_messages_recipient ON messages(recipient_id, created_at);

-- How far each person has read each conversation. peer is '' for the team channel, otherwise the other person's id.
CREATE TABLE conversation_reads (
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  project_id   TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  peer         TEXT NOT NULL,
  last_read_at TEXT NOT NULL,
  PRIMARY KEY (user_id, project_id, peer)
);
