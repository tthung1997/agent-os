import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { AgentOSStore } from "../src/store.mjs";

test("v3 migration backfills pending remediation generations conservatively", () => {
  const directory = mkdtempSync(join(tmpdir(), "agent-os-v2-migration-"));
  const dbPath = join(directory, "state.sqlite");
  const fixture = new DatabaseSync(dbPath);
  fixture.exec(`
    CREATE TABLE projects (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, repo TEXT, default_branch TEXT,
      active INTEGER NOT NULL, metadata_json TEXT NOT NULL,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE tasks (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, description TEXT NOT NULL,
      estimate_minutes INTEGER NOT NULL, priority INTEGER NOT NULL,
      target_project_id TEXT NOT NULL, target_project_name TEXT NOT NULL,
      target_repo TEXT, status TEXT NOT NULL, resume_status TEXT,
      attention_reason TEXT, scope_json TEXT NOT NULL, metadata_json TEXT NOT NULL,
      version INTEGER NOT NULL, approved_at TEXT, completed_at TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE sessions (
      session_id TEXT PRIMARY KEY, task_id TEXT NOT NULL, project_id TEXT NOT NULL,
      status TEXT NOT NULL, branch TEXT, pr_url TEXT, pr_number INTEGER,
      dev_model TEXT, last_message TEXT, metadata_json TEXT NOT NULL,
      started_at TEXT NOT NULL, last_seen_at TEXT NOT NULL, completed_at TEXT,
      dispatch_intent_id TEXT
    );
    CREATE TABLE feedback_outbox (
      id TEXT PRIMARY KEY, task_id TEXT NOT NULL, session_id TEXT,
      kind TEXT NOT NULL, source_id TEXT NOT NULL UNIQUE, content_json TEXT NOT NULL,
      status TEXT NOT NULL, claim_owner TEXT, claim_operation_key TEXT,
      claim_expires_at INTEGER, delivery_receipt TEXT,
      attempts INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL, delivered_at TEXT
    );

    INSERT INTO projects VALUES (
      'project-v2', 'V2 project', 'example/v2', 'main', 1, '{}',
      '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'
    );
    INSERT INTO tasks VALUES (
      'task-v2', 'Migrated task', 'Pending feedback must gate handoff.',
      60, 3, 'project-v2', 'V2 project', 'example/v2', 'dev_fixing',
      NULL, NULL, '["src/v2"]', '{}', 4,
      '2026-01-01T00:00:00.000Z', NULL,
      '2026-01-01T00:00:00.000Z', '2026-01-01T00:03:00.000Z'
    );
    INSERT INTO tasks VALUES (
      'task-v2-no-feedback', 'Legacy fixing task', 'No feedback row exists.',
      30, 2, 'project-v2', 'V2 project', 'example/v2', 'dev_fixing',
      NULL, NULL, '["src/v2-legacy"]', '{}', 2,
      '2026-01-01T00:00:00.000Z', NULL,
      '2026-01-01T00:00:00.000Z', '2026-01-01T00:04:00.000Z'
    );
    INSERT INTO sessions VALUES (
      'session-v2', 'task-v2', 'project-v2', 'ready_for_review',
      'feature/v2', 'https://github.com/example/v2/pull/1', 1,
      'gpt-5.4', 'Old generation-zero handoff', '{}',
      '2026-01-01T00:01:00.000Z', '2026-01-01T00:03:00.000Z',
      '2026-01-01T00:02:00.000Z', NULL
    );
    INSERT INTO sessions VALUES (
      'session-v2-no-feedback', 'task-v2-no-feedback', 'project-v2',
      'ready_for_review', 'feature/v2-legacy', NULL, NULL,
      'gpt-5.4', 'Legacy ready notification', '{}',
      '2026-01-01T00:01:00.000Z', '2026-01-01T00:04:00.000Z',
      '2026-01-01T00:02:00.000Z', NULL
    );
    INSERT INTO feedback_outbox VALUES (
      'feedback-v2', 'task-v2', 'session-v2', 'manager_review',
      'manager-review:v2', '{"results":[{"status":"fail"}]}',
      'pending', NULL, NULL, NULL, NULL, 0,
      '2026-01-01T00:03:00.000Z', '2026-01-01T00:03:00.000Z', NULL
    );
  `);
  fixture.close();

  const store = new AgentOSStore({ dbPath });
  try {
    let task = store.getTask("task-v2");
    assert.equal(task.remediation_generation, 1);
    assert.equal(task.remediation_delivered_generation, 0);
    assert.equal(task.feedback[0].remediation_generation, 1);
    assert.equal(task.sessions[0].last_ready_generation, 0);

    let update = store.recordSessionUpdate(
      {
        sessionId: "session-v2",
        status: "ready_for_review",
        handoffGeneration: 0,
      },
      { operationKey: "migration:v2:old-handoff" },
    );
    assert.equal(update.ignored, true);
    assert.equal(update.reason, "stale_handoff_generation");
    update = store.recordSessionUpdate(
      {
        sessionId: "session-v2",
        status: "ready_for_review",
        handoffGeneration: 1,
      },
      { operationKey: "migration:v2:undelivered-handoff" },
    );
    assert.equal(update.ignored, true);
    assert.equal(update.reason, "feedback_not_delivered");

    const claim = store.claimFeedback(
      { owner: "migration-manager", taskId: "task-v2" },
      { operationKey: "migration:v2:claim" },
    );
    store.acknowledgeFeedback(
      claim.feedback.id,
      { owner: "migration-manager", receipt: "message:migrated-feedback" },
      { operationKey: "migration:v2:ack" },
    );
    task = store.recordSessionUpdate(
      {
        sessionId: "session-v2",
        status: "ready_for_review",
        handoffGeneration: 1,
      },
      { operationKey: "migration:v2:fresh-handoff" },
    ).task;
    assert.equal(task.status, "manager_review");

    const legacy = store.getTask("task-v2-no-feedback");
    assert.equal(legacy.remediation_generation, 0);
    assert.equal(legacy.remediation_delivered_generation, 0);
    assert.equal(legacy.sessions[0].last_ready_generation, -1);
    const legacyHandoff = store.recordSessionUpdate(
      {
        sessionId: "session-v2-no-feedback",
        status: "ready_for_review",
        handoffGeneration: 0,
      },
      { operationKey: "migration:v2:no-feedback-fresh-handoff" },
    );
    assert.equal(legacyHandoff.ignored, false);
    assert.equal(legacyHandoff.task.status, "manager_review");
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("v7 improvement migration enforces proposal JSON and terminal states", () => {
  const directory = mkdtempSync(join(tmpdir(), "agent-os-v7-migration-"));
  const dbPath = join(directory, "state.sqlite");
  const store = new AgentOSStore({ dbPath });
  try {
    store.syncProjects(
      [{ id: "project-v7", name: "V7 project", repo: "example/v7" }],
      { operationKey: "migration:v7:projects" },
    );
    const columns = store.db
      .prepare("PRAGMA table_info(improvement_proposals)")
      .all()
      .map(({ name }) => name);
    for (const required of [
      "id",
      "target",
      "rationale",
      "evidence_event_ids",
      "proposed_change",
      "baseline_metric",
      "status",
      "version",
      "created_at",
      "updated_at",
    ]) {
      assert.equal(columns.includes(required), true, `missing ${required}`);
    }
    assert.throws(() =>
      store.db
        .prepare(
          `INSERT INTO improvement_proposals(
             id, target_project_id, target, rationale, evidence_event_ids,
             proposed_change, baseline_metric, status, window_digest,
             signal_key, created_at, updated_at
           ) VALUES (
             'invalid-json', 'project-v7', 'src/store.mjs', 'Reason', 'not-json',
             'Change', '{"kind":"frequency","value":1,"direction":"decrease"}',
             'suggested', 'window-a', 'signal-a', 'now', 'now'
           )`,
        )
        .run(),
    );
    assert.throws(() =>
      store.db
        .prepare(
          `INSERT INTO improvement_proposals(
             id, target_project_id, target, rationale, evidence_event_ids,
             proposed_change, baseline_metric, status, window_digest,
             signal_key, created_at, updated_at
           ) VALUES (
             'invalid-status', 'project-v7', 'src/store.mjs', 'Reason', '[1]',
             'Change', '{"kind":"frequency","value":1,"direction":"decrease"}',
             'done', 'window-b', 'signal-b', 'now', 'now'
           )`,
        )
        .run(),
    );
    assert.equal(
      store.db
        .prepare("SELECT 1 FROM schema_migrations WHERE version = 7")
        .get() != null,
      true,
    );
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
