-- 0002: projects, milestones, evidence. Money columns are integer kobo.

CREATE TABLE projects (
  id            TEXT PRIMARY KEY,
  owner_id      TEXT NOT NULL REFERENCES users(id),
  name          TEXT NOT NULL,
  description   TEXT,
  location      TEXT,
  stage         TEXT NOT NULL DEFAULT 'idea' CHECK (stage IN ('idea','design','construction','finishing','completed')),
  status        TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('draft','active','on_hold','completed','cancelled')),
  budget_kobo   INTEGER CHECK (budget_kobo IS NULL OR budget_kobo >= 0),
  contractor_id TEXT REFERENCES users(id),
  pm_id         TEXT REFERENCES users(id),
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX idx_projects_owner ON projects(owner_id);
CREATE INDEX idx_projects_contractor ON projects(contractor_id);
CREATE INDEX idx_projects_pm ON projects(pm_id);

-- Professionals (architects, engineers, surveyors) invited onto a project.
CREATE TABLE project_members (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  user_id    TEXT NOT NULL REFERENCES users(id),
  added_by   TEXT NOT NULL REFERENCES users(id),
  added_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (project_id, user_id)
);
CREATE INDEX idx_members_user ON project_members(user_id);

CREATE TABLE milestones (
  id              TEXT PRIMARY KEY,
  project_id      TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  position        INTEGER NOT NULL,
  title           TEXT NOT NULL,
  description     TEXT,
  amount_kobo     INTEGER NOT NULL CHECK (amount_kobo >= 0),
  due_date        TEXT,
  status          TEXT NOT NULL DEFAULT 'pending' CHECK (status IN
                    ('pending','in_progress','submitted','under_review','approved','rejected','disputed')),
  submitted_at    TEXT,
  verified_by     TEXT REFERENCES users(id),
  verified_at     TEXT,
  approved_at     TEXT,
  rejected_reason TEXT,
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (project_id, position)
);
CREATE INDEX idx_milestones_project ON milestones(project_id);

CREATE TABLE evidence (
  id           TEXT PRIMARY KEY,
  milestone_id TEXT NOT NULL REFERENCES milestones(id) ON DELETE CASCADE,
  project_id   TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  submitted_by TEXT NOT NULL REFERENCES users(id),
  kind         TEXT NOT NULL CHECK (kind IN ('photo','video','document','note')),
  title        TEXT NOT NULL,
  note         TEXT,
  file_key     TEXT,
  file_name    TEXT,
  file_type    TEXT,
  file_size    INTEGER,
  status       TEXT NOT NULL DEFAULT 'submitted' CHECK (status IN ('submitted','verified','rejected')),
  reviewed_by  TEXT REFERENCES users(id),
  reviewed_at  TEXT,
  review_note  TEXT,
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX idx_evidence_milestone ON evidence(milestone_id);
