CREATE TABLE IF NOT EXISTS dispatch_reconciliation_checks (
  id TEXT PRIMARY KEY,
  intent_id TEXT NOT NULL REFERENCES dispatch_intents(id) ON DELETE CASCADE,
  check_number INTEGER NOT NULL,
  result TEXT NOT NULL CHECK (result = 'negative'),
  receipt TEXT NOT NULL,
  checked_at_ms INTEGER NOT NULL,
  checked_at TEXT NOT NULL,
  UNIQUE(intent_id, check_number),
  UNIQUE(intent_id, receipt)
);

CREATE INDEX IF NOT EXISTS idx_dispatch_checks_intent
  ON dispatch_reconciliation_checks(intent_id, checked_at_ms);
