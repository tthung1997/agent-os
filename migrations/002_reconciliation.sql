CREATE TABLE IF NOT EXISTS dispatch_intents (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects(id),
  owner TEXT NOT NULL,
  prepare_operation_key TEXT NOT NULL UNIQUE,
  correlation_key TEXT NOT NULL UNIQUE,
  session_name TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL CHECK (status IN (
    'prepared', 'recorded', 'failed'
  )),
  session_id TEXT UNIQUE,
  expires_at INTEGER NOT NULL,
  reconciliation_checked_at TEXT,
  reconciliation_receipt TEXT,
  create_started_at INTEGER,
  create_heartbeat_at INTEGER,
  create_deadline INTEGER,
  abandoned_at INTEGER,
  late_session_attached_at INTEGER,
  failure_reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS feedback_outbox (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  session_id TEXT REFERENCES sessions(session_id),
  kind TEXT NOT NULL CHECK (kind IN (
    'manager_review', 'human_comment', 'stop_request'
  )),
  source_id TEXT NOT NULL UNIQUE,
  remediation_generation INTEGER NOT NULL DEFAULT 0,
  content_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN (
    'held', 'pending', 'claimed', 'delivered'
  )),
  claim_owner TEXT,
  claim_operation_key TEXT,
  claim_expires_at INTEGER,
  delivery_receipt TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  delivered_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_dispatch_intents_task
  ON dispatch_intents(task_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_dispatch_intents_status
  ON dispatch_intents(status, expires_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_dispatch_intent
  ON sessions(dispatch_intent_id) WHERE dispatch_intent_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_feedback_pending
  ON feedback_outbox(status, created_at);
CREATE INDEX IF NOT EXISTS idx_feedback_task
  ON feedback_outbox(task_id, created_at DESC);
