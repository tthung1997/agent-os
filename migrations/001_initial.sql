PRAGMA foreign_keys = ON;
PRAGMA journal_mode = WAL;

CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  repo TEXT,
  default_branch TEXT,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  estimate_minutes INTEGER NOT NULL CHECK (estimate_minutes BETWEEN 1 AND 10080),
  priority INTEGER NOT NULL CHECK (priority BETWEEN 1 AND 5),
  target_project_id TEXT NOT NULL REFERENCES projects(id),
  target_project_name TEXT NOT NULL,
  target_repo TEXT,
  status TEXT NOT NULL CHECK (status IN (
    'suggested', 'approved', 'dispatching', 'in_progress', 'manager_review',
    'human_review', 'merging', 'done', 'denied', 'cancelled', 'dev_fixing',
    'blocked', 'stale', 'needs_human'
  )),
  resume_status TEXT,
  attention_reason TEXT,
  remediation_generation INTEGER NOT NULL DEFAULT 0,
  remediation_delivered_generation INTEGER NOT NULL DEFAULT 0,
  retry_not_before INTEGER,
  canonical_session_id TEXT,
  scope_json TEXT NOT NULL DEFAULT '[]',
  metadata_json TEXT NOT NULL DEFAULT '{}',
  version INTEGER NOT NULL DEFAULT 1,
  approved_at TEXT,
  completed_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS criteria (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  text TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(task_id, position)
);

CREATE TABLE IF NOT EXISTS task_dependencies (
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  depends_on_task_id TEXT NOT NULL REFERENCES tasks(id),
  created_at TEXT NOT NULL,
  PRIMARY KEY(task_id, depends_on_task_id),
  CHECK(task_id <> depends_on_task_id)
);

CREATE TABLE IF NOT EXISTS sessions (
  session_id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects(id),
  status TEXT NOT NULL,
  branch TEXT,
  pr_url TEXT,
  pr_number INTEGER,
  dev_model TEXT,
  last_message TEXT,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  started_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  completed_at TEXT,
  dispatch_intent_id TEXT,
  last_ready_generation INTEGER NOT NULL DEFAULT -1
);

CREATE TABLE IF NOT EXISTS review_rounds (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  round_number INTEGER NOT NULL CHECK (round_number > 0),
  reviewer_model TEXT NOT NULL,
  verdict TEXT NOT NULL CHECK (verdict IN ('pass', 'warn', 'fail')),
  confidence TEXT NOT NULL CHECK (confidence IN ('High', 'Medium', 'Low')),
  evidence_json TEXT NOT NULL,
  uncertainties_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  UNIQUE(task_id, round_number)
);

CREATE TABLE IF NOT EXISTS criteria_amendments (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  criterion_id TEXT REFERENCES criteria(id),
  proposed_text TEXT NOT NULL,
  rationale TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'accepted', 'rejected')),
  proposed_by TEXT NOT NULL,
  decided_by TEXT,
  created_at TEXT NOT NULL,
  decided_at TEXT
);

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT REFERENCES tasks(id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  actor TEXT NOT NULL,
  operation_key TEXT UNIQUE,
  payload_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS operations (
  operation_key TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  result_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS leases (
  resource_key TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  operation_key TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status, priority DESC, created_at);
CREATE INDEX IF NOT EXISTS idx_tasks_project ON tasks(target_project_id, status);
CREATE INDEX IF NOT EXISTS idx_criteria_task ON criteria(task_id, position);
CREATE INDEX IF NOT EXISTS idx_sessions_task ON sessions(task_id, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_events_task ON events(task_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_amendments_task ON criteria_amendments(task_id, status);
