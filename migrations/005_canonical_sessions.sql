CREATE TABLE IF NOT EXISTS session_reconciliations (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
  reason TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'resolved')),
  created_at TEXT NOT NULL,
  resolved_at TEXT,
  UNIQUE(task_id, session_id)
);

CREATE INDEX IF NOT EXISTS idx_session_reconciliations_pending
  ON session_reconciliations(task_id, status);
