CREATE TABLE IF NOT EXISTS improvement_proposals (
  id TEXT PRIMARY KEY,
  target_project_id TEXT NOT NULL REFERENCES projects(id),
  target TEXT NOT NULL CHECK (length(target) BETWEEN 1 AND 500),
  rationale TEXT NOT NULL CHECK (length(rationale) BETWEEN 1 AND 10000),
  evidence_event_ids TEXT NOT NULL CHECK (
    json_valid(evidence_event_ids)
    AND json_type(evidence_event_ids) = 'array'
    AND json_array_length(evidence_event_ids) BETWEEN 1 AND 100
  ),
  proposed_change TEXT NOT NULL CHECK (length(proposed_change) BETWEEN 1 AND 20000),
  baseline_metric TEXT NOT NULL CHECK (
    json_valid(baseline_metric)
    AND json_type(baseline_metric) = 'object'
    AND json_type(baseline_metric, '$.kind') = 'text'
    AND json_type(baseline_metric, '$.value') IN ('integer', 'real')
    AND json_extract(baseline_metric, '$.direction') IN ('decrease', 'increase')
  ),
  status TEXT NOT NULL CHECK (status IN (
    'suggested', 'accepted', 'applied', 'rejected'
  )),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  window_digest TEXT NOT NULL,
  signal_key TEXT NOT NULL,
  accepted_task_id TEXT REFERENCES tasks(id),
  accepted_event_id INTEGER REFERENCES events(id),
  measure_after_tasks INTEGER NOT NULL DEFAULT 5 CHECK (
    measure_after_tasks BETWEEN 1 AND 100
  ),
  accepted_completed_count INTEGER,
  measurement TEXT CHECK (
    measurement IS NULL OR (
      json_valid(measurement)
      AND json_type(measurement) = 'object'
      AND json_type(measurement, '$.value') IN ('integer', 'real')
      AND json_type(measurement, '$.improved') IN ('true', 'false')
    )
  ),
  accepted_at TEXT,
  applied_at TEXT,
  rejected_at TEXT,
  measured_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(target_project_id, window_digest, signal_key)
);

CREATE TABLE IF NOT EXISTS improvement_proposal_evidence (
  proposal_id TEXT NOT NULL REFERENCES improvement_proposals(id) ON DELETE CASCADE,
  event_id INTEGER NOT NULL REFERENCES events(id),
  PRIMARY KEY(proposal_id, event_id)
);

CREATE INDEX IF NOT EXISTS idx_improvement_proposals_status
  ON improvement_proposals(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_improvement_proposals_task
  ON improvement_proposals(accepted_task_id);
CREATE INDEX IF NOT EXISTS idx_improvement_evidence_event
  ON improvement_proposal_evidence(event_id);

INSERT OR IGNORE INTO schema_migrations(version, applied_at)
VALUES (7, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
