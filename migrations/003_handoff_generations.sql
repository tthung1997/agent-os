CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  applied_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_feedback_generation
  ON feedback_outbox(task_id, remediation_generation, status);
CREATE INDEX IF NOT EXISTS idx_dispatch_reconciliation
  ON dispatch_intents(status, reconciliation_checked_at);
