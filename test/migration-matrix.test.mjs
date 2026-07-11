import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { AgentOSStore } from "../src/store.mjs";

function workspace(name) {
  const directory = mkdtempSync(join(tmpdir(), `agent-os-${name}-`));
  return { directory, dbPath: join(directory, "state.sqlite") };
}

function seedTask(
  dbPath,
  id,
  { dispatch = false, prepareOnly = false } = {},
) {
  const store = new AgentOSStore({ dbPath });
  store.syncProjects(
    [{ id: "legacy-project", name: "Legacy project", repo: "example/legacy" }],
    { operationKey: `${id}:projects` },
  );
  let task = store.createTask(
    {
      id,
      title: id,
      description: "Legacy migration fixture.",
      estimateMinutes: 30,
      priority: 3,
      targetProjectId: "legacy-project",
      criteria: ["Migrates safely"],
      scopes: [`src/${id}`],
      dependencyIds: [],
    },
    { operationKey: `${id}:create` },
  ).task;
  task = store.transitionTask(task.id, "approved", {
    actor: "human",
    operationKey: `${id}:approve`,
    expectedVersion: task.version,
  }).task;
  let prepared = null;
  if (dispatch || prepareOnly) {
    prepared = store.prepareDispatch(task.id, {
      operationKey: `${id}:prepare`,
      owner: `${id}:manager`,
    });
    if (dispatch) {
      task = store.recordDispatch(
      {
        taskId: task.id,
        sessionId: `${id}:session`,
        projectId: task.target_project_id,
        owner: `${id}:manager`,
        devModel: "gpt-5.4",
        intentId: prepared.intent.id,
        correlationKey: prepared.intent.correlationKey,
      },
      { operationKey: `${id}:record` },
      ).task;
    }
  }
  store.close();
  return { task, prepared };
}

test("v3 abandoned dispatch backfills fence and accepts late reconciliation", () => {
  const { directory, dbPath } = workspace("v3-abandon");
  const now = Date.parse("2026-03-01T00:00:00.000Z");
  try {
    const seeded = seedTask(dbPath, "legacy-v3-abandon", {
      prepareOnly: true,
    });
    let raw = new DatabaseSync(dbPath);
    raw
      .prepare(
        `UPDATE dispatch_intents SET status = 'failed',
           failure_reason = 'abandoned_after_negative_correlation_search',
           reconciliation_checked_at = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        "2026-02-28T23:59:00.000Z",
        "2026-02-28T23:59:00.000Z",
        seeded.prepared.intent.id,
      );
    raw
      .prepare(
        `UPDATE tasks SET status = 'blocked', resume_status = 'approved',
           attention_reason = 'dispatch_abandoned_after_negative_search'
         WHERE id = 'legacy-v3-abandon'`,
      )
      .run();
    raw.exec(`
      DELETE FROM schema_migrations WHERE version >= 4;
      DROP TABLE IF EXISTS dispatch_reconciliation_checks;
      DROP TABLE IF EXISTS session_reconciliations;
      ALTER TABLE tasks DROP COLUMN retry_not_before;
      ALTER TABLE tasks DROP COLUMN canonical_session_id;
      ALTER TABLE dispatch_intents DROP COLUMN create_started_at;
      ALTER TABLE dispatch_intents DROP COLUMN create_heartbeat_at;
      ALTER TABLE dispatch_intents DROP COLUMN create_deadline;
      ALTER TABLE dispatch_intents DROP COLUMN abandoned_at;
      ALTER TABLE dispatch_intents DROP COLUMN late_session_attached_at;
    `);
    raw.close();

    const store = new AgentOSStore({ dbPath, clock: () => now });
    try {
      const task = store.getTask("legacy-v3-abandon");
      const intent = task.dispatchIntents[0];
      assert.equal(intent.abandoned_at, Date.parse("2026-02-28T23:59:00.000Z"));
      assert.equal(task.retry_not_before, now + 120_000);
      assert.throws(
        () =>
          store.retryTask(task.id, {
            operationKey: "legacy-v3:retry-fenced",
            expectedVersion: task.version,
          }),
        (error) => error.code === "late_result_grace_active",
      );
      const late = store.attachLateDispatch(
        {
          taskId: task.id,
          sessionId: "legacy-v3:late-session",
          projectId: task.target_project_id,
          owner: "legacy-v3:recovery",
          devModel: "gpt-5.4",
          intentId: intent.id,
          correlationKey: intent.correlation_key,
        },
        { operationKey: "legacy-v3:late-attach" },
      );
      assert.equal(late.task.status, "needs_human");
      assert.equal(late.task.sessions[0].session_id, "legacy-v3:late-session");
    } finally {
      store.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("v4 migration backfills canonical session ownership", () => {
  const { directory, dbPath } = workspace("v4-canonical");
  try {
    seedTask(dbPath, "legacy-v4", { dispatch: true });
    const raw = new DatabaseSync(dbPath);
    raw
      .prepare(
        `INSERT INTO sessions(
           session_id, task_id, project_id, status, metadata_json,
           started_at, last_seen_at, completed_at, dispatch_intent_id,
           last_ready_generation
         ) VALUES (?, ?, ?, 'stopped', '{}', ?, ?, ?, NULL, -1)`,
      )
      .run(
        "legacy-v4:late-stopped",
        "legacy-v4",
        "legacy-project",
        "2026-04-01T00:10:00.000Z",
        "2026-04-01T00:10:00.000Z",
        "2026-04-01T00:10:00.000Z",
      );
    raw.exec(`
      DELETE FROM schema_migrations WHERE version >= 5;
      DROP TABLE IF EXISTS session_reconciliations;
      ALTER TABLE tasks DROP COLUMN canonical_session_id;
    `);
    raw.close();
    const store = new AgentOSStore({ dbPath });
    try {
      const task = store.getTask("legacy-v4");
      assert.equal(task.canonical_session_id, "legacy-v4:session");
      assert.equal(store.getSnapshot().schemaVersion, 5);
    } finally {
      store.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("v1 core schema upgrades through every migration", () => {
  const { directory, dbPath } = workspace("v1-core");
  try {
    seedTask(dbPath, "legacy-v1", { dispatch: true });
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      DROP INDEX IF EXISTS idx_sessions_dispatch_intent;
      DROP TABLE IF EXISTS session_reconciliations;
      DROP TABLE IF EXISTS dispatch_reconciliation_checks;
      DROP TABLE IF EXISTS feedback_outbox;
      DROP TABLE IF EXISTS dispatch_intents;
      DROP TABLE IF EXISTS schema_migrations;
      ALTER TABLE tasks DROP COLUMN canonical_session_id;
      ALTER TABLE tasks DROP COLUMN retry_not_before;
      ALTER TABLE tasks DROP COLUMN remediation_delivered_generation;
      ALTER TABLE tasks DROP COLUMN remediation_generation;
      ALTER TABLE tasks DROP COLUMN attention_reason;
      ALTER TABLE sessions DROP COLUMN last_ready_generation;
      ALTER TABLE sessions DROP COLUMN dispatch_intent_id;
    `);
    raw.close();
    const store = new AgentOSStore({ dbPath });
    try {
      const task = store.getTask("legacy-v1");
      assert.equal(store.getSnapshot().schemaVersion, 5);
      assert.equal(task.remediation_generation, 0);
      assert.equal(task.canonical_session_id, "legacy-v1:session");
      assert.equal(task.sessions[0].last_ready_generation, -1);
    } finally {
      store.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
