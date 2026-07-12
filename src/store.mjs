import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import {
  ACTIVE_COLLISION_STATUSES,
  AgentOSError,
  ATTENTION_STATUSES,
  LEGAL_SESSION_TRANSITIONS,
  LEGAL_TRANSITIONS,
  SESSION_STATUSES,
  TERMINAL_SESSION_STATUSES,
  TERMINAL_STATUSES,
  assert,
  assertInteger,
  assertHttpsUrl,
  assertOperationKey,
  assertString,
  assertStringArray,
  deriveConfidence,
  deriveReviewVerdict,
  normalizeScopes,
  parseJson,
  scopesOverlap,
} from "./domain.mjs";

const moduleDirectory = dirname(fileURLToPath(import.meta.url));
const initialMigrationSql = readFileSync(
  resolve(moduleDirectory, "..", "migrations", "001_initial.sql"),
  "utf8",
);
const reconciliationMigrationSql = readFileSync(
  resolve(moduleDirectory, "..", "migrations", "002_reconciliation.sql"),
  "utf8",
);
const handoffMigrationSql = readFileSync(
  resolve(moduleDirectory, "..", "migrations", "003_handoff_generations.sql"),
  "utf8",
);
const quiescenceMigrationSql = readFileSync(
  resolve(moduleDirectory, "..", "migrations", "004_dispatch_quiescence.sql"),
  "utf8",
);
const canonicalSessionMigrationSql = readFileSync(
  resolve(moduleDirectory, "..", "migrations", "005_canonical_sessions.sql"),
  "utf8",
);
const preferencesMigrationSql = readFileSync(
  resolve(moduleDirectory, "..", "migrations", "006_preferences.sql"),
  "utf8",
);
const improvementMigrationSql = readFileSync(
  resolve(moduleDirectory, "..", "migrations", "006_improvement_proposals.sql"),
  "utf8",
);

const CREATE_SILENCE_MS = 120_000;
const NEGATIVE_CHECK_GRACE_MS = 30_000;
const LATE_RESULT_GRACE_MS = 120_000;
const MAX_IMPROVEMENT_PROPOSALS = 5;

function nowIso(clock) {
  return new Date(clock()).toISOString();
}

function mapTask(row) {
  return {
    ...row,
    scope: parseJson(row.scope_json, `scope for task ${row.id}`),
    metadata: parseJson(row.metadata_json, `metadata for task ${row.id}`),
  };
}

function mapJsonRows(rows, fields) {
  return rows.map((row) => {
    const mapped = { ...row };
    for (const [column, output] of fields) {
      mapped[output] = parseJson(row[column], `${column} for ${row.id}`);
      delete mapped[column];
    }

    return mapped;
  });
}

function mapImprovement(row) {
  if (!row) return null;
  const mapped = { ...row };
  mapped.evidence_event_ids = parseJson(
    row.evidence_event_ids,
    `evidence_event_ids for improvement ${row.id}`,
  );
  mapped.baseline_metric = parseJson(
    row.baseline_metric,
    `baseline_metric for improvement ${row.id}`,
  );
  mapped.measurement =
    row.measurement == null
      ? null
      : parseJson(row.measurement, `measurement for improvement ${row.id}`);
  return mapped;
}

function normalizeSignalText(value) {
  return String(value)
    .toLowerCase()
    .replaceAll(/[^a-z0-9._/-]+/g, " ")
    .trim()
    .replaceAll(/\s+/g, " ")
    .slice(0, 240);
}

function windowDigest(value) {
  return createHash("sha256")
    .update(JSON.stringify(value))
    .digest("hex")
    .slice(0, 24);
}

function roundMetric(value) {
  return Math.round(value * 10_000) / 10_000;
}

function assertImprovementTarget(value) {
  const target = assertString(value, "target", { max: 500 });
  const governanceFile =
    target.endsWith(".agent.md") ||
    /(?:^|\/)(?:criteria|templates)(?:\/|[-_.])/i.test(target) ||
    /(?:scope[-_.]?heuristic|estimate[-_.]?calibration)/i.test(target) ||
    target === "src/store.mjs";
  assert(
    governanceFile && !target.startsWith("/") && !target.includes(".."),
    "invalid_improvement_target",
    "Improvement targets must be git-tracked Agent prompts, criteria templates, or scope/estimate heuristic modules.",
  );
  return target;
}

function isDatabaseBusy(error) {
  return (
    error?.code === "ERR_SQLITE_ERROR" &&
    /database is (?:locked|busy)/i.test(error.message)
  );
}

export class AgentOSStore {
  constructor({
    dbPath = resolve(process.cwd(), ".agent-os", "state.sqlite"),
    clock = Date.now,
    busyTimeoutMs = 3_000,
  } = {}) {
    this.dbPath = dbPath;
    this.clock = clock;
    if (dbPath !== ":memory:") mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    assertInteger(busyTimeoutMs, "busyTimeoutMs", 0, 60_000);
    this.db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
    this.db.exec(initialMigrationSql);
    this.applyCompatibilityColumns();
    this.db.exec(reconciliationMigrationSql);
    this.applyGenerationColumns();
    this.db.exec(handoffMigrationSql);
    this.backfillGenerationState();
    this.applyQuiescenceColumns();
    this.db.exec(quiescenceMigrationSql);
    this.backfillQuiescenceState();
    this.applyCanonicalSessionColumns();
    this.db.exec(canonicalSessionMigrationSql);
    this.backfillCanonicalSessions();
    this.backfillFailedDependencies();
    this.db.exec(preferencesMigrationSql);
    this.db.exec(improvementMigrationSql);
  }

  applyCompatibilityColumns() {
    const taskColumns = new Set(
      this.db.prepare("PRAGMA table_info(tasks)").all().map(({ name }) => name),
    );
    if (!taskColumns.has("attention_reason")) {
      this.db.exec("ALTER TABLE tasks ADD COLUMN attention_reason TEXT");
    }

    const sessionColumns = new Set(
      this.db.prepare("PRAGMA table_info(sessions)").all().map(({ name }) => name),
    );
    if (!sessionColumns.has("dispatch_intent_id")) {
      this.db.exec("ALTER TABLE sessions ADD COLUMN dispatch_intent_id TEXT");
    }
  }

  applyGenerationColumns() {
    const taskColumns = new Set(
      this.db.prepare("PRAGMA table_info(tasks)").all().map(({ name }) => name),
    );
    if (!taskColumns.has("remediation_generation")) {
      this.db.exec(
        "ALTER TABLE tasks ADD COLUMN remediation_generation INTEGER NOT NULL DEFAULT 0",
      );
    }
    if (!taskColumns.has("remediation_delivered_generation")) {
      this.db.exec(
        "ALTER TABLE tasks ADD COLUMN remediation_delivered_generation INTEGER NOT NULL DEFAULT 0",
      );
    }
    const sessionColumns = new Set(
      this.db.prepare("PRAGMA table_info(sessions)").all().map(({ name }) => name),
    );
    if (!sessionColumns.has("last_ready_generation")) {
      this.db.exec(
        "ALTER TABLE sessions ADD COLUMN last_ready_generation INTEGER NOT NULL DEFAULT -1",
      );
    }
    const feedbackColumns = new Set(
      this.db
        .prepare("PRAGMA table_info(feedback_outbox)")
        .all()
        .map(({ name }) => name),
    );
    if (!feedbackColumns.has("remediation_generation")) {
      this.db.exec(
        "ALTER TABLE feedback_outbox ADD COLUMN remediation_generation INTEGER NOT NULL DEFAULT 0",
      );
    }
    const intentColumns = new Set(
      this.db
        .prepare("PRAGMA table_info(dispatch_intents)")
        .all()
        .map(({ name }) => name),
    );
    if (!intentColumns.has("reconciliation_receipt")) {
      this.db.exec(
        "ALTER TABLE dispatch_intents ADD COLUMN reconciliation_receipt TEXT",
      );
    }
  }

  backfillGenerationState() {
    if (
      this.db
        .prepare("SELECT 1 FROM schema_migrations WHERE version = 3")
        .get()
    ) {
      return;
    }
    this.transaction(() => {
      const tasks = this.db.prepare("SELECT id, status FROM tasks").all();
      for (const task of tasks) {
        const feedback = this.db
          .prepare(
            `SELECT rowid, id, status FROM feedback_outbox
             WHERE task_id = ? AND kind IN ('manager_review', 'human_comment')
             ORDER BY created_at ASC, rowid ASC`,
          )
          .all(task.id);
        let generation = 0;
        let deliveredGeneration = 0;
        for (const item of feedback) {
          generation += 1;
          this.db
            .prepare(
              "UPDATE feedback_outbox SET remediation_generation = ? WHERE id = ?",
            )
            .run(generation, item.id);
          if (item.status === "delivered") deliveredGeneration = generation;
        }
        this.db
          .prepare(
            `UPDATE tasks SET remediation_generation = ?,
               remediation_delivered_generation = ? WHERE id = ?`,
          )
          .run(generation, deliveredGeneration, task.id);
        const acceptedGeneration = [
          "manager_review",
          "human_review",
          "merging",
          "done",
        ].includes(task.status)
          ? generation
          : generation > 0
            ? 0
            : -1;
        this.db
          .prepare(
            `UPDATE sessions SET last_ready_generation =
               CASE WHEN status = 'ready_for_review' THEN ? ELSE -1 END
             WHERE task_id = ?`,
          )
          .run(acceptedGeneration, task.id);
      }
      this.db
        .prepare(
          "INSERT INTO schema_migrations(version, applied_at) VALUES (3, ?)",
        )
        .run(nowIso(this.clock));
    });
  }

  applyQuiescenceColumns() {
    const taskColumns = new Set(
      this.db.prepare("PRAGMA table_info(tasks)").all().map(({ name }) => name),
    );
    if (!taskColumns.has("retry_not_before")) {
      this.db.exec("ALTER TABLE tasks ADD COLUMN retry_not_before INTEGER");
    }
    const intentColumns = new Set(
      this.db
        .prepare("PRAGMA table_info(dispatch_intents)")
        .all()
        .map(({ name }) => name),
    );
    for (const [column, type] of [
      ["create_started_at", "INTEGER"],
      ["create_heartbeat_at", "INTEGER"],
      ["create_deadline", "INTEGER"],
      ["abandoned_at", "INTEGER"],
      ["late_session_attached_at", "INTEGER"],
    ]) {
      if (!intentColumns.has(column)) {
        this.db.exec(
          `ALTER TABLE dispatch_intents ADD COLUMN ${column} ${type}`,
        );
      }
    }
  }

  backfillQuiescenceState() {
    if (
      this.db
        .prepare("SELECT 1 FROM schema_migrations WHERE version = 4")
        .get()
    ) {
      return;
    }
    this.transaction(() => {
      const legacy = this.db
        .prepare(
          `SELECT id, task_id, updated_at, reconciliation_checked_at
           FROM dispatch_intents
           WHERE status = 'failed'
             AND failure_reason = 'abandoned_after_negative_correlation_search'
             AND abandoned_at IS NULL`,
        )
        .all();
      for (const intent of legacy) {
        const parsed = Date.parse(
          intent.reconciliation_checked_at ?? intent.updated_at,
        );
        const abandonedAt = Number.isFinite(parsed)
          ? parsed
          : Number(this.clock());
        this.db
          .prepare(
            "UPDATE dispatch_intents SET abandoned_at = ? WHERE id = ?",
          )
          .run(abandonedAt, intent.id);
        this.db
          .prepare(
            `UPDATE tasks SET retry_not_before = ?
             WHERE id = ? AND status = 'blocked' AND retry_not_before IS NULL`,
          )
          .run(Number(this.clock()) + LATE_RESULT_GRACE_MS, intent.task_id);
      }
      this.db
        .prepare(
          "INSERT INTO schema_migrations(version, applied_at) VALUES (4, ?)",
        )
        .run(nowIso(this.clock));
    });
  }

  applyCanonicalSessionColumns() {
    const taskColumns = new Set(
      this.db.prepare("PRAGMA table_info(tasks)").all().map(({ name }) => name),
    );
    if (!taskColumns.has("canonical_session_id")) {
      this.db.exec("ALTER TABLE tasks ADD COLUMN canonical_session_id TEXT");
    }
  }

  backfillCanonicalSessions() {
    if (
      this.db
        .prepare("SELECT 1 FROM schema_migrations WHERE version = 5")
        .get()
    ) {
      return;
    }

    this.transaction(() => {
      const tasks = this.db
        .prepare("SELECT id FROM tasks WHERE canonical_session_id IS NULL")
        .all();
      for (const task of tasks) {
        const session = this.db
          .prepare(
            `SELECT session_id FROM sessions
             WHERE task_id = ?
             ORDER BY
               CASE WHEN status IN ('completed', 'stopped', 'terminated', 'cancelled', 'merged')
                    THEN 1 ELSE 0 END ASC,
               started_at DESC, rowid DESC
             LIMIT 1`,
          )
          .get(task.id);
        if (session) {
          this.db
            .prepare(
              "UPDATE tasks SET canonical_session_id = ? WHERE id = ?",
            )
            .run(session.session_id, task.id);
        }
      }
      this.db
        .prepare(
          "INSERT INTO schema_migrations(version, applied_at) VALUES (5, ?)",
        )
        .run(nowIso(this.clock));
    });
  }

  backfillFailedDependencies() {
    const hasFailedDependents = this.db
      .prepare(
        `SELECT 1
         FROM tasks task
         JOIN task_dependencies link ON link.task_id = task.id
         JOIN tasks dependency ON dependency.id = link.depends_on_task_id
         WHERE task.status = 'approved'
           AND dependency.status IN ('denied', 'cancelled')
         LIMIT 1`,
      )
      .get();
    if (!hasFailedDependents) return;
    this.transaction(() => {
      const rows = this.db
        .prepare(
          `SELECT DISTINCT task.id
           FROM tasks task
           JOIN task_dependencies link ON link.task_id = task.id
           JOIN tasks dependency ON dependency.id = link.depends_on_task_id
           WHERE task.status = 'approved'
             AND dependency.status IN ('denied', 'cancelled')`,
        )
        .all();
      for (const { id } of rows) {
        this.blockFailedDependentInTransaction(
          this.requireTask(id),
          "migration",
        );
      }
    });
  }

  close() {
    this.db.close();
  }

  getThemePreference() {
    const setting = this.db
      .prepare("SELECT value_json FROM settings WHERE key = 'theme'")
      .get();
    if (!setting) return "system";
    const theme = parseJson(setting.value_json, "theme preference");
    assert(
      ["system", "light", "dark"].includes(theme),
      "corrupt_state",
      `Stored theme preference is invalid: ${String(theme)}`,
      500,
    );
    return theme;
  }

  getSplitPreference() {
    const setting = this.db
      .prepare("SELECT value_json FROM settings WHERE key = 'split_percent'")
      .get();
    if (!setting) return 58;
    const splitPercent = parseJson(
      setting.value_json,
      "split pane preference",
    );
    assert(
      Number.isFinite(splitPercent) &&
        splitPercent >= 30 &&
        splitPercent <= 70,
      "corrupt_state",
      `Stored split pane preference is invalid: ${String(splitPercent)}`,
      500,
    );
    return splitPercent;
  }

  setThemePreference(
    theme,
    { actor = "human", operationKey },
  ) {
    assert(
      ["system", "light", "dark"].includes(theme),
      "invalid_theme",
      "Theme must be system, light, or dark.",
    );
    return this.withOperation(operationKey, "set_theme", (key) => {
      const timestamp = nowIso(this.clock);
      this.db
        .prepare(
          `INSERT INTO settings(key, value_json, updated_at)
           VALUES ('theme', ?, ?)
           ON CONFLICT(key) DO UPDATE SET
             value_json = excluded.value_json,
             updated_at = excluded.updated_at`,
        )
        .run(JSON.stringify(theme), timestamp);
      const eventId = this.appendEvent({
        type: "settings.theme_changed",
        actor,
        operationKey: key,
        payload: { theme },
      });
      return { eventId, theme };
    });
  }

  setSplitPreference(
    splitPercent,
    { actor = "human", operationKey },
  ) {
    assert(
      Number.isFinite(splitPercent) &&
        splitPercent >= 30 &&
        splitPercent <= 70,
      "invalid_split",
      "Task-list width must be between 30 and 70 percent.",
    );
    const normalized = Math.round(splitPercent * 10) / 10;
    return this.withOperation(operationKey, "set_split", (key) => {
      const timestamp = nowIso(this.clock);
      this.db
        .prepare(
          `INSERT INTO settings(key, value_json, updated_at)
           VALUES ('split_percent', ?, ?)
           ON CONFLICT(key) DO UPDATE SET
             value_json = excluded.value_json,
             updated_at = excluded.updated_at`,
        )
        .run(JSON.stringify(normalized), timestamp);
      const eventId = this.appendEvent({
        type: "settings.split_changed",
        actor,
        operationKey: key,
        payload: { splitPercent: normalized },
      });
      return { eventId, splitPercent: normalized };
    });
  }

  transaction(work) {
    try {
      this.db.exec("BEGIN IMMEDIATE");
    } catch (error) {
      if (isDatabaseBusy(error)) {
        throw new AgentOSError(
          "database_busy",
          "Agent OS state is busy. Retry the same operation key.",
          503,
          { retryable: true },
        );
      }
      throw error;
    }
    try {
      const result = work();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      if (isDatabaseBusy(error)) {
        throw new AgentOSError(
          "database_busy",
          "Agent OS state remained busy after the bounded wait.",
          503,
          { retryable: true },
        );
      }
      throw error;
    }
  }

  withOperation(operationKey, kind, work) {
    const key = assertOperationKey(operationKey);
    const operationKind = assertString(kind, "operation kind", { max: 80 });
    return this.transaction(() => {
      const existing = this.db
        .prepare(
          "SELECT kind, result_json FROM operations WHERE operation_key = ?",
        )
        .get(key);
      if (existing) {
        assert(
          existing.kind === operationKind,
          "operation_key_reused",
          `Operation key ${key} was already used for ${existing.kind}.`,
          409,
        );
        return {
          ...parseJson(existing.result_json, `operation ${key}`),
          idempotent: true,
        };
      }

      const result = work(key);
      this.db
        .prepare(
          "INSERT INTO operations(operation_key, kind, result_json, created_at) VALUES (?, ?, ?, ?)",
        )
        .run(key, operationKind, JSON.stringify(result), nowIso(this.clock));
      return { ...result, idempotent: false };
    });
  }

  appendEvent({ taskId = null, type, actor, operationKey = null, payload = {} }) {
    const timestamp = nowIso(this.clock);
    const result = this.db
      .prepare(
        `INSERT INTO events(task_id, type, actor, operation_key, payload_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        taskId,
        assertString(type, "event type", { max: 100 }),
        assertString(actor, "actor", { max: 100 }),
        operationKey,
        JSON.stringify(payload),
        timestamp,
      );
    return Number(result.lastInsertRowid);
  }

  syncProjects(projects, { actor = "manager", operationKey }) {
    assert(Array.isArray(projects), "invalid_input", "projects must be an array.");
    assert(projects.length <= 500, "invalid_input", "Too many projects.");
    return this.withOperation(operationKey, "sync_projects", (key) => {
      const timestamp = nowIso(this.clock);
      const seen = new Set();
      for (const project of projects) {
        const id = assertString(project.id, "project.id", { max: 160 });
        assert(!seen.has(id), "invalid_input", `Duplicate project id ${id}.`);
        seen.add(id);
        const name = assertString(project.name, "project.name", { max: 200 });
        const repo =
          project.repo == null
            ? null
            : assertString(project.repo, "project.repo", { max: 300 });
        const defaultBranch =
          project.defaultBranch == null
            ? null
            : assertString(project.defaultBranch, "project.defaultBranch", {
                max: 200,
              });
        this.db
          .prepare(
            `INSERT INTO projects(
               id, name, repo, default_branch, active, metadata_json, created_at, updated_at
             ) VALUES (?, ?, ?, ?, 1, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET
               name = excluded.name,
               repo = excluded.repo,
               default_branch = excluded.default_branch,
               active = 1,
               metadata_json = excluded.metadata_json,
               updated_at = excluded.updated_at`,
          )
          .run(
            id,
            name,
            repo,
            defaultBranch,
            JSON.stringify(project.metadata ?? {}),
            timestamp,
            timestamp,
          );
      }

      if (projects.length === 0) {
        this.db.prepare("UPDATE projects SET active = 0, updated_at = ?").run(timestamp);
      } else {
        const placeholders = projects.map(() => "?").join(", ");
        this.db
          .prepare(
            `UPDATE projects SET active = 0, updated_at = ?
             WHERE id NOT IN (${placeholders})`,
          )
          .run(timestamp, ...seen);
      }
      const eventId = this.appendEvent({
        type: "projects.synced",
        actor,
        operationKey: key,
        payload: { count: projects.length },
      });
      return { eventId, count: projects.length };
    });
  }

  createTask(input, { actor = "human", operationKey }) {
    const title = assertString(input.title, "title", { max: 240 });
    const description = assertString(input.description, "description", {
      max: 20_000,
    });
    const estimateMinutes = assertInteger(
      input.estimateMinutes,
      "estimateMinutes",
      1,
      10_080,
    );
    const priority = assertInteger(input.priority, "priority", 1, 5);
    const projectId = assertString(input.targetProjectId, "targetProjectId", {
      max: 160,
    });
    const criteria = assertStringArray(input.criteria, "criteria", {
      min: 1,
      max: 20,
      itemMax: 1_000,
    });
    const scopes = normalizeScopes(input.scopes);
    const dependencyIds = [
      ...new Set(
        assertStringArray(input.dependencyIds ?? [], "dependencyIds", {
          max: 100,
          itemMax: 160,
        }),
      ),
    ];

    return this.withOperation(operationKey, "create_task", (key) => {
      const project = this.db
        .prepare("SELECT id, name, repo, active FROM projects WHERE id = ?")
        .get(projectId);
      assert(project, "project_not_found", `Project ${projectId} was not found.`, 404);
      assert(project.active === 1, "project_inactive", `Project ${projectId} is inactive.`);
      for (const dependencyId of dependencyIds) {
        assert(
          this.db.prepare("SELECT 1 FROM tasks WHERE id = ?").get(dependencyId),
          "dependency_not_found",
          `Dependency task ${dependencyId} was not found.`,
          404,
        );
      }

      const id = input.id
        ? assertString(input.id, "id", { max: 160 })
        : randomUUID();
      assert(
        !dependencyIds.includes(id),
        "invalid_dependency",
        "A task cannot depend on itself.",
      );
      const timestamp = nowIso(this.clock);
      this.db
        .prepare(
          `INSERT INTO tasks(
             id, title, description, estimate_minutes, priority, target_project_id,
             target_project_name, target_repo, status, scope_json, metadata_json,
             created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'suggested', ?, ?, ?, ?)`,
        )
        .run(
          id,
          title,
          description,
          estimateMinutes,
          priority,
          project.id,
          project.name,
          project.repo,
          JSON.stringify(scopes),
          JSON.stringify(input.metadata ?? {}),
          timestamp,
          timestamp,
        );
      const criterionStatement = this.db.prepare(
        `INSERT INTO criteria(id, task_id, position, text, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      );
      criteria.forEach((text, position) => {
        criterionStatement.run(randomUUID(), id, position, text, timestamp, timestamp);
      });
      const dependencyStatement = this.db.prepare(
        `INSERT INTO task_dependencies(task_id, depends_on_task_id, created_at)
         VALUES (?, ?, ?)`,
      );
      dependencyIds.forEach((dependencyId) =>
        dependencyStatement.run(id, dependencyId, timestamp),
      );
      const eventId = this.appendEvent({
        taskId: id,
        type: "task.created",
        actor,
        operationKey: key,
        payload: { projectId, priority, scopes, dependencyIds },
      });
      return { eventId, task: this.getTask(id) };
    });
  }

  updateTask(input, { actor = "human", operationKey }) {
    const taskId = assertString(input.taskId, "taskId", { max: 160 });
    const expectedVersion = assertInteger(
      input.expectedVersion,
      "expectedVersion",
      1,
      Number.MAX_SAFE_INTEGER,
    );
    return this.withOperation(operationKey, "update_task", (key) => {
      const task = this.requireTask(taskId);
      assert(
        task.status === "suggested",
        "task_not_editable",
        "Only suggested tasks can be edited.",
        409,
      );
      assert(
        task.version === expectedVersion,
        "version_conflict",
        `Task ${taskId} changed from version ${expectedVersion} to ${task.version}.`,
        409,
        { currentVersion: task.version },
      );

      const title = assertString(input.title, "title", { max: 240 });
      const description = assertString(input.description, "description", {
        max: 20_000,
      });
      const estimateMinutes = assertInteger(
        input.estimateMinutes,
        "estimateMinutes",
        1,
        10_080,
      );
      const priority = assertInteger(input.priority, "priority", 1, 5);
      const projectId = assertString(input.targetProjectId, "targetProjectId", {
        max: 160,
      });
      const scopes = normalizeScopes(input.scopes);
      const criteria = assertStringArray(input.criteria, "criteria", {
        min: 1,
        max: 20,
        itemMax: 1_000,
      });
      const project = this.db
        .prepare("SELECT id, name, repo, active FROM projects WHERE id = ?")
        .get(projectId);
      assert(project?.active === 1, "project_not_found", "Active project not found.", 404);
      const dependencyIds = [
        ...new Set(
          assertStringArray(input.dependencyIds ?? [], "dependencyIds", {
            max: 100,
            itemMax: 160,
          }),
        ),
      ];
      assert(
        !dependencyIds.includes(taskId),
        "invalid_dependency",
        "A task cannot depend on itself.",
      );
      for (const dependencyId of dependencyIds) {
        assert(
          this.db.prepare("SELECT 1 FROM tasks WHERE id = ?").get(dependencyId),
          "dependency_not_found",
          `Dependency task ${dependencyId} was not found.`,
          404,
        );
        assert(
          !this.wouldCreateDependencyCycle(taskId, dependencyId),
          "dependency_cycle",
          `Dependency ${dependencyId} would create a cycle.`,
          409,
        );
      }
      const timestamp = nowIso(this.clock);
      this.db
        .prepare(
          `UPDATE tasks SET title = ?, description = ?, estimate_minutes = ?,
             priority = ?, target_project_id = ?, target_project_name = ?,
             target_repo = ?, scope_json = ?, version = version + 1, updated_at = ?
           WHERE id = ?`,
        )
        .run(
          title,
          description,
          estimateMinutes,
          priority,
          project.id,
          project.name,
          project.repo,
          JSON.stringify(scopes),
          timestamp,
          taskId,
        );
      this.db.prepare("DELETE FROM criteria WHERE task_id = ?").run(taskId);
      const statement = this.db.prepare(
        `INSERT INTO criteria(id, task_id, position, text, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      );
      criteria.forEach((text, position) =>
        statement.run(randomUUID(), taskId, position, text, timestamp, timestamp),
      );
      this.db.prepare("DELETE FROM task_dependencies WHERE task_id = ?").run(taskId);
      const dependencyStatement = this.db.prepare(
        `INSERT INTO task_dependencies(task_id, depends_on_task_id, created_at)
         VALUES (?, ?, ?)`,
      );
      dependencyIds.forEach((dependencyId) =>
        dependencyStatement.run(taskId, dependencyId, timestamp),
      );
      const eventId = this.appendEvent({
        taskId,
        type: "task.updated",
        actor,
        operationKey: key,
        payload: { previousVersion: task.version },
      });
      return { eventId, task: this.getTask(taskId) };
    });
  }

  transitionTask(
    taskId,
    toStatus,
    { actor, operationKey, expectedVersion, reason = null, payload = {} },
  ) {
    const id = assertString(taskId, "taskId", { max: 160 });
    const target = assertString(toStatus, "toStatus", { max: 40 });
    return this.withOperation(operationKey, `transition_${target}`, (key) => {
      const task = this.requireTask(id);
      if (expectedVersion != null) {
        assertInteger(expectedVersion, "expectedVersion", 1, Number.MAX_SAFE_INTEGER);
        assert(
          task.version === expectedVersion,
          "version_conflict",
          `Task ${id} changed from version ${expectedVersion} to ${task.version}.`,
          409,
          { currentVersion: task.version },
        );
      }
      const eventId = this.transitionInTransaction(task, target, {
        actor,
        operationKey: key,
        reason,
        payload,
      });
      return { eventId, task: this.getTask(id) };
    });
  }

  transitionInTransaction(
    task,
    target,
    {
      actor,
      operationKey = null,
      reason = null,
      payload = {},
      resumeStatus: resumeStatusOverride = null,
    },
  ) {
    assert(
      LEGAL_TRANSITIONS[task.status]?.has(target),
      "illegal_transition",
      `Cannot transition task ${task.id} from ${task.status} to ${target}.`,
      409,
    );
    const timestamp = nowIso(this.clock);
    const attention = ATTENTION_STATUSES.has(target);
    const resumeStatus = attention
      ? resumeStatusOverride ??
        (ATTENTION_STATUSES.has(task.status)
          ? task.resume_status
          : task.status)
      : null;
    this.db
      .prepare(
        `UPDATE tasks SET status = ?, resume_status = ?, attention_reason = ?,
           version = version + 1,
           approved_at = CASE WHEN ? = 'approved' THEN COALESCE(approved_at, ?) ELSE approved_at END,
           completed_at = CASE WHEN ? = 'done' THEN ? ELSE completed_at END,
           updated_at = ?
         WHERE id = ?`,
      )
      .run(
        target,
        resumeStatus,
        attention ? reason ?? target : null,
        target,
        timestamp,
        target,
        timestamp,
        timestamp,
        task.id,
      );
    const eventId = this.appendEvent({
      taskId: task.id,
      type: "task.transitioned",
      actor,
      operationKey,
      payload: { from: task.status, to: target, reason, ...payload },
    });
    if (target === "denied" || target === "cancelled") {
      this.blockDependentsInTransaction(task.id, target, actor);
    } else if (target === "approved") {
      this.blockFailedDependentInTransaction(
        this.requireTask(task.id),
        actor,
        { approvedWithFailedDependencies: true },
      );
    }
    return eventId;
  }

  blockDependentsInTransaction(dependencyId, dependencyStatus, actor) {
    const dependents = this.db
      .prepare(
        `SELECT task.*
         FROM task_dependencies link
         JOIN tasks task ON task.id = link.task_id
         WHERE link.depends_on_task_id = ? AND task.status = 'approved'`,
      )
      .all(dependencyId)
      .map(mapTask);
    for (const dependent of dependents) {
      this.blockFailedDependentInTransaction(dependent, actor, {
        dependencyId,
        dependencyStatus,
      });
    }
  }

  blockFailedDependentInTransaction(
    task,
    actor,
    failure = null,
  ) {
    const failedDependencies = this.db
      .prepare(
        `SELECT dependency.id, dependency.title, dependency.status
         FROM task_dependencies link
         JOIN tasks dependency ON dependency.id = link.depends_on_task_id
         WHERE link.task_id = ?
           AND dependency.status IN ('denied', 'cancelled')
         ORDER BY dependency.created_at`,
      )
      .all(task.id);
    if (failedDependencies.length === 0) return;
    const timestamp = nowIso(this.clock);
    this.db
      .prepare(
        `UPDATE tasks SET status = 'blocked', resume_status = 'approved',
           attention_reason = 'dependency_failed', version = version + 1,
           updated_at = ? WHERE id = ? AND status = 'approved'`,
      )
      .run(timestamp, task.id);
    this.appendEvent({
      taskId: task.id,
      type: "task.dependency_failed",
      actor,
      payload: {
        failedDependencies,
        triggeredBy: failure,
      },
    });
  }

  retryTask(taskId, { actor = "human", operationKey, expectedVersion }) {
    const id = assertString(taskId, "taskId", { max: 160 });
    return this.withOperation(operationKey, "retry_task", (key) => {
      const task = this.requireTask(id);
      assert(
        ATTENTION_STATUSES.has(task.status),
        "task_not_retryable",
        `Task ${id} is not blocked, stale, or waiting for a human.`,
        409,
      );
      assert(
        task.version === expectedVersion,
        "version_conflict",
        `Task ${id} has a newer version.`,
        409,
        { currentVersion: task.version },
      );
      const pending = this.db
        .prepare(
          "SELECT 1 FROM criteria_amendments WHERE task_id = ? AND status = 'pending'",
        )
        .get(id);
      assert(
        !pending,
        "amendment_decision_required",
        "Decide the pending criterion amendment before retrying.",
        409,
      );
      assert(
        ![
          "review_remediation_cap_reached",
          "stop_requested",
          "external_session_reconciliation",
          "dependency_failed",
        ].includes(task.attention_reason),
        "human_override_required",
        task.attention_reason === "review_remediation_cap_reached"
          ? "Authorize another remediation round explicitly."
          : task.attention_reason === "dependency_failed"
            ? "Remove each denied or cancelled dependency before retrying this task."
            : "Confirm the session is stopped before cancelling this task.",
        409,
      );
      assert(
        task.retry_not_before == null ||
          Number(this.clock()) >= task.retry_not_before,
        "late_result_grace_active",
        "This dispatch remains in the late-result grace window.",
        409,
        { retryNotBefore: task.retry_not_before },
      );
      assert(
        task.resume_status && LEGAL_TRANSITIONS[task.status].has(task.resume_status),
        "missing_resume_state",
        "This task has no safe state to resume.",
        409,
      );
      this.db
        .prepare("UPDATE tasks SET retry_not_before = NULL WHERE id = ?")
        .run(id);
      const eventId = this.transitionInTransaction(task, task.resume_status, {
        actor,
        operationKey: key,
        reason: "manual_retry",
      });
      return { eventId, task: this.getTask(id) };
    });
  }

  removeFailedDependency(
    taskId,
    dependencyId,
    { actor = "human", operationKey, expectedVersion },
  ) {
    const id = assertString(taskId, "taskId", { max: 160 });
    const failedDependencyId = assertString(
      dependencyId,
      "dependencyId",
      { max: 160 },
    );
    return this.withOperation(operationKey, "remove_failed_dependency", (key) => {
      const task = this.requireTask(id);
      assert(
        task.version === expectedVersion,
        "version_conflict",
        "Task changed before dependency recovery.",
        409,
        { currentVersion: task.version },
      );
      assert(
        task.status === "blocked" &&
          task.attention_reason === "dependency_failed",
        "dependency_recovery_not_allowed",
        "Task is not blocked by a failed dependency.",
        409,
      );
      const dependency = this.db
        .prepare(
          `SELECT dependency.id, dependency.title, dependency.status
           FROM task_dependencies link
           JOIN tasks dependency ON dependency.id = link.depends_on_task_id
           WHERE link.task_id = ? AND dependency.id = ?`,
        )
        .get(id, failedDependencyId);
      assert(
        dependency &&
          ["denied", "cancelled"].includes(dependency.status),
        "dependency_not_failed",
        "Dependency is not denied or cancelled.",
        409,
      );
      this.db
        .prepare(
          `DELETE FROM task_dependencies
           WHERE task_id = ? AND depends_on_task_id = ?`,
        )
        .run(id, failedDependencyId);
      const remaining = this.db
        .prepare(
          `SELECT dependency.id, dependency.title, dependency.status
           FROM task_dependencies link
           JOIN tasks dependency ON dependency.id = link.depends_on_task_id
           WHERE link.task_id = ?
             AND dependency.status IN ('denied', 'cancelled')`,
        )
        .all(id);
      let eventId;
      if (remaining.length === 0) {
        eventId = this.transitionInTransaction(
          this.requireTask(id),
          "approved",
          {
            actor,
            operationKey: key,
            reason: "failed_dependency_removed",
            payload: { dependency },
          },
        );
      } else {
        this.db
          .prepare(
            `UPDATE tasks SET version = version + 1, updated_at = ?
             WHERE id = ?`,
          )
          .run(nowIso(this.clock), id);
        eventId = this.appendEvent({
          taskId: id,
          type: "task.failed_dependency_removed",
          actor,
          operationKey: key,
          payload: { dependency, remaining },
        });
      }
      return {
        eventId,
        removedDependency: dependency,
        remainingFailedDependencies: remaining,
        task: this.getTask(id),
      };
    });
  }

  humanComment(taskId, comment, { actor = "human", operationKey, expectedVersion }) {
    const text = assertString(comment, "comment", { max: 10_000 });
    return this.withOperation(operationKey, "human_comment", (key) => {
      const task = this.requireTask(taskId);
      assert(task.version === expectedVersion, "version_conflict", "Task changed.", 409, {
        currentVersion: task.version,
      });
      assert(
        task.status === "human_review",
        "illegal_transition",
        "Comments can be returned only from human review.",
        409,
      );
      const session = this.canonicalSessionForTask(task);
      assert(
        session,
        "session_not_found",
        "No development session is available for this feedback.",
        409,
      );
      const remediationGeneration = task.remediation_generation + 1;
      this.db
        .prepare(
          "UPDATE tasks SET remediation_generation = ? WHERE id = ?",
        )
        .run(remediationGeneration, task.id);
      const feedbackId = this.enqueueFeedbackInTransaction({
        taskId: task.id,
        sessionId: session.session_id,
        kind: "human_comment",
        sourceId: `human-comment:${key}`,
        content: {
          comment: text,
          remediationGeneration,
          criteria: task.criteria.map(({ id, text: criterionText }) => ({
            id,
            text: criterionText,
          })),
        },
        status: "pending",
        remediationGeneration,
      });
      const eventId = this.transitionInTransaction(task, "dev_fixing", {
        actor,
        operationKey: key,
        reason: "human_comment",
        payload: { comment: text, feedbackId, remediationGeneration },
      });
      return { eventId, feedbackId, task: this.getTask(task.id) };
    });
  }

  latestSessionForTask(taskId) {
    return this.db
      .prepare(
        "SELECT * FROM sessions WHERE task_id = ? ORDER BY started_at DESC LIMIT 1",
      )
      .get(taskId);
  }

  canonicalSessionForTask(task) {
    if (task.canonical_session_id) {
      const canonical = this.db
        .prepare("SELECT * FROM sessions WHERE session_id = ?")
        .get(task.canonical_session_id);
      if (canonical) return canonical;
    }
    return this.latestSessionForTask(task.id);
  }

  enqueueFeedbackInTransaction({
    taskId,
    sessionId = null,
    kind,
    sourceId,
    content,
    status = "pending",
    remediationGeneration = 0,
  }) {
    const id = randomUUID();
    const timestamp = nowIso(this.clock);
    this.db
      .prepare(
        `INSERT INTO feedback_outbox(
           id, task_id, session_id, kind, source_id, remediation_generation,
           content_json, status, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        taskId,
        sessionId,
        kind,
        sourceId,
        remediationGeneration,
        JSON.stringify(content),
        status,
        timestamp,
        timestamp,
      );
    return id;
  }

  claimFeedback(
    { owner, taskId = null, claimMs = 120_000 },
    { actor = "manager", operationKey },
  ) {
    const claimOwner = assertString(owner, "owner", { max: 200 });
    const scopedTaskId =
      taskId == null ? null : assertString(taskId, "taskId", { max: 160 });
    assertInteger(claimMs, "claimMs", 1_000, 900_000);
    return this.withOperation(operationKey, "claim_feedback", (key) => {
      const now = Number(this.clock());
      const feedback = this.db
        .prepare(
          `SELECT * FROM feedback_outbox
           WHERE (
             status = 'pending' OR
             (status = 'claimed' AND claim_expires_at <= ?)
           )
           AND (? IS NULL OR task_id = ?)
           ORDER BY created_at ASC, rowid ASC
           LIMIT 1`,
        )
        .get(now, scopedTaskId, scopedTaskId);
      if (!feedback) return { feedback: null };
      const timestamp = nowIso(this.clock);
      this.db
        .prepare(
          `UPDATE feedback_outbox SET status = 'claimed', claim_owner = ?,
             claim_operation_key = ?, claim_expires_at = ?, attempts = attempts + 1,
             updated_at = ?
           WHERE id = ?`,
        )
        .run(claimOwner, key, now + claimMs, timestamp, feedback.id);
      this.appendEvent({
        taskId: feedback.task_id,
        type: "feedback.claimed",
        actor,
        payload: { feedbackId: feedback.id, owner: claimOwner },
      });
      return { feedback: this.getFeedback(feedback.id) };
    });
  }

  acknowledgeFeedback(
    feedbackId,
    { owner, receipt },
    { actor = "manager", operationKey },
  ) {
    const id = assertString(feedbackId, "feedbackId", { max: 160 });
    const claimOwner = assertString(owner, "owner", { max: 200 });
    const deliveryReceipt = assertString(receipt, "receipt", { max: 2_000 });
    return this.withOperation(operationKey, "ack_feedback", (key) => {
      const feedback = this.db
        .prepare("SELECT * FROM feedback_outbox WHERE id = ?")
        .get(id);
      assert(feedback, "feedback_not_found", "Feedback item was not found.", 404);
      assert(
        feedback.status === "claimed" && feedback.claim_owner === claimOwner,
        "feedback_claim_mismatch",
        "Feedback must be acknowledged by its current claim owner.",
        409,
      );
      const timestamp = nowIso(this.clock);
      this.db
        .prepare(
          `UPDATE feedback_outbox SET status = 'delivered', delivery_receipt = ?,
             claim_expires_at = NULL, delivered_at = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(deliveryReceipt, timestamp, timestamp, id);
      if (["manager_review", "human_comment"].includes(feedback.kind)) {
        this.db
          .prepare(
            `UPDATE tasks SET remediation_delivered_generation =
               MAX(remediation_delivered_generation, ?)
             WHERE id = ?`,
          )
          .run(feedback.remediation_generation, feedback.task_id);
      }
      const eventId = this.appendEvent({
        taskId: feedback.task_id,
        type: "feedback.delivered",
        actor,
        operationKey: key,
        payload: { feedbackId: id, receipt: deliveryReceipt },
      });
      return { eventId, feedback: this.getFeedback(id) };
    });
  }

  releaseFeedback(
    feedbackId,
    { owner, reason },
    { actor = "manager", operationKey },
  ) {
    const id = assertString(feedbackId, "feedbackId", { max: 160 });
    const claimOwner = assertString(owner, "owner", { max: 200 });
    const releaseReason = assertString(reason, "reason", { max: 2_000 });
    return this.withOperation(operationKey, "release_feedback", (key) => {
      const feedback = this.db
        .prepare("SELECT * FROM feedback_outbox WHERE id = ?")
        .get(id);
      assert(feedback, "feedback_not_found", "Feedback item was not found.", 404);
      assert(
        feedback.status === "claimed" && feedback.claim_owner === claimOwner,
        "feedback_claim_mismatch",
        "Feedback must be released by its current claim owner.",
        409,
      );
      this.db
        .prepare(
          `UPDATE feedback_outbox SET status = 'pending', claim_owner = NULL,
             claim_operation_key = NULL, claim_expires_at = NULL, updated_at = ?
           WHERE id = ?`,
        )
        .run(nowIso(this.clock), id);
      const eventId = this.appendEvent({
        taskId: feedback.task_id,
        type: "feedback.released",
        actor,
        operationKey: key,
        payload: { feedbackId: id, reason: releaseReason },
      });
      return { eventId, feedback: this.getFeedback(id) };
    });
  }

  getFeedback(feedbackId) {
    const row = this.db
      .prepare("SELECT * FROM feedback_outbox WHERE id = ?")
      .get(feedbackId);
    if (!row) return null;
    return {
      ...row,
      content: parseJson(row.content_json, `feedback ${row.id}`),
      content_json: undefined,
    };
  }

  requestStop(
    taskId,
    reason,
    { actor = "human", operationKey, expectedVersion },
  ) {
    const id = assertString(taskId, "taskId", { max: 160 });
    const stopReason = assertString(reason, "reason", { max: 5_000 });
    return this.withOperation(operationKey, "request_stop", (key) => {
      const task = this.requireTask(id);
      assert(
        task.version === expectedVersion,
        "version_conflict",
        "Task changed before the stop request.",
        409,
        { currentVersion: task.version },
      );
      assert(
        ["in_progress", "manager_review", "human_review", "dev_fixing", "blocked", "stale"].includes(
          task.status,
        ),
        "stop_not_allowed",
        `Task ${id} cannot request stop from ${task.status}.`,
        409,
      );
      const session = this.canonicalSessionForTask(task);
      assert(
        session &&
          !TERMINAL_SESSION_STATUSES.has(session.status),
        "stop_not_allowed",
        "No live canonical session exists to stop.",
        409,
      );
      const intent = this.latestDispatchIntent(id);
      const feedbackId = this.enqueueFeedbackInTransaction({
        taskId: id,
        sessionId: session?.session_id ?? null,
        kind: "stop_request",
        sourceId: `stop-request:${key}`,
        content: {
          reason: stopReason,
          correlationKey: intent?.correlation_key ?? null,
          instruction:
            "Stop work, do not merge, and report a final stopped status to the Manager.",
        },
      });
      const eventId = this.transitionInTransaction(task, "needs_human", {
        actor,
        operationKey: key,
        reason: "stop_requested",
        payload: { feedbackId, sessionId: session?.session_id ?? null },
      });
      return { eventId, feedbackId, task: this.getTask(id) };
    });
  }

  confirmCancellation(
    taskId,
    { actor = "human", operationKey, expectedVersion },
  ) {
    const id = assertString(taskId, "taskId", { max: 160 });
    return this.withOperation(operationKey, "confirm_cancellation", (key) => {
      const task = this.requireTask(id);
      assert(
        task.version === expectedVersion,
        "version_conflict",
        "Task changed before cancellation confirmation.",
        409,
        { currentVersion: task.version },
      );
      assert(
        task.status === "needs_human" && task.attention_reason === "stop_requested",
        "cancellation_not_ready",
        "Task is not awaiting stop confirmation.",
        409,
      );
      const session = this.canonicalSessionForTask(task);
      const live = this.db
        .prepare(
          `SELECT session_id, status FROM sessions
           WHERE task_id = ?
             AND status NOT IN ('completed', 'stopped', 'terminated', 'cancelled', 'merged')`,
        )
        .all(id);
      const undeliveredStops = this.db
        .prepare(
          `SELECT id, status FROM feedback_outbox
           WHERE task_id = ? AND kind = 'stop_request'
             AND status <> 'delivered'`,
        )
        .all(id);
      assert(
        session &&
          live.length === 0 &&
          undeliveredStops.length === 0,
        "session_still_active",
        "Every session must be terminal and every stop request delivered before cancellation.",
        409,
        { live, undeliveredStops },
      );
      this.db
        .prepare(
          `UPDATE session_reconciliations SET status = 'resolved',
             resolved_at = ? WHERE task_id = ? AND status = 'pending'`,
        )
        .run(nowIso(this.clock), id);
      const eventId = this.transitionInTransaction(task, "cancelled", {
        actor,
        operationKey: key,
        reason: "session_stop_confirmed",
        payload: { sessionId: session.session_id },
      });
      return { eventId, task: this.getTask(id) };
    });
  }

  proposeAmendment(
    input,
    { actor = "developer", operationKey },
  ) {
    const taskId = assertString(input.taskId, "taskId", { max: 160 });
    const criterionId =
      input.criterionId == null
        ? null
        : assertString(input.criterionId, "criterionId", { max: 160 });
    const proposedText = assertString(input.proposedText, "proposedText", {
      max: 1_000,
    });
    const rationale = assertString(input.rationale, "rationale", { max: 5_000 });
    return this.withOperation(operationKey, "propose_amendment", (key) => {
      const task = this.requireTask(taskId);
      assert(
        ["in_progress", "dev_fixing", "manager_review"].includes(task.status),
        "amendment_not_allowed",
        `Criteria cannot be amended while task is ${task.status}.`,
        409,
      );
      if (criterionId) {
        assert(
          this.db
            .prepare("SELECT 1 FROM criteria WHERE id = ? AND task_id = ?")
            .get(criterionId, taskId),
          "criterion_not_found",
          "Criterion not found on this task.",
          404,
        );
      }
      assert(
        !this.db
          .prepare(
            "SELECT 1 FROM criteria_amendments WHERE task_id = ? AND status = 'pending'",
          )
          .get(taskId),
        "amendment_pending",
        "This task already has a pending criterion amendment.",
        409,
      );
      const amendmentId = randomUUID();
      const timestamp = nowIso(this.clock);
      this.db
        .prepare(
          `INSERT INTO criteria_amendments(
             id, task_id, criterion_id, proposed_text, rationale, status,
             proposed_by, created_at
           ) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)`,
        )
        .run(
          amendmentId,
          taskId,
          criterionId,
          proposedText,
          rationale,
          actor,
          timestamp,
        );
      const eventId = this.transitionInTransaction(task, "needs_human", {
        actor,
        operationKey: key,
        reason: "criterion_amendment",
        payload: { amendmentId },
      });
      return { eventId, amendmentId, task: this.getTask(taskId) };
    });
  }

  decideAmendment(
    amendmentId,
    decision,
    { actor = "human", operationKey, expectedVersion },
  ) {
    const id = assertString(amendmentId, "amendmentId", { max: 160 });
    assert(
      decision === "accepted" || decision === "rejected",
      "invalid_input",
      "decision must be accepted or rejected.",
    );
    return this.withOperation(operationKey, `amendment_${decision}`, (key) => {
      const amendment = this.db
        .prepare(
          "SELECT * FROM criteria_amendments WHERE id = ? AND status = 'pending'",
        )
        .get(id);
      assert(amendment, "amendment_not_found", "Pending amendment not found.", 404);
      const task = this.requireTask(amendment.task_id);
      assert(
        task.version === expectedVersion,
        "version_conflict",
        "Task changed before the amendment decision.",
        409,
        { currentVersion: task.version },
      );
      assert(
        task.status === "needs_human" && task.resume_status,
        "invalid_amendment_state",
        "Task is not waiting for this amendment decision.",
        409,
      );
      const timestamp = nowIso(this.clock);
      if (decision === "accepted") {
        if (amendment.criterion_id) {
          this.db
            .prepare(
              "UPDATE criteria SET text = ?, updated_at = ? WHERE id = ? AND task_id = ?",
            )
            .run(
              amendment.proposed_text,
              timestamp,
              amendment.criterion_id,
              task.id,
            );
        } else {
          const next = this.db
            .prepare(
              "SELECT COALESCE(MAX(position), -1) + 1 AS position FROM criteria WHERE task_id = ?",
            )
            .get(task.id);
          this.db
            .prepare(
              `INSERT INTO criteria(id, task_id, position, text, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?)`,
            )
            .run(
              randomUUID(),
              task.id,
              next.position,
              amendment.proposed_text,
              timestamp,
              timestamp,
            );
        }
      }
      this.db
        .prepare(
          `UPDATE criteria_amendments SET status = ?, decided_by = ?, decided_at = ?
           WHERE id = ?`,
        )
        .run(decision, actor, timestamp, id);
      const eventId = this.transitionInTransaction(task, task.resume_status, {
        actor,
        operationKey: key,
        reason: `criterion_amendment_${decision}`,
        payload: { amendmentId: id },
      });
      return { eventId, decision, task: this.getTask(task.id) };
    });
  }

  planDispatch() {
    const candidates = this.db
      .prepare(
        `SELECT * FROM tasks WHERE status = 'approved'
         ORDER BY priority DESC, created_at ASC`,
      )
      .all()
      .map(mapTask);
    const active = this.db
      .prepare(
        `SELECT task.id, task.title, task.target_project_id, task.scope_json,
                task.status
         FROM tasks task
         WHERE task.status IN (${ACTIVE_COLLISION_STATUSES.map(() => "?").join(", ")})
            OR (
              task.status IN ('blocked', 'stale', 'needs_human')
              AND task.resume_status IS NOT NULL
              AND EXISTS (
                SELECT 1 FROM sessions session
                WHERE session.task_id = task.id
                  AND session.status NOT IN ('merged', 'cancelled', 'stopped', 'terminated')
              )
            )`,
      )
      .all(...ACTIVE_COLLISION_STATUSES)
      .map((task) => ({ ...task, scope: parseJson(task.scope_json, "active scope") }));
    const ready = [];
    const waiting = [];

    for (const task of candidates) {
      const dependencies = this.db
        .prepare(
          `SELECT dependency.id, dependency.title, dependency.status
           FROM task_dependencies link
           JOIN tasks dependency ON dependency.id = link.depends_on_task_id
           WHERE link.task_id = ?`,
        )
        .all(task.id);
      const failed = dependencies.filter((dependency) =>
        ["denied", "cancelled"].includes(dependency.status),
      );
      if (failed.length > 0) {
        waiting.push({
          taskId: task.id,
          reason: "unsatisfiable_dependency",
          blockedBy: failed.map(({ id, title, status }) => ({
            id,
            title,
            status,
          })),
        });
        continue;
      }
      const incomplete = dependencies.filter((dependency) => dependency.status !== "done");
      if (incomplete.length > 0) {
        waiting.push({
          taskId: task.id,
          reason: "dependencies",
          blockedBy: incomplete.map(({ id, title, status }) => ({ id, title, status })),
        });
        continue;
      }

      const collision = [...active, ...ready].find(
        (other) =>
          other.target_project_id === task.target_project_id &&
          scopesOverlap(task.scope, other.scope),
      );
      if (collision) {
        waiting.push({
          taskId: task.id,
          reason: "predicted_scope_collision",
          blockedBy: [{ id: collision.id ?? collision.taskId, title: collision.title }],
        });
        continue;
      }
      ready.push(task);
    }

    return {
      generatedAt: nowIso(this.clock),
      ready: ready.map((task) => ({
        taskId: task.id,
        title: task.title,
        projectId: task.target_project_id,
        scopes: task.scope,
        priority: task.priority,
      })),
      waiting,
    };
  }

  wouldCreateDependencyCycle(taskId, dependencyId) {
    return Boolean(
      this.db
        .prepare(
          `WITH RECURSIVE ancestors(id) AS (
             SELECT ?
             UNION
             SELECT link.depends_on_task_id
             FROM task_dependencies link
             JOIN ancestors ON link.task_id = ancestors.id
           )
           SELECT 1 FROM ancestors WHERE id = ? LIMIT 1`,
        )
        .get(dependencyId, taskId),
    );
  }

  prepareDispatch(
    taskId,
    { actor = "manager", operationKey, owner, leaseMs = 120_000 },
  ) {
    const id = assertString(taskId, "taskId", { max: 160 });
    const leaseOwner = assertString(owner, "owner", { max: 200 });
    assertInteger(leaseMs, "leaseMs", 1_000, 900_000);
    return this.withOperation(operationKey, "prepare_dispatch", (key) => {
      const plan = this.planDispatch();
      assert(
        plan.ready.some((task) => task.taskId === id),
        "task_not_dispatchable",
        "Task is not currently dispatchable.",
        409,
        { waiting: plan.waiting.find((task) => task.taskId === id) ?? null },
      );
      const resourceKey = `task:${id}:dispatch`;
      this.acquireLeaseInTransaction(resourceKey, leaseOwner, key, leaseMs);
      const task = this.requireTask(id);
      const unresolvedIntent = this.db
        .prepare(
          `SELECT * FROM dispatch_intents
           WHERE task_id = ? AND status = 'prepared'
           ORDER BY created_at DESC, rowid DESC LIMIT 1`,
        )
        .get(id);
      assert(
        !unresolvedIntent,
        "dispatch_reconciliation_required",
        "An earlier dispatch intent must be reconciled before redispatch.",
        409,
        unresolvedIntent
          ? {
              intentId: unresolvedIntent.id,
              correlationKey: unresolvedIntent.correlation_key,
              sessionName: unresolvedIntent.session_name,
            }
          : undefined,
      );
      const hash = createHash("sha256")
        .update(`${id}:${key}`)
        .digest("hex")
        .slice(0, 16);
      const intentId = randomUUID();
      const correlationKey = `agent-os-${hash}`;
      const sessionName = `Agent OS ${hash}`;
      const timestamp = nowIso(this.clock);
      this.db
        .prepare(
          `INSERT INTO dispatch_intents(
             id, task_id, project_id, owner, prepare_operation_key,
             correlation_key, session_name, status, expires_at, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, 'prepared', ?, ?, ?)`,
        )
        .run(
          intentId,
          id,
          task.target_project_id,
          leaseOwner,
          key,
          correlationKey,
          sessionName,
          Number(this.clock()) + leaseMs,
          timestamp,
          timestamp,
        );
      const eventId = this.transitionInTransaction(task, "dispatching", {
        actor,
        operationKey: key,
        reason: "dispatch_prepared",
        payload: { intentId, correlationKey, sessionName },
      });
      const state = this.getTask(id);
      return {
        eventId,
        lease: { resourceKey, owner: leaseOwner },
        intent: { id: intentId, correlationKey, sessionName },
        task: state,
        kickoffPrompt: this.buildKickoffPrompt(state, {
          intentId,
          correlationKey,
          sessionName,
        }),
      };
    });
  }

  acquireLeaseInTransaction(resourceKey, owner, operationKey, leaseMs) {
    const now = Number(this.clock());
    const existing = this.db
      .prepare("SELECT * FROM leases WHERE resource_key = ?")
      .get(resourceKey);
    assert(
      !existing || existing.expires_at <= now || existing.operation_key === operationKey,
      "lease_conflict",
      `Resource ${resourceKey} is leased by ${existing?.owner}.`,
      409,
      existing ? { owner: existing.owner, expiresAt: existing.expires_at } : undefined,
    );
    this.db
      .prepare(
        `INSERT INTO leases(resource_key, owner, operation_key, expires_at, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(resource_key) DO UPDATE SET owner = excluded.owner,
           operation_key = excluded.operation_key, expires_at = excluded.expires_at,
           updated_at = excluded.updated_at`,
      )
      .run(
        resourceKey,
        owner,
        operationKey,
        now + leaseMs,
        nowIso(this.clock),
      );
  }

  recordDispatch(
    input,
    { actor = "manager", operationKey },
  ) {
    const taskId = assertString(input.taskId, "taskId", { max: 160 });
    const sessionId = assertString(input.sessionId, "sessionId", { max: 200 });
    const projectId = assertString(input.projectId, "projectId", { max: 160 });
    const owner = assertString(input.owner, "owner", { max: 200 });
    const intentId = assertString(input.intentId, "intentId", { max: 160 });
    const correlationKey = assertString(input.correlationKey, "correlationKey", {
      max: 160,
    });
    const devModel =
      input.devModel == null
        ? null
        : assertString(input.devModel, "devModel", { max: 100 });
    return this.withOperation(operationKey, "record_dispatch", (key) => {
      const intent = this.requireDispatchIntent(intentId, taskId, correlationKey);
      assert(
        intent.owner === owner,
        "dispatch_owner_mismatch",
        "Only the dispatch intent owner can record the session. Use reconciliation after expiry.",
        409,
      );
      return this.finalizeDispatchInTransaction({
        intent,
        taskId,
        sessionId,
        projectId,
        owner,
        devModel,
        metadata: input.metadata ?? {},
        actor,
        operationKey: key,
        reconciled: false,
      });
    });
  }

  reconcileDispatch(input, { actor = "manager", operationKey }) {
    const taskId = assertString(input.taskId, "taskId", { max: 160 });
    const sessionId = assertString(input.sessionId, "sessionId", { max: 200 });
    const projectId = assertString(input.projectId, "projectId", { max: 160 });
    const owner = assertString(input.owner, "owner", { max: 200 });
    const intentId = assertString(input.intentId, "intentId", { max: 160 });
    const correlationKey = assertString(input.correlationKey, "correlationKey", {
      max: 160,
    });
    const devModel =
      input.devModel == null
        ? null
        : assertString(input.devModel, "devModel", { max: 100 });
    return this.withOperation(operationKey, "reconcile_dispatch", (key) => {
      const intent = this.requireDispatchIntent(intentId, taskId, correlationKey);
      assert(
        intent.owner === owner || intent.expires_at <= Number(this.clock()),
        "dispatch_owner_mismatch",
        "Another owner still holds the dispatch reconciliation window.",
        409,
      );
      return this.finalizeDispatchInTransaction({
        intent,
        taskId,
        sessionId,
        projectId,
        owner,
        devModel,
        metadata: input.metadata ?? {},
        actor,
        operationKey: key,
        reconciled: true,
      });
    });
  }

  requireDispatchIntent(intentId, taskId, correlationKey) {
    const intent = this.db
      .prepare("SELECT * FROM dispatch_intents WHERE id = ?")
      .get(intentId);
    assert(intent, "dispatch_intent_not_found", "Dispatch intent was not found.", 404);
    assert(
      intent.task_id === taskId && intent.correlation_key === correlationKey,
      "dispatch_intent_mismatch",
      "Dispatch intent does not match the task and correlation.",
      409,
    );
    return intent;
  }

  latestDispatchIntent(taskId) {
    return this.db
      .prepare(
        "SELECT * FROM dispatch_intents WHERE task_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1",
      )
      .get(taskId);
  }

  finalizeDispatchInTransaction({
    intent,
    taskId,
    sessionId,
    projectId,
    owner,
    devModel,
    metadata,
    actor,
    operationKey,
    reconciled,
  }) {
    const task = this.requireTask(taskId);
    assert(
      task.target_project_id === projectId && intent.project_id === projectId,
      "project_mismatch",
      "Session project does not match the task target.",
      409,
    );
    if (intent.status === "recorded") {
      assert(
        intent.session_id === sessionId,
        "dispatch_already_recorded",
        "Dispatch intent is already bound to another session.",
        409,
      );
      return {
        eventId: null,
        task,
        sessionId,
        intentId: intent.id,
        reconciled,
      };
    }
    assert(
      task.status === "dispatching" &&
        intent.status === "prepared",
      "illegal_transition",
      "Dispatch intent cannot be finalized from its current state.",
      409,
    );
    const timestamp = nowIso(this.clock);
    this.db
      .prepare(
        `UPDATE dispatch_intents SET owner = ?, status = 'recorded',
           session_id = ?, reconciliation_checked_at = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(owner, sessionId, reconciled ? timestamp : null, timestamp, intent.id);
    this.db
      .prepare(
        `INSERT INTO sessions(
           session_id, task_id, project_id, status, dev_model, metadata_json,
           started_at, last_seen_at, dispatch_intent_id
         ) VALUES (?, ?, ?, 'running', ?, ?, ?, ?, ?)`,
      )
      .run(
        sessionId,
        taskId,
        projectId,
        devModel,
        JSON.stringify(metadata),
        timestamp,
        timestamp,
        intent.id,
      );
    this.db
      .prepare("UPDATE tasks SET canonical_session_id = ? WHERE id = ?")
      .run(sessionId, taskId);
    this.db
      .prepare("DELETE FROM leases WHERE resource_key = ?")
      .run(`task:${taskId}:dispatch`);
    const eventId = this.transitionInTransaction(task, "in_progress", {
      actor,
      operationKey,
      reason: reconciled ? "session_reconciled" : "session_created",
      payload: {
        sessionId,
        projectId,
        devModel,
        intentId: intent.id,
        correlationKey: intent.correlation_key,
      },
    });
    return {
      eventId,
      task: this.getTask(taskId),
      sessionId,
      intentId: intent.id,
      reconciled,
    };
  }

  failDispatch(input, { actor = "manager", operationKey }) {
    const id = assertString(input.taskId, "taskId", { max: 160 });
    const intentId = assertString(input.intentId, "intentId", { max: 160 });
    const correlationKey = assertString(input.correlationKey, "correlationKey", {
      max: 160,
    });
    const owner = assertString(input.owner, "owner", { max: 200 });
    const failureReason = assertString(input.reason, "reason", { max: 5_000 });
    return this.withOperation(operationKey, "fail_dispatch", (key) => {
      const task = this.requireTask(id);
      const intent = this.requireDispatchIntent(intentId, id, correlationKey);
      assert(
        task.status === "dispatching",
        "illegal_transition",
        "Only a dispatching task can record dispatch failure.",
        409,
      );
      assert(
        intent.status === "prepared" &&
          (intent.owner === owner || intent.expires_at <= Number(this.clock())),
        "dispatch_owner_mismatch",
        "Dispatch failure can be recorded only by the owner or after intent expiry.",
        409,
      );
      const timestamp = nowIso(this.clock);
      this.db
        .prepare(
          `UPDATE dispatch_intents SET status = 'failed', owner = ?,
             reconciliation_checked_at = ?, failure_reason = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(owner, timestamp, failureReason, timestamp, intent.id);
      this.db
        .prepare("DELETE FROM leases WHERE resource_key = ?")
        .run(`task:${id}:dispatch`);
      const eventId = this.transitionInTransaction(task, "blocked", {
        actor,
        operationKey: key,
        reason: failureReason,
        resumeStatus: "approved",
      });
      return { eventId, intentId, task: this.getTask(id) };
    });
  }

  markDispatchCreation(
    input,
    { heartbeat = false, actor = "manager", operationKey },
  ) {
    const taskId = assertString(input.taskId, "taskId", { max: 160 });
    const intentId = assertString(input.intentId, "intentId", { max: 160 });
    const correlationKey = assertString(input.correlationKey, "correlationKey", {
      max: 160,
    });
    const owner = assertString(input.owner, "owner", { max: 200 });
    const leaseMs = assertInteger(
      input.leaseMs ?? 600_000,
      "leaseMs",
      30_000,
      900_000,
    );
    return this.withOperation(
      operationKey,
      heartbeat ? "heartbeat_dispatch_creation" : "start_dispatch_creation",
      (key) => {
        const task = this.requireTask(taskId);
        const intent = this.requireDispatchIntent(
          intentId,
          taskId,
          correlationKey,
        );
        const now = Number(this.clock());
        assert(
          task.status === "dispatching" &&
            intent.status === "prepared" &&
            intent.owner === owner,
          "dispatch_creation_not_allowed",
          "Dispatch creation phase does not match the active intent owner.",
          409,
        );
        if (heartbeat) {
          assert(
            intent.create_started_at != null &&
              now <= (intent.create_deadline ?? 0),
            "dispatch_creation_quiescing",
            "Creation heartbeat arrived after the conservative creation deadline.",
            409,
          );
        } else {
          assert(
            intent.create_started_at == null && now <= intent.expires_at,
            "dispatch_creation_not_allowed",
            "Creation must start once and before the prepared intent expires.",
            409,
          );
        }
        const deadline = now + leaseMs;
        const timestamp = nowIso(this.clock);
        this.db
          .prepare(
            `UPDATE dispatch_intents SET
               create_started_at = COALESCE(create_started_at, ?),
               create_heartbeat_at = ?, create_deadline = ?,
               expires_at = MAX(expires_at, ?), updated_at = ?
             WHERE id = ?`,
          )
          .run(now, now, deadline, deadline, timestamp, intent.id);
        this.db
          .prepare(
            `UPDATE leases SET expires_at = ?, updated_at = ?
             WHERE resource_key = ? AND owner = ?`,
          )
          .run(deadline, timestamp, `task:${taskId}:dispatch`, owner);
        const eventId = this.appendEvent({
          taskId,
          type: heartbeat
            ? "dispatch.creation_heartbeat"
            : "dispatch.creation_started",
          actor,
          operationKey: key,
          payload: { intentId, correlationKey, deadline },
        });
        return {
          eventId,
          intentId,
          correlationKey,
          createDeadline: deadline,
        };
      },
    );
  }

  recordNegativeDispatchCheck(
    input,
    { actor = "manager", operationKey },
  ) {
    const taskId = assertString(input.taskId, "taskId", { max: 160 });
    const intentId = assertString(input.intentId, "intentId", { max: 160 });
    const correlationKey = assertString(input.correlationKey, "correlationKey", {
      max: 160,
    });
    const receipt = assertString(input.receipt, "receipt", { max: 5_000 });
    return this.withOperation(operationKey, "negative_dispatch_check", (key) => {
      const task = this.requireTask(taskId);
      const intent = this.requireDispatchIntent(
        intentId,
        taskId,
        correlationKey,
      );
      const now = Number(this.clock());
      const quiescentAt =
        intent.create_started_at == null
          ? intent.expires_at
          : Math.max(
              intent.create_deadline ?? 0,
              (intent.create_heartbeat_at ?? intent.create_started_at) +
                CREATE_SILENCE_MS,
            );
      assert(
        task.status === "dispatching" &&
          intent.status === "prepared" &&
          now >= quiescentAt,
        "dispatch_not_quiescent",
        "Dispatch creation is not yet conservatively quiescent.",
        409,
        { quiescentAt },
      );
      const prior = this.db
        .prepare(
          `SELECT COUNT(*) AS count, MAX(checked_at_ms) AS lastCheckedAt
           FROM dispatch_reconciliation_checks WHERE intent_id = ?`,
        )
        .get(intent.id);
      if (prior.count > 0) {
        assert(
          now - prior.lastCheckedAt >= NEGATIVE_CHECK_GRACE_MS,
          "negative_check_grace",
          "Repeat the exact-correlation search after the required grace interval.",
          409,
          {
            nextCheckAt: prior.lastCheckedAt + NEGATIVE_CHECK_GRACE_MS,
          },
        );
      }
      const checkNumber = prior.count + 1;
      const timestamp = nowIso(this.clock);
      const checkId = randomUUID();
      this.db
        .prepare(
          `INSERT INTO dispatch_reconciliation_checks(
             id, intent_id, check_number, result, receipt, checked_at_ms, checked_at
           ) VALUES (?, ?, ?, 'negative', ?, ?, ?)`,
        )
        .run(checkId, intent.id, checkNumber, receipt, now, timestamp);
      this.db
        .prepare(
          `UPDATE dispatch_intents SET reconciliation_checked_at = ?,
             reconciliation_receipt = ?, updated_at = ? WHERE id = ?`,
        )
        .run(timestamp, receipt, timestamp, intent.id);
      const eventId = this.appendEvent({
        taskId,
        type: "dispatch.negative_correlation_check",
        actor,
        operationKey: key,
        payload: {
          intentId,
          correlationKey,
          checkId,
          checkNumber,
          receipt,
        },
      });
      return {
        eventId,
        checkId,
        checkNumber,
        eligibleForAbandonment: checkNumber >= 2,
        nextCheckAt: now + NEGATIVE_CHECK_GRACE_MS,
      };
    });
  }

  abandonDispatch(input, { actor = "manager", operationKey }) {
    const taskId = assertString(input.taskId, "taskId", { max: 160 });
    const intentId = assertString(input.intentId, "intentId", { max: 160 });
    const correlationKey = assertString(input.correlationKey, "correlationKey", {
      max: 160,
    });
    const owner = assertString(input.owner, "owner", { max: 200 });
    const receipt = assertString(
      input.negativeSearchReceipt,
      "negativeSearchReceipt",
      { max: 5_000 },
    );
    return this.withOperation(operationKey, "abandon_dispatch", (key) => {
      const task = this.requireTask(taskId);
      const intent = this.requireDispatchIntent(
        intentId,
        taskId,
        correlationKey,
      );
      assert(
        task.status === "dispatching" && intent.status === "prepared",
        "dispatch_abandonment_not_allowed",
        "Only an unresolved prepared dispatch can be abandoned.",
        409,
      );
      assert(
        intent.expires_at <= Number(this.clock()),
        "dispatch_intent_not_expired",
        "Dispatch intent cannot be abandoned before its reconciliation window expires.",
        409,
        { expiresAt: intent.expires_at },
      );
      const checks = this.db
        .prepare(
          `SELECT COUNT(*) AS count, MIN(checked_at_ms) AS firstCheckedAt,
                  MAX(checked_at_ms) AS lastCheckedAt
           FROM dispatch_reconciliation_checks WHERE intent_id = ?`,
        )
        .get(intent.id);
      const latestCheck = this.db
        .prepare(
          `SELECT receipt FROM dispatch_reconciliation_checks
           WHERE intent_id = ? ORDER BY check_number DESC LIMIT 1`,
        )
        .get(intent.id);
      assert(
        checks.count >= 2 &&
          checks.lastCheckedAt - checks.firstCheckedAt >=
            NEGATIVE_CHECK_GRACE_MS &&
          latestCheck?.receipt === receipt,
        "dispatch_quiescence_unproven",
        "Abandonment requires two durable negative correlation checks separated by the grace interval.",
        409,
      );
      const quiescentAt =
        intent.create_started_at == null
          ? intent.expires_at
          : Math.max(
              intent.create_deadline ?? 0,
              (intent.create_heartbeat_at ?? intent.create_started_at) +
                CREATE_SILENCE_MS,
            );
      assert(
        checks.firstCheckedAt >= quiescentAt,
        "dispatch_quiescence_unproven",
        "Negative checks predate the final creation heartbeat/deadline.",
        409,
      );
      const now = Number(this.clock());
      const timestamp = nowIso(this.clock);
      this.db
        .prepare(
          `UPDATE dispatch_intents SET status = 'failed', owner = ?,
             reconciliation_checked_at = ?, reconciliation_receipt = ?,
             failure_reason = 'abandoned_after_negative_correlation_search',
             abandoned_at = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(owner, timestamp, receipt, now, timestamp, intent.id);
      this.db
        .prepare("UPDATE tasks SET retry_not_before = ? WHERE id = ?")
        .run(now + LATE_RESULT_GRACE_MS, taskId);
      this.db
        .prepare("DELETE FROM leases WHERE resource_key = ?")
        .run(`task:${taskId}:dispatch`);
      const eventId = this.transitionInTransaction(task, "blocked", {
        actor,
        operationKey: key,
        reason: "dispatch_abandoned_after_negative_search",
        resumeStatus: "approved",
        payload: {
          intentId,
          correlationKey,
          negativeSearchReceipt: receipt,
          retryNotBefore: now + LATE_RESULT_GRACE_MS,
        },
      });
      return {
        eventId,
        intentId,
        task: this.getTask(taskId),
      };
    });
  }

  attachLateDispatch(input, { actor = "manager", operationKey }) {
    const taskId = assertString(input.taskId, "taskId", { max: 160 });
    const sessionId = assertString(input.sessionId, "sessionId", { max: 200 });
    const projectId = assertString(input.projectId, "projectId", { max: 160 });
    const owner = assertString(input.owner, "owner", { max: 200 });
    const intentId = assertString(input.intentId, "intentId", { max: 160 });
    const correlationKey = assertString(input.correlationKey, "correlationKey", {
      max: 160,
    });
    const devModel =
      input.devModel == null
        ? null
        : assertString(input.devModel, "devModel", { max: 100 });
    return this.withOperation(operationKey, "attach_late_dispatch", (key) => {
      const task = this.requireTask(taskId);
      const intent = this.requireDispatchIntent(
        intentId,
        taskId,
        correlationKey,
      );
      assert(
        intent.project_id === projectId &&
          (intent.status === "prepared" ||
            (intent.status === "failed" && intent.abandoned_at != null)),
        "late_dispatch_not_attachable",
        "Only a correlated prepared or abandoned intent can attach as a late session.",
        409,
      );
      const existing = this.db
        .prepare("SELECT * FROM sessions WHERE dispatch_intent_id = ?")
        .get(intent.id);
      if (existing) {
        assert(
          existing.session_id === sessionId,
          "dispatch_already_recorded",
          "Intent is already attached to another session.",
          409,
        );
        return {
          eventId: null,
          task,
          sessionId,
          intentId,
          idempotentAttachment: true,
        };
      }
      const now = Number(this.clock());
      const timestamp = nowIso(this.clock);
      this.db
        .prepare(
          `INSERT INTO sessions(
             session_id, task_id, project_id, status, dev_model, metadata_json,
             started_at, last_seen_at, dispatch_intent_id
           ) VALUES (?, ?, ?, 'running', ?, ?, ?, ?, ?)`,
        )
        .run(
          sessionId,
          taskId,
          projectId,
          devModel,
          JSON.stringify(input.metadata ?? {}),
          timestamp,
          timestamp,
          intent.id,
        );
      this.db
        .prepare(
          `UPDATE dispatch_intents SET
             status = CASE WHEN status = 'prepared' THEN 'recorded' ELSE status END,
             owner = ?, session_id = ?, late_session_attached_at = ?,
             updated_at = ? WHERE id = ?`,
        )
        .run(owner, sessionId, now, timestamp, intent.id);
      this.db
        .prepare(
          `UPDATE dispatch_intents SET status = 'failed', abandoned_at = ?,
             failure_reason = 'superseded_by_late_session_reconciliation',
             updated_at = ?
           WHERE task_id = ? AND id <> ? AND status = 'prepared'`,
        )
        .run(now, timestamp, taskId, intent.id);
      this.db
        .prepare("DELETE FROM leases WHERE resource_key = ?")
        .run(`task:${taskId}:dispatch`);
      const feedbackId = this.enqueueFeedbackInTransaction({
        taskId,
        sessionId,
        kind: "stop_request",
        sourceId: `late-session:${intent.id}`,
        content: {
          reason: "Late correlated session appeared after dispatch quiescence.",
          correlationKey,
          intentId,
          instruction:
            "Stop this late session, do not merge, and report terminal session state.",
        },
      });
      this.registerSessionReconciliationInTransaction({
        taskId,
        sessionId,
        reason: "late_session",
      });
      if (
        !(
          task.status === "needs_human" &&
          task.attention_reason === "stop_requested"
        )
      ) {
        this.forceExternalReconciliationInTransaction(task, {
          sessionId,
          reason: "late_session_reconciliation",
        });
      }
      const eventId = this.appendEvent({
        taskId,
        type: "dispatch.late_session_attached",
        actor,
        operationKey: key,
        payload: {
          intentId,
          correlationKey,
          sessionId,
          feedbackId,
        },
      });
      return {
        eventId,
        feedbackId,
        sessionId,
        intentId,
        task: this.getTask(taskId),
      };
    });
  }

  forceExternalReconciliationInTransaction(task, { sessionId, reason }) {
    if (
      task.status === "needs_human" &&
      task.attention_reason === "external_session_reconciliation"
    ) {
      return;
    }
    const resumeStatus = ATTENTION_STATUSES.has(task.status)
      ? task.resume_status
      : task.status === "dispatching"
        ? "approved"
        : task.status;
    this.db
      .prepare(
        `UPDATE tasks SET status = 'needs_human', resume_status = ?,
           attention_reason = 'external_session_reconciliation',
           retry_not_before = NULL, version = version + 1, updated_at = ?
         WHERE id = ?`,
      )
      .run(resumeStatus, nowIso(this.clock), task.id);
  }

  registerSessionReconciliationInTransaction({ taskId, sessionId, reason }) {
    this.db
      .prepare(
        `INSERT INTO session_reconciliations(
           id, task_id, session_id, reason, status, created_at
         ) VALUES (?, ?, ?, ?, 'pending', ?)
         ON CONFLICT(task_id, session_id) DO UPDATE SET
           reason = excluded.reason,
           status = 'pending',
           resolved_at = NULL`,
      )
      .run(randomUUID(), taskId, sessionId, reason, nowIso(this.clock));
  }

  resolveExternalReconciliation(
    taskId,
    { actor = "human", operationKey, expectedVersion },
  ) {
    const id = assertString(taskId, "taskId", { max: 160 });
    return this.withOperation(
      operationKey,
      "resolve_external_reconciliation",
      (key) => {
        const task = this.requireTask(id);
        assert(
          task.version === expectedVersion,
          "version_conflict",
          "Task changed before external-session resolution.",
          409,
          { currentVersion: task.version },
        );
        assert(
          task.status === "needs_human" &&
            task.attention_reason === "external_session_reconciliation" &&
            task.resume_status,
          "external_reconciliation_not_ready",
          "Task is not waiting for external-session reconciliation.",
          409,
        );
        const targets = this.db
          .prepare(
            `SELECT reconciliation.session_id, session.status
             FROM session_reconciliations reconciliation
             JOIN sessions session ON session.session_id = reconciliation.session_id
             WHERE reconciliation.task_id = ? AND reconciliation.status = 'pending'`,
          )
          .all(id);
        const live = targets.filter(
          ({ status }) => !TERMINAL_SESSION_STATUSES.has(status),
        );
        const undeliveredStops = this.db
          .prepare(
            `SELECT feedback.id, feedback.status
             FROM feedback_outbox feedback
             JOIN session_reconciliations reconciliation
               ON reconciliation.session_id = feedback.session_id
              AND reconciliation.task_id = feedback.task_id
             WHERE feedback.task_id = ? AND feedback.kind = 'stop_request'
               AND feedback.status <> 'delivered'
               AND reconciliation.status = 'pending'`,
          )
          .all(id);
        assert(
          live.length === 0 && undeliveredStops.length === 0,
          "external_sessions_still_live",
          "Every attached session must be terminal and every stop request delivered before resolution.",
          409,
          { live, undeliveredStops },
        );
        const targetSessionIds = new Set(
          targets.map(({ session_id: sessionId }) => sessionId),
        );
        const canonical = task.canonical_session_id
          ? this.db
              .prepare("SELECT * FROM sessions WHERE session_id = ?")
              .get(task.canonical_session_id)
          : null;
        const canonicalIsLive =
          canonical &&
          !targetSessionIds.has(canonical.session_id) &&
          !TERMINAL_SESSION_STATUSES.has(canonical.status);
        const canonicalMayRefineResume =
          !task.resume_status ||
          ["approved", "dispatching", "in_progress"].includes(
            task.resume_status,
          );
        const target =
          canonicalIsLive && canonicalMayRefineResume
            ? canonical.status === "ready_for_review"
              ? "manager_review"
              : "in_progress"
            : task.resume_status;
        assert(
          target,
          "missing_resume_state",
          "External reconciliation has no safe workflow state to restore.",
          409,
        );
        const timestamp = nowIso(this.clock);
        this.db
          .prepare(
            `UPDATE tasks SET status = ?, resume_status = NULL,
               attention_reason = NULL, version = version + 1, updated_at = ?
             WHERE id = ?`,
          )
          .run(target, timestamp, id);
        this.db
          .prepare(
            `UPDATE session_reconciliations SET status = 'resolved',
               resolved_at = ? WHERE task_id = ? AND status = 'pending'`,
          )
          .run(timestamp, id);
        const eventId = this.appendEvent({
          taskId: id,
          type: "task.external_reconciliation_resolved",
          actor,
          operationKey: key,
          payload: {
            restoredStatus: target,
            canonicalSessionId: canonical?.session_id ?? null,
            canonicalSessionStatus: canonical?.status ?? null,
            resolvedSessionIds: [...targetSessionIds],
          },
        });
        return { eventId, task: this.getTask(id) };
      },
    );
  }

  recordSessionUpdate(input, { actor = "manager", operationKey }) {
    const sessionId = assertString(input.sessionId, "sessionId", { max: 200 });
    const status = assertString(input.status, "status", { max: 80 });
    assert(
      SESSION_STATUSES.has(status),
      "invalid_session_status",
      `Unsupported session status: ${status}.`,
    );
    const handoffGeneration =
      input.handoffGeneration == null
        ? 0
        : assertInteger(
            input.handoffGeneration,
            "handoffGeneration",
            0,
            Number.MAX_SAFE_INTEGER,
          );
    const reconciliationOverrideReason =
      input.reconciliationOverrideReason == null
        ? null
        : assertString(
            input.reconciliationOverrideReason,
            "reconciliationOverrideReason",
            { max: 5_000 },
          );
    return this.withOperation(operationKey, "session_update", (key) => {
      const session = this.db
        .prepare("SELECT * FROM sessions WHERE session_id = ?")
        .get(sessionId);
      assert(session, "session_not_found", "Session not found.", 404);
      const task = this.requireTask(session.task_id);
      const timestamp = nowIso(this.clock);
      const terminalOverwrite =
        TERMINAL_SESSION_STATUSES.has(session.status) &&
        status !== session.status;
      const terminalTaskRecovery =
        TERMINAL_STATUSES.has(task.status) &&
        !TERMINAL_SESSION_STATUSES.has(status);
      if (
        terminalOverwrite &&
        !reconciliationOverrideReason &&
        !terminalTaskRecovery
      ) {
        const eventId = this.appendEvent({
          taskId: task.id,
          type: "session.update_ignored",
          actor,
          operationKey: key,
          payload: {
            sessionId,
            currentStatus: session.status,
            attemptedStatus: status,
            reason: "terminal_status",
          },
        });
        return {
          eventId,
          ignored: true,
          reason: "terminal_status",
          task,
          sessionId,
        };
      }
      assert(
        terminalOverwrite ||
          LEGAL_SESSION_TRANSITIONS[session.status]?.has(status),
        "illegal_session_transition",
        `Cannot transition session ${sessionId} from ${session.status} to ${status}.`,
        409,
      );

      if (status === "ready_for_review" && !terminalTaskRecovery) {
        let ignoredReason = null;
        if (!["in_progress", "dev_fixing"].includes(task.status)) {
          ignoredReason = "task_not_awaiting_handoff";
        } else if (handoffGeneration !== task.remediation_generation) {
          ignoredReason = "stale_handoff_generation";
        } else if (
          task.status === "dev_fixing" &&
          task.remediation_delivered_generation <
            task.remediation_generation
        ) {
          ignoredReason = "feedback_not_delivered";
        } else if (session.last_ready_generation >= handoffGeneration) {
          ignoredReason = "handoff_already_processed";
        }
        if (ignoredReason) {
          const eventId = this.appendEvent({
            taskId: task.id,
            type: "session.handoff_ignored",
            actor,
            operationKey: key,
            payload: {
              sessionId,
              handoffGeneration,
              requiredGeneration: task.remediation_generation,
              deliveredGeneration: task.remediation_delivered_generation,
              reason: ignoredReason,
            },
          });
          return {
            eventId,
            ignored: true,
            reason: ignoredReason,
            task,
            sessionId,
          };
        }
      }
      const prUrl =
        input.prUrl == null
          ? session.pr_url
          : assertHttpsUrl(input.prUrl, "prUrl");
      const branch =
        input.branch == null
          ? session.branch
          : assertString(input.branch, "branch", { max: 300 });
      const prNumber =
        input.prNumber == null
          ? session.pr_number
          : assertInteger(input.prNumber, "prNumber", 1, Number.MAX_SAFE_INTEGER);
      const lastMessage =
        input.lastMessage == null
          ? session.last_message
          : assertString(input.lastMessage, "lastMessage", { max: 20_000 });
      this.db
        .prepare(
          `UPDATE sessions SET status = ?, branch = ?, pr_url = ?, pr_number = ?,
             last_message = ?, last_seen_at = ?,
             last_ready_generation = CASE WHEN ? = 'ready_for_review' THEN ? ELSE last_ready_generation END,
             completed_at = CASE WHEN ? IN ('completed', 'stopped', 'terminated', 'cancelled', 'merged') THEN ? ELSE completed_at END
           WHERE session_id = ?`,
        )
        .run(
          status,
          branch,
          prUrl,
          prNumber,
          lastMessage,
          timestamp,
          status,
          handoffGeneration,
          status,
          timestamp,
          sessionId,
        );

      if (terminalTaskRecovery) {
        const recoveryReason =
          reconciliationOverrideReason ??
          `Observed nonterminal session status ${status} on terminal task ${task.status}.`;
        const feedbackId = this.enqueueFeedbackInTransaction({
          taskId: task.id,
          sessionId,
          kind: "stop_request",
          sourceId: `terminal-session-reconciliation:${key}`,
          content: {
            reason: recoveryReason,
            previousTaskStatus: task.status,
            previousSessionStatus: session.status,
            observedSessionStatus: status,
            instruction:
              "Reconcile and stop this externally live session before restoring terminal task state.",
          },
        });
        this.registerSessionReconciliationInTransaction({
          taskId: task.id,
          sessionId,
          reason: "terminal_task_live_session",
        });
        this.forceExternalReconciliationInTransaction(task, {
          sessionId,
          reason: "terminal_session_reconciliation",
        });
        const eventId = this.appendEvent({
          taskId: task.id,
          type: "session.terminal_task_reconciliation",
          actor,
          operationKey: key,
          payload: {
            sessionId,
            previousTaskStatus: task.status,
            previousSessionStatus: session.status,
            observedSessionStatus: status,
            reconciliationOverrideReason,
            recoveryReason,
            feedbackId,
          },
        });
        return {
          eventId,
          ignored: false,
          reconciliationRequired: true,
          task: this.getTask(task.id),
          sessionId,
        };
      }

      let eventId;
      if (status === "ready_for_review") {
        eventId = this.transitionInTransaction(task, "manager_review", {
          actor,
          operationKey: key,
          reason: "developer_handoff",
          payload: {
            sessionId,
            prUrl,
            prNumber,
            handoffGeneration,
            reconciliationOverrideReason,
          },
        });
      } else {
        eventId = this.appendEvent({
          taskId: task.id,
          type: terminalOverwrite
            ? "session.terminal_reconciled"
            : "session.updated",
          actor,
          operationKey: key,
          payload: {
            sessionId,
            status,
            prUrl,
            prNumber,
            reconciliationOverrideReason,
          },
        });
      }
      return {
        eventId,
        ignored: false,
        task: this.getTask(task.id),
        sessionId,
      };
    });
  }

  submitReview(input, { actor = "manager", operationKey }) {
    const taskId = assertString(input.taskId, "taskId", { max: 160 });
    const reviewerModel = assertString(input.reviewerModel, "reviewerModel", {
      max: 100,
    });
    assert(
      ["pass", "warn", "fail"].includes(input.verdict),
      "invalid_input",
      "verdict must be pass, warn, or fail.",
    );
    const uncertainties = assertStringArray(
      input.uncertainties ?? [],
      "uncertainties",
      { max: 50, itemMax: 2_000 },
    );
    assert(Array.isArray(input.results), "invalid_input", "results must be an array.");
    return this.withOperation(operationKey, "submit_review", (key) => {
      const task = this.requireTask(taskId);
      assert(
        task.status === "manager_review",
        "review_not_allowed",
        "Task is not ready for manager review.",
        409,
      );
      const criteria = this.db
        .prepare("SELECT id, text FROM criteria WHERE task_id = ? ORDER BY position")
        .all(taskId);
      assert(
        input.results.length === criteria.length,
        "incomplete_review",
        "Every success criterion must have one review result.",
      );
      const criterionIds = new Set(criteria.map(({ id }) => id));
      const seen = new Set();
      const results = input.results.map((result, index) => {
        const criterionId = assertString(
          result.criterionId,
          `results[${index}].criterionId`,
          { max: 160 },
        );
        assert(
          criterionIds.has(criterionId) && !seen.has(criterionId),
          "invalid_review_result",
          `Criterion ${criterionId} is missing, unknown, or duplicated.`,
        );
        seen.add(criterionId);
        assert(
          ["pass", "warn", "fail"].includes(result.status),
          "invalid_review_result",
          "Criterion status must be pass, warn, or fail.",
        );
        return {
          criterionId,
          status: result.status,
          evidence: assertString(result.evidence, `results[${index}].evidence`, {
            max: 10_000,
          }),
        };
      });
      const derivedVerdict = deriveReviewVerdict(results, uncertainties);
      assert(
        input.verdict === derivedVerdict,
        "inconsistent_review_verdict",
        `Overall verdict must be ${derivedVerdict} for the supplied criterion results and uncertainties.`,
        409,
        { supplied: input.verdict, derived: derivedVerdict },
      );
      const devModels = this.db
        .prepare(
          "SELECT DISTINCT dev_model FROM sessions WHERE task_id = ? AND dev_model IS NOT NULL",
        )
        .all(taskId)
        .map(({ dev_model }) => dev_model);
      assert(
        !devModels.includes(reviewerModel),
        "review_model_not_independent",
        "Manager pre-review must use a model different from the developer model.",
        409,
      );
      const prior = this.db
        .prepare(
          "SELECT COALESCE(MAX(round_number), 0) AS round FROM review_rounds WHERE task_id = ?",
        )
        .get(taskId);
      const roundNumber = prior.round + 1;
      const priorFailures = this.db
        .prepare(
          "SELECT COUNT(*) AS count FROM review_rounds WHERE task_id = ? AND verdict = 'fail'",
        )
        .get(taskId).count;
      const failedRoundCount =
        priorFailures + (derivedVerdict === "fail" ? 1 : 0);
      const confidence = deriveConfidence(results, uncertainties);
      const reviewId = randomUUID();
      this.db
        .prepare(
          `INSERT INTO review_rounds(
             id, task_id, round_number, reviewer_model, verdict, confidence,
             evidence_json, uncertainties_json, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          reviewId,
          taskId,
          roundNumber,
          reviewerModel,
          derivedVerdict,
          confidence,
          JSON.stringify(results),
          JSON.stringify(uncertainties),
          nowIso(this.clock),
        );

      let feedbackId = null;
      let target;
      if (derivedVerdict === "fail") {
        target = failedRoundCount >= 2 ? "needs_human" : "dev_fixing";
        const remediationGeneration = task.remediation_generation + 1;
        this.db
          .prepare(
            "UPDATE tasks SET remediation_generation = ? WHERE id = ?",
          )
          .run(remediationGeneration, taskId);
        const session = this.canonicalSessionForTask(task);
        assert(
          session,
          "session_not_found",
          "No development session is available for review feedback.",
          409,
        );
        feedbackId = this.enqueueFeedbackInTransaction({
          taskId,
          sessionId: session.session_id,
          kind: "manager_review",
          sourceId: `manager-review:${reviewId}`,
          content: {
            reviewId,
            roundNumber,
            failedRoundCount,
            remediationGeneration,
            results,
            uncertainties,
          },
          status: failedRoundCount >= 2 ? "held" : "pending",
          remediationGeneration,
        });
      } else target = "human_review";
      const eventId = this.transitionInTransaction(task, target, {
        actor,
        operationKey: key,
        reason:
          derivedVerdict === "fail" && failedRoundCount >= 2
            ? "review_remediation_cap_reached"
            : `manager_review_${derivedVerdict}`,
        payload: {
          reviewId,
          roundNumber,
          failedRoundCount,
          confidence,
          feedbackId,
          remediationGeneration:
            derivedVerdict === "fail"
              ? task.remediation_generation + 1
              : task.remediation_generation,
        },
      });
      return {
        eventId,
        feedbackId,
        review: {
          id: reviewId,
          roundNumber,
          failedRoundCount,
          confidence,
          verdict: derivedVerdict,
        },
        task: this.getTask(taskId),
      };
    });
  }

  overrideReviewCap(
    taskId,
    justification,
    { actor = "human", operationKey, expectedVersion },
  ) {
    const id = assertString(taskId, "taskId", { max: 160 });
    const reason = assertString(justification, "justification", { max: 5_000 });
    return this.withOperation(operationKey, "override_review_cap", (key) => {
      const task = this.requireTask(id);
      assert(
        task.version === expectedVersion,
        "version_conflict",
        "Task changed before review override.",
        409,
        { currentVersion: task.version },
      );
      assert(
        task.status === "needs_human" &&
          task.attention_reason === "review_remediation_cap_reached",
        "review_override_not_allowed",
        "Task is not waiting at the Manager review cap.",
        409,
      );
      const feedback = this.db
        .prepare(
          `SELECT * FROM feedback_outbox
           WHERE task_id = ? AND kind = 'manager_review' AND status = 'held'
           ORDER BY created_at DESC, rowid DESC LIMIT 1`,
        )
        .get(id);
      assert(
        feedback,
        "review_feedback_not_found",
        "Held Manager review feedback was not found.",
        409,
      );
      const content = parseJson(
        feedback.content_json,
        `feedback ${feedback.id}`,
      );
      content.humanOverride = { justification: reason, actor };
      this.db
        .prepare(
          `UPDATE feedback_outbox SET status = 'pending', content_json = ?,
             updated_at = ? WHERE id = ?`,
        )
        .run(JSON.stringify(content), nowIso(this.clock), feedback.id);
      const eventId = this.transitionInTransaction(task, "dev_fixing", {
        actor,
        operationKey: key,
        reason: "human_review_cap_override",
        payload: { feedbackId: feedback.id, justification: reason },
      });
      return {
        eventId,
        feedbackId: feedback.id,
        task: this.getTask(id),
      };
    });
  }

  completeMerge(input, { actor = "manager", operationKey }) {
    const taskId = assertString(input.taskId, "taskId", { max: 160 });
    const mergeRef = assertString(input.mergeRef, "mergeRef", { max: 500 });
    return this.withOperation(operationKey, "complete_merge", (key) => {
      const task = this.requireTask(taskId);
      assert(task.status === "merging", "merge_not_allowed", "Task is not merging.", 409);
      const timestamp = nowIso(this.clock);
      let canonicalSessionId = task.canonical_session_id;
      if (!canonicalSessionId) {
        canonicalSessionId = this.latestSessionForTask(taskId)?.session_id ?? null;
        if (canonicalSessionId) {
          this.db
            .prepare("UPDATE tasks SET canonical_session_id = ? WHERE id = ?")
            .run(canonicalSessionId, taskId);
        }
      }
      if (canonicalSessionId) {
        this.db
          .prepare(
            `UPDATE sessions SET status = 'merged', completed_at = ?,
               last_seen_at = ? WHERE session_id = ?`,
          )
          .run(timestamp, timestamp, canonicalSessionId);
      }
      const unexpected = this.db
        .prepare(
          `SELECT * FROM sessions
           WHERE task_id = ? AND (? IS NULL OR session_id <> ?)
             AND status NOT IN ('completed', 'stopped', 'terminated', 'cancelled', 'merged')`,
        )
        .all(taskId, canonicalSessionId, canonicalSessionId);
      if (unexpected.length > 0) {
        const feedbackIds = [];
        for (const session of unexpected) {
          const sourceId = `merge-unexpected:${session.session_id}:${key}`;
          const feedbackId = this.enqueueFeedbackInTransaction({
            taskId,
            sessionId: session.session_id,
            kind: "stop_request",
            sourceId,
            content: {
              reason:
                "Unexpected noncanonical session remained live after canonical merge.",
              mergeRef,
              canonicalSessionId,
              instruction:
                "Stop this noncanonical session and do not publish or merge its work.",
            },
          });
          feedbackIds.push(feedbackId);
          this.registerSessionReconciliationInTransaction({
            taskId,
            sessionId: session.session_id,
            reason: "unexpected_session_after_merge",
          });
        }
        this.forceExternalReconciliationInTransaction(task, {
          sessionId: unexpected[0].session_id,
          reason: "unexpected_session_after_merge",
        });
        const eventId = this.appendEvent({
          taskId,
          type: "merge.external_reconciliation_required",
          actor,
          operationKey: key,
          payload: {
            mergeRef,
            canonicalSessionId,
            unexpectedSessionIds: unexpected.map(({ session_id: id }) => id),
            feedbackIds,
          },
        });
        return {
          eventId,
          requiresReconciliation: true,
          task: this.getTask(taskId),
          mergeRef,
        };
      }
      const eventId = this.transitionInTransaction(task, "done", {
        actor,
        operationKey: key,
        reason: "merge_completed",
        payload: { mergeRef, canonicalSessionId },
      });
      return { eventId, task: this.getTask(taskId), mergeRef };
    });
  }

  escalateTask(taskId, reason, { actor = "manager", operationKey }) {
    const id = assertString(taskId, "taskId", { max: 160 });
    const escalationReason = assertString(reason, "reason", { max: 5_000 });
    return this.withOperation(operationKey, "escalate_task", (key) => {
      const task = this.requireTask(id);
      assert(
        LEGAL_TRANSITIONS[task.status]?.has("needs_human"),
        "escalation_not_allowed",
        `Task ${id} cannot escalate from ${task.status}.`,
        409,
      );
      const eventId = this.transitionInTransaction(task, "needs_human", {
        actor,
        operationKey: key,
        reason: escalationReason,
      });
      return { eventId, task: this.getTask(id) };
    });
  }

  markStale({ thresholdMs = 900_000, actor = "manager", operationKey }) {
    assertInteger(thresholdMs, "thresholdMs", 60_000, 604_800_000);
    return this.withOperation(operationKey, "mark_stale", (key) => {
      const cutoff = new Date(Number(this.clock()) - thresholdMs).toISOString();
      const rows = this.db
        .prepare(
          `SELECT DISTINCT task_id FROM sessions
           WHERE status = 'running' AND last_seen_at < ?`,
        )
        .all(cutoff);
      const staleTaskIds = [];
      for (const { task_id: taskId } of rows) {
        const task = this.requireTask(taskId);
        if (["in_progress", "dev_fixing"].includes(task.status)) {
          this.transitionInTransaction(task, "stale", {
            actor,
            reason: "session_heartbeat_expired",
            payload: { cutoff },
          });
          staleTaskIds.push(taskId);
        }
      }
      const reconciliationRequired = this.db
        .prepare(
          `SELECT intent.id AS intentId, intent.task_id AS taskId,
                  intent.correlation_key AS correlationKey,
                  intent.session_name AS sessionName
           FROM dispatch_intents intent
           JOIN tasks task ON task.id = intent.task_id
           WHERE task.status = 'dispatching'
             AND intent.status = 'prepared'
             AND intent.expires_at <= ?`,
        )
        .all(Number(this.clock()));
      const eventId = this.appendEvent({
        type: "stale_scan.completed",
        actor,
        operationKey: key,
        payload: { thresholdMs, staleTaskIds, reconciliationRequired },
      });
      return { eventId, staleTaskIds, reconciliationRequired };
    });
  }

  extractImprovementSignals({
    startEventId = 1,
    endEventId = null,
  } = {}) {
    assertInteger(startEventId, "startEventId", 1, Number.MAX_SAFE_INTEGER);
    if (endEventId != null) {
      assertInteger(endEventId, "endEventId", startEventId, Number.MAX_SAFE_INTEGER);
    }
    const latest = this.db.prepare("SELECT COALESCE(MAX(id), 0) AS id FROM events").get().id;
    const resolvedEnd = endEventId ?? latest;
    const eventRows =
      resolvedEnd < startEventId
        ? []
        : this.db
            .prepare(
              `SELECT id, task_id, type, actor, payload_json, created_at
               FROM events WHERE id BETWEEN ? AND ? ORDER BY id`,
            )
            .all(startEventId, resolvedEnd);
    const events = eventRows.map((event) => ({
      ...event,
      payload: parseJson(event.payload_json, `event ${event.id}`),
    }));
    const eventsByReview = new Map();
    for (const event of events) {
      if (typeof event.payload.reviewId === "string") {
        eventsByReview.set(event.payload.reviewId, event);
      }
    }

    const criterionGroups = new Map();
    const remediationGroups = new Map();
    const scopeGroups = new Map();
    const estimateGroups = new Map();
    const hotspotGroups = new Map();
    const addTextSignal = (groups, text, eventId, prefix) => {
      const normalized = normalizeSignalText(text);
      if (!normalized) return;
      const key = `${prefix}:${normalized}`;
      const current = groups.get(key) ?? {
        key,
        label: String(text).trim(),
        count: 0,
        eventIds: new Set(),
      };
      current.count += 1;
      current.eventIds.add(eventId);
      groups.set(key, current);
    };

    const firstReviews = this.db
      .prepare(
        `SELECT review.id, review.task_id, review.evidence_json,
                review.uncertainties_json
         FROM review_rounds review
         WHERE review.round_number = 1
         ORDER BY review.created_at, review.id`,
      )
      .all();
    for (const review of firstReviews) {
      const event = eventsByReview.get(review.id);
      if (!event) continue;
      const evidence = parseJson(review.evidence_json, `review evidence ${review.id}`);
      for (const result of evidence) {
        const criterion = this.db
          .prepare("SELECT text FROM criteria WHERE id = ?")
          .get(result.criterionId);
        if (!criterion) continue;
        const normalized = normalizeSignalText(criterion.text);
        const key = `criterion:${normalized}`;
        const current = criterionGroups.get(key) ?? {
          key,
          criterion: criterion.text,
          total: 0,
          failures: 0,
          eventIds: new Set(),
        };
        current.total += 1;
        if (result.status === "fail") {
          current.failures += 1;
          addTextSignal(
            remediationGroups,
            result.evidence,
            event.id,
            "review-failure",
          );
        }
        current.eventIds.add(event.id);
        criterionGroups.set(key, current);
      }
      for (const uncertainty of parseJson(
        review.uncertainties_json,
        `review uncertainties ${review.id}`,
      )) {
        addTextSignal(
          remediationGroups,
          uncertainty,
          event.id,
          "review-uncertainty",
        );
      }
    }

    for (const event of events) {
      const reason = event.payload.reason;
      if (
        typeof reason === "string" &&
        (event.type === "feedback.released" ||
          (event.type === "task.transitioned" &&
            ["dev_fixing", "needs_human"].includes(event.payload.to)))
      ) {
        addTextSignal(remediationGroups, reason, event.id, "remediation");
      }
      const scopeMiss =
        event.type === "scope.collision_detected" ||
        ["pr_scope_collision", "predicted_scope_miss", "scope_collision"].includes(
          reason,
        ) ||
        event.payload.scopeCollision === true;
      if (scopeMiss) {
        const files = Array.isArray(event.payload.files)
          ? [...new Set(event.payload.files.map(String))].sort()
          : [];
        const label = files.length > 0 ? files.join(", ") : "PR-time scope collision";
        const key = `scope:${normalizeSignalText(label)}`;
        const current = scopeGroups.get(key) ?? {
          key,
          label,
          count: 0,
          eventIds: new Set(),
        };
        current.count += 1;
        current.eventIds.add(event.id);
        scopeGroups.set(key, current);
      }
      if (
        event.task_id &&
        event.type === "task.transitioned" &&
        event.payload.to === "done"
      ) {
        const task = this.db
          .prepare(
            `SELECT estimate_minutes, target_project_id, target_project_name,
                    approved_at, created_at, completed_at, canonical_session_id
             FROM tasks WHERE id = ?`,
          )
          .get(event.task_id);
        if (task?.completed_at) {
          const canonicalSession = task.canonical_session_id
            ? this.db
                .prepare(
                  "SELECT started_at, completed_at FROM sessions WHERE session_id = ?",
                )
                .get(task.canonical_session_id)
            : null;
          const startedAt = Date.parse(
            canonicalSession?.started_at ?? task.approved_at ?? task.created_at,
          );
          const completedAt = Date.parse(task.completed_at);
          const actualMinutes = Math.max(0, (completedAt - startedAt) / 60_000);
          const driftRatio =
            (actualMinutes - task.estimate_minutes) / task.estimate_minutes;
          const key = `estimate:${task.target_project_id}`;
          const current = estimateGroups.get(key) ?? {
            key,
            projectId: task.target_project_id,
            projectName: task.target_project_name,
            count: 0,
            absoluteDriftTotal: 0,
            signedDriftTotal: 0,
            eventIds: new Set(),
          };
          current.count += 1;
          current.absoluteDriftTotal += Math.abs(driftRatio);
          current.signedDriftTotal += driftRatio;
          current.eventIds.add(event.id);
          estimateGroups.set(key, current);
        }
      }
      const hotspot =
        event.type === "task.dependency_failed" ||
        (event.type === "task.transitioned" &&
          ["blocked", "stale"].includes(event.payload.to));
      if (hotspot && event.task_id) {
        const task = this.db
          .prepare("SELECT target_project_id, target_project_name FROM tasks WHERE id = ?")
          .get(event.task_id);
        if (task) {
          const hotspotReason =
            reason ??
            (event.type === "task.dependency_failed"
              ? "dependency_failed"
              : event.payload.to);
          const key = `hotspot:${task.target_project_id}:${normalizeSignalText(hotspotReason)}`;
          const current = hotspotGroups.get(key) ?? {
            key,
            projectId: task.target_project_id,
            projectName: task.target_project_name,
            reason: hotspotReason,
            count: 0,
            eventIds: new Set(),
          };
          current.count += 1;
          current.eventIds.add(event.id);
          hotspotGroups.set(key, current);
        }
      }
    }

    const mapEvents = (entry) => ({
      ...entry,
      eventIds: [...entry.eventIds].sort((left, right) => left - right),
    });
    const criterionFailures = [...criterionGroups.values()]
      .map((entry) => ({
        ...mapEvents(entry),
        failureRate: roundMetric(entry.failures / entry.total),
      }))
      .sort((left, right) => left.key.localeCompare(right.key));
    const remediationClusters = [...remediationGroups.values()]
      .map(mapEvents)
      .sort((left, right) => left.key.localeCompare(right.key));
    const scopeCollisions = [...scopeGroups.values()]
      .map(mapEvents)
      .sort((left, right) => left.key.localeCompare(right.key));
    const estimateDrift = [...estimateGroups.values()]
      .map((entry) => ({
        ...mapEvents(entry),
        meanAbsoluteDrift: roundMetric(entry.absoluteDriftTotal / entry.count),
        meanSignedDrift: roundMetric(entry.signedDriftTotal / entry.count),
        absoluteDriftTotal: undefined,
        signedDriftTotal: undefined,
      }))
      .sort((left, right) => left.key.localeCompare(right.key));
    const staleBlockedHotspots = [...hotspotGroups.values()]
      .map(mapEvents)
      .sort((left, right) => left.key.localeCompare(right.key));
    const evidenceEventIds = [
      ...new Set(
        [
          ...criterionFailures,
          ...remediationClusters,
          ...scopeCollisions,
          ...estimateDrift,
          ...staleBlockedHotspots,
        ].flatMap(({ eventIds }) => eventIds),
      ),
    ].sort((left, right) => left - right);
    const taskCount = new Set(
      events.map(({ task_id: taskId }) => taskId).filter(Boolean),
    ).size;
    const completedTaskCount = new Set(
      events
        .filter(
          (event) =>
            event.task_id &&
            event.type === "task.transitioned" &&
            event.payload.to === "done",
        )
        .map(({ task_id: taskId }) => taskId),
    ).size;
    return {
      window: {
        startEventId,
        endEventId: resolvedEnd,
        digest: windowDigest({ startEventId, evidenceEventIds }),
        evidenceEventIds,
        taskCount,
        completedTaskCount,
        firstReviewCount: eventsByReview.size,
      },
      criterionFailures,
      remediationClusters,
      scopeCollisions,
      estimateDrift,
      staleBlockedHotspots,
    };
  }

  buildImprovementCandidates(signals, minimumOccurrences) {
    const candidates = [];
    const baseline = (kind, signalKey, value, sampleSize, eventIds) => ({
      kind,
      signalKey,
      value: roundMetric(value),
      sampleSize,
      direction: "decrease",
      windowStartEventId: signals.window.startEventId,
      windowEndEventId: signals.window.endEventId,
      evidenceEventIds: eventIds,
    });
    for (const signal of signals.criterionFailures) {
      if (signal.failures < minimumOccurrences) continue;
      candidates.push({
        signalKey: signal.key,
        target: ".github/agents/agent-os-manager.agent.md",
        rationale: `The criterion "${signal.criterion}" failed ${signal.failures} of ${signal.total} first Manager reviews (${Math.round(signal.failureRate * 100)}%).`,
        proposedChange:
          "Tighten the Manager criteria-drafting and pre-review checklist for this recurring criterion pattern, with explicit evidence requirements before dispatch and handoff.",
        evidenceEventIds: signal.eventIds,
        baselineMetric: baseline(
          "first_review_failure_rate",
          signal.key,
          signal.failureRate,
          signal.total,
          signal.eventIds,
        ),
        score: signal.failureRate * signal.total + 5,
      });
    }
    for (const signal of signals.remediationClusters) {
      if (signal.count < minimumOccurrences) continue;
      const reviewCount = Math.max(signals.window.firstReviewCount, 1);
      candidates.push({
        signalKey: signal.key,
        target: ".github/agents/agent-os-manager.agent.md",
        rationale: `Durable review/remediation history repeated "${signal.label}" ${signal.count} times.`,
        proposedChange:
          "Add a narrow prevention check to the relevant Manager/developer/review prompt so this failure is caught before the first review round.",
        evidenceEventIds: signal.eventIds,
        baselineMetric: baseline(
          "remediation_per_review",
          signal.key,
          signal.count / reviewCount,
          reviewCount,
          signal.eventIds,
        ),
        score: signal.count + 4,
      });
    }
    for (const signal of signals.scopeCollisions) {
      if (signal.count < minimumOccurrences) continue;
      const taskCount = Math.max(
        signals.window.completedTaskCount,
        signals.window.taskCount,
        1,
      );
      candidates.push({
        signalKey: signal.key,
        target: "src/store.mjs",
        rationale: `${signal.count} PR-time scope collision${signal.count === 1 ? "" : "s"} escaped the predicted-scope scheduler for ${signal.label}.`,
        proposedChange:
          "Refine the deterministic scope-overlap heuristic using this collision evidence while preserving conservative serialization and path-boundary matching.",
        evidenceEventIds: signal.eventIds,
        baselineMetric: baseline(
          "scope_collisions_per_task",
          signal.key,
          signal.count / taskCount,
          taskCount,
          signal.eventIds,
        ),
        score: signal.count + 6,
      });
    }
    for (const signal of signals.estimateDrift) {
      if (signal.count < minimumOccurrences) continue;
      candidates.push({
        signalKey: signal.key,
        target: ".github/agents/agent-os-manager.agent.md",
        rationale: `${signal.projectName} estimates drifted by a mean absolute ${Math.round(signal.meanAbsoluteDrift * 100)}% across ${signal.count} completed tasks.`,
        proposedChange:
          "Calibrate the Manager estimate rubric for this project using durable completed-task duration bands; do not rewrite historical estimates.",
        evidenceEventIds: signal.eventIds,
        baselineMetric: baseline(
          "estimate_mean_absolute_drift",
          signal.key,
          signal.meanAbsoluteDrift,
          signal.count,
          signal.eventIds,
        ),
        score: signal.meanAbsoluteDrift * signal.count + 3,
      });
    }
    for (const signal of signals.staleBlockedHotspots) {
      if (signal.count < minimumOccurrences) continue;
      const taskCount = Math.max(signals.window.taskCount, 1);
      candidates.push({
        signalKey: signal.key,
        target: ".github/agents/agent-os-manager.agent.md",
        rationale: `${signal.projectName} recorded ${signal.count} ${signal.reason} blocked/stale events.`,
        proposedChange:
          "Add a targeted dispatch or heartbeat guard for this hotspot and require durable recovery evidence before retry.",
        evidenceEventIds: signal.eventIds,
        baselineMetric: baseline(
          "stale_blocked_per_task",
          signal.key,
          signal.count / taskCount,
          taskCount,
          signal.eventIds,
        ),
        score: signal.count + 2,
      });
    }
    return candidates
      .filter(({ evidenceEventIds }) => evidenceEventIds.length > 0)
      .map((candidate) => {
        const evidenceEventIds = candidate.evidenceEventIds.slice(-100);
        return {
          ...candidate,
          evidenceEventIds,
          baselineMetric: {
            ...candidate.baselineMetric,
            evidenceEventIds,
          },
        };
      })
      .sort(
        (left, right) =>
          right.score - left.score || left.signalKey.localeCompare(right.signalKey),
      );
  }

  runImprovementRetrospective(input = {}) {
    const targetProjectId = assertString(
      input.targetProjectId,
      "targetProjectId",
      { max: 160 },
    );
    const maxProposals = assertInteger(
      input.maxProposals ?? 3,
      "maxProposals",
      1,
      MAX_IMPROVEMENT_PROPOSALS,
    );
    const minimumOccurrences = assertInteger(
      input.minimumOccurrences ?? 2,
      "minimumOccurrences",
      1,
      100,
    );
    const measureAfterTasks = assertInteger(
      input.measureAfterTasks ?? 5,
      "measureAfterTasks",
      1,
      100,
    );
    const project = this.db
      .prepare("SELECT id, active FROM projects WHERE id = ?")
      .get(targetProjectId);
    assert(
      project,
      "project_not_found",
      `Project ${targetProjectId} was not found.`,
      404,
    );
    assert(
      project.active === 1,
      "project_inactive",
      `Project ${targetProjectId} is inactive.`,
    );
    const signals = this.extractImprovementSignals({
      startEventId: input.startEventId ?? 1,
      endEventId: input.endEventId ?? null,
    });
    const operationDigest = windowDigest({
      evidenceDigest: signals.window.digest,
      targetProjectId,
    });
    signals.window = {
      ...signals.window,
      evidenceDigest: signals.window.digest,
      digest: operationDigest,
    };
    const operationKey = `manager:global:improvement:${operationDigest}`;
    const proposed = this.withOperation(
      operationKey,
      "propose_improvements",
      (key) => {
        const candidates = this.buildImprovementCandidates(
          signals,
          minimumOccurrences,
        ).slice(0, maxProposals);
        const timestamp = nowIso(this.clock);
        const proposalIds = [];
        for (const candidate of candidates) {
          const id = randomUUID();
          const target = assertImprovementTarget(candidate.target);
          this.db
            .prepare(
              `INSERT INTO improvement_proposals(
                 id, target_project_id, target, rationale, evidence_event_ids,
                 proposed_change, baseline_metric, status, window_digest,
                 signal_key, measure_after_tasks, created_at, updated_at
               ) VALUES (?, ?, ?, ?, ?, ?, ?, 'suggested', ?, ?, ?, ?, ?)`,
            )
            .run(
              id,
              targetProjectId,
              target,
              candidate.rationale,
              JSON.stringify(candidate.evidenceEventIds),
              candidate.proposedChange,
              JSON.stringify(candidate.baselineMetric),
              signals.window.digest,
              candidate.signalKey,
              measureAfterTasks,
              timestamp,
              timestamp,
            );
          const evidenceStatement = this.db.prepare(
            `INSERT INTO improvement_proposal_evidence(proposal_id, event_id)
             VALUES (?, ?)`,
          );
          for (const eventId of candidate.evidenceEventIds) {
            evidenceStatement.run(id, eventId);
          }
          proposalIds.push(id);
        }
        const eventId = this.appendEvent({
          type: "improvement.proposals_suggested",
          actor: "manager",
          operationKey: key,
          payload: {
            proposalIds,
            window: signals.window,
            maxProposals,
            minimumOccurrences,
          },
        });
        return {
          eventId,
          operationKey: key,
          window: signals.window,
          proposals: proposalIds.map((id) => this.getImprovementProposal(id)),
          signals,
        };
      },
    );
    const reconciliation = this.reconcileImprovementOutcomes();
    return { ...proposed, reconciliation };
  }

  getImprovementProposal(proposalId) {
    const id = assertString(proposalId, "proposalId", { max: 160 });
    return mapImprovement(
      this.db.prepare("SELECT * FROM improvement_proposals WHERE id = ?").get(id),
    );
  }

  acceptImprovement(
    proposalId,
    { actor = "human", operationKey, expectedVersion },
  ) {
    const id = assertString(proposalId, "proposalId", { max: 160 });
    assertInteger(expectedVersion, "expectedVersion", 1, Number.MAX_SAFE_INTEGER);
    return this.withOperation(operationKey, "accept_improvement", (key) => {
      const proposal = this.getImprovementProposal(id);
      assert(
        proposal,
        "improvement_not_found",
        `Improvement proposal ${id} was not found.`,
        404,
      );
      assert(
        proposal.status === "suggested",
        "improvement_transition_not_allowed",
        "Only suggested improvements can be accepted.",
        409,
      );
      assert(
        proposal.version === expectedVersion,
        "version_conflict",
        `Improvement ${id} changed from version ${expectedVersion} to ${proposal.version}.`,
        409,
        { currentVersion: proposal.version },
      );
      const project = this.db
        .prepare("SELECT * FROM projects WHERE id = ? AND active = 1")
        .get(proposal.target_project_id);
      assert(
        project,
        "project_not_found",
        "The improvement target project is unavailable.",
        409,
      );
      const target = assertImprovementTarget(proposal.target);
      const timestamp = nowIso(this.clock);
      const taskId = randomUUID();
      const title = `Apply Agent OS improvement: ${proposal.signal_key}`
        .slice(0, 240);
      const description = [
        `Implement accepted Level 4 improvement proposal ${proposal.id}.`,
        "",
        `Rationale: ${proposal.rationale}`,
        "",
        `Proposed change: ${proposal.proposed_change}`,
        "",
        "This task is governed like every other Agent OS task. Do not mutate governance outside this task's reviewed pull request.",
      ].join("\n");
      const criteria = [
        `Update ${target} to implement the accepted proposal without weakening existing human boundaries.`,
        "Add or update automated evidence for the changed governance behavior and keep all existing verification green.",
      ];
      this.db
        .prepare(
          `INSERT INTO tasks(
             id, title, description, estimate_minutes, priority, target_project_id,
             target_project_name, target_repo, status, scope_json, metadata_json,
             created_at, updated_at
           ) VALUES (?, ?, ?, 90, 3, ?, ?, ?, 'suggested', ?, ?, ?, ?)`,
        )
        .run(
          taskId,
          title,
          description,
          project.id,
          project.name,
          project.repo,
          JSON.stringify([target]),
          JSON.stringify({ improvementProposalId: proposal.id }),
          timestamp,
          timestamp,
        );
      const criterionStatement = this.db.prepare(
        `INSERT INTO criteria(id, task_id, position, text, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      );
      criteria.forEach((text, position) =>
        criterionStatement.run(randomUUID(), taskId, position, text, timestamp, timestamp),
      );
      const completedCount = this.db
        .prepare("SELECT COUNT(*) AS count FROM tasks WHERE status = 'done'")
        .get().count;
      const acceptanceSignals = this.extractImprovementSignals({
        startEventId: proposal.baseline_metric.windowStartEventId ?? 1,
      });
      const currentCandidate = this.buildImprovementCandidates(
        acceptanceSignals,
        1,
      ).find(({ signalKey }) => signalKey === proposal.signal_key);
      const baselineMetric = {
        ...(currentCandidate?.baselineMetric ?? proposal.baseline_metric),
        acceptedAt: timestamp,
      };
      this.db
        .prepare(
          `UPDATE improvement_proposals
           SET status = 'accepted', accepted_task_id = ?,
               accepted_completed_count = ?, baseline_metric = ?,
               accepted_at = ?, version = version + 1, updated_at = ?
           WHERE id = ?`,
        )
        .run(
          taskId,
          completedCount,
          JSON.stringify(baselineMetric),
          timestamp,
          timestamp,
          id,
        );
      const taskEventId = this.appendEvent({
        taskId,
        type: "task.created",
        actor,
        payload: {
          projectId: project.id,
          priority: 3,
          scopes: [target],
          dependencyIds: [],
          improvementProposalId: id,
        },
      });
      const eventId = this.appendEvent({
        type: "improvement.accepted",
        actor,
        operationKey: key,
        payload: {
          proposalId: id,
          taskId,
          baselineMetric,
          taskEventId,
        },
      });
      this.db
        .prepare(
          "UPDATE improvement_proposals SET accepted_event_id = ? WHERE id = ?",
        )
        .run(eventId, id);
      return {
        eventId,
        proposal: this.getImprovementProposal(id),
        task: this.getTask(taskId),
      };
    });
  }

  rejectImprovement(
    proposalId,
    reason,
    { actor = "human", operationKey, expectedVersion },
  ) {
    const id = assertString(proposalId, "proposalId", { max: 160 });
    const rejectionReason = assertString(reason, "reason", { max: 5_000 });
    assertInteger(expectedVersion, "expectedVersion", 1, Number.MAX_SAFE_INTEGER);
    return this.withOperation(operationKey, "reject_improvement", (key) => {
      const proposal = this.getImprovementProposal(id);
      assert(
        proposal,
        "improvement_not_found",
        `Improvement proposal ${id} was not found.`,
        404,
      );
      assert(
        proposal.status === "suggested",
        "improvement_transition_not_allowed",
        "Only suggested improvements can be rejected directly.",
        409,
      );
      assert(
        proposal.version === expectedVersion,
        "version_conflict",
        "Improvement proposal changed before rejection.",
        409,
        { currentVersion: proposal.version },
      );
      const timestamp = nowIso(this.clock);
      this.db
        .prepare(
          `UPDATE improvement_proposals
           SET status = 'rejected', rejected_at = ?, version = version + 1,
               updated_at = ? WHERE id = ?`,
        )
        .run(timestamp, timestamp, id);
      const eventId = this.appendEvent({
        type: "improvement.rejected",
        actor,
        operationKey: key,
        payload: { proposalId: id, reason: rejectionReason },
      });
      return { eventId, proposal: this.getImprovementProposal(id) };
    });
  }

  reconcileImprovementOutcomes() {
    const proposals = this.db
      .prepare(
        `SELECT proposal.id, proposal.status, proposal.version,
                proposal.accepted_task_id, proposal.accepted_at,
                task.status AS accepted_task_status
         FROM improvement_proposals proposal
         LEFT JOIN tasks task ON task.id = proposal.accepted_task_id
         WHERE proposal.status IN ('accepted', 'applied')
         ORDER BY proposal.id`,
      )
      .all();
    const completedCount = this.db
      .prepare("SELECT COUNT(*) AS count FROM tasks WHERE status = 'done'")
      .get().count;
    const digest = windowDigest({ proposals, completedCount });
    const operationKey = `manager:global:improvement-measure:${digest}`;
    return this.withOperation(
      operationKey,
      "reconcile_improvements",
      (key) => {
        const appliedProposalIds = [];
        const rejectedProposalIds = [];
        const measurements = [];
        for (const row of proposals) {
          const proposal = this.getImprovementProposal(row.id);
          const task = proposal.accepted_task_id
            ? this.getTask(proposal.accepted_task_id)
            : null;
          const timestamp = nowIso(this.clock);
          let rejected = false;
          if (proposal.status === "accepted" && task?.status === "done") {
            this.db
              .prepare(
                `UPDATE improvement_proposals
                 SET status = 'applied', applied_at = ?, version = version + 1,
                     updated_at = ? WHERE id = ?`,
              )
              .run(timestamp, timestamp, proposal.id);
            appliedProposalIds.push(proposal.id);
          } else if (
            proposal.status === "accepted" &&
            ["denied", "cancelled"].includes(task?.status)
          ) {
            this.db
              .prepare(
                `UPDATE improvement_proposals
                 SET status = 'rejected', rejected_at = ?, version = version + 1,
                     updated_at = ? WHERE id = ?`,
              )
              .run(timestamp, timestamp, proposal.id);
            rejectedProposalIds.push(proposal.id);
            rejected = true;
          }
          if (
            !rejected &&
            proposal.measurement == null &&
            completedCount - proposal.accepted_completed_count >=
              proposal.measure_after_tasks
          ) {
            const firstPostAcceptanceEvent =
              proposal.accepted_event_id != null
                ? proposal.accepted_event_id + 1
                : this.db
                    .prepare(
                      `SELECT COALESCE(MIN(id), 1) AS id
                       FROM events WHERE created_at > ?`,
                    )
                    .get(proposal.accepted_at).id;
            const postSignals = this.extractImprovementSignals({
              startEventId: firstPostAcceptanceEvent,
            });
            const candidate = this.buildImprovementCandidates(postSignals, 1).find(
              ({ signalKey }) =>
                signalKey === proposal.baseline_metric.signalKey,
            );
            const completionEvents = this.db
              .prepare(
                `SELECT id FROM events
                 WHERE type = 'task.transitioned'
                   AND (
                     (? IS NOT NULL AND id > ?) OR
                     (? IS NULL AND created_at > ?)
                   )
                   AND json_extract(payload_json, '$.to') = 'done'
                 ORDER BY id LIMIT ?`,
              )
              .all(
                proposal.accepted_event_id,
                proposal.accepted_event_id,
                proposal.accepted_event_id,
                proposal.accepted_at,
                proposal.measure_after_tasks,
              )
              .map(({ id }) => id);
            const value = candidate?.baselineMetric.value ?? 0;
            const evidenceEventIds =
              candidate?.evidenceEventIds.length > 0
                ? candidate.evidenceEventIds
                : completionEvents;
            const improved =
              proposal.baseline_metric.direction === "increase"
                ? value > proposal.baseline_metric.value
                : value < proposal.baseline_metric.value;
            const measurement = {
              kind: proposal.baseline_metric.kind,
              value,
              baselineValue: proposal.baseline_metric.value,
              improved,
              conclusive:
                completionEvents.length >= proposal.measure_after_tasks,
              sampleSize:
                candidate?.baselineMetric.sampleSize ?? completionEvents.length,
              evidenceEventIds,
              measuredAfterTasks: completionEvents.length,
            };
            this.db
              .prepare(
                `UPDATE improvement_proposals
                 SET measurement = ?, measured_at = ?, version = version + 1,
                     updated_at = ? WHERE id = ?`,
              )
              .run(
                JSON.stringify(measurement),
                timestamp,
                timestamp,
                proposal.id,
              );
            measurements.push({ proposalId: proposal.id, ...measurement });
          }
        }
        const changed =
          appliedProposalIds.length +
          rejectedProposalIds.length +
          measurements.length;
        const eventId =
          changed === 0
            ? null
            : this.appendEvent({
                type: "improvement.outcomes_reconciled",
                actor: "manager",
                operationKey: key,
                payload: {
                  appliedProposalIds,
                  rejectedProposalIds,
                  measurements,
                },
              });
        return {
          eventId,
          operationKey: key,
          appliedProposalIds,
          rejectedProposalIds,
          measurements,
        };
      },
    );
  }

  getTask(taskId) {
    const row = this.db.prepare("SELECT * FROM tasks WHERE id = ?").get(taskId);
    if (!row) return null;
    const task = mapTask(row);
    delete task.scope_json;
    delete task.metadata_json;
    task.criteria = this.db
      .prepare("SELECT id, position, text FROM criteria WHERE task_id = ? ORDER BY position")
      .all(taskId);
    task.dependencies = this.db
      .prepare(
        `SELECT dependency.id, dependency.title, dependency.status
         FROM task_dependencies link
         JOIN tasks dependency ON dependency.id = link.depends_on_task_id
         WHERE link.task_id = ? ORDER BY dependency.created_at`,
      )
      .all(taskId);
    task.sessions = mapJsonRows(
      this.db
        .prepare("SELECT * FROM sessions WHERE task_id = ? ORDER BY started_at DESC")
        .all(taskId),
      [["metadata_json", "metadata"]],
    );
    task.reviews = mapJsonRows(
      this.db
        .prepare(
          "SELECT * FROM review_rounds WHERE task_id = ? ORDER BY round_number DESC",
        )
        .all(taskId),
      [
        ["evidence_json", "evidence"],
        ["uncertainties_json", "uncertainties"],
      ],
    );
    task.amendments = this.db
      .prepare(
        "SELECT * FROM criteria_amendments WHERE task_id = ? ORDER BY created_at DESC",
      )
      .all(taskId);
    task.dispatchIntents = this.db
      .prepare(
        `SELECT * FROM dispatch_intents
         WHERE task_id = ? ORDER BY created_at DESC, rowid DESC`,
      )
      .all(taskId)
      .map((intent) => ({
        ...intent,
        checks: this.db
          .prepare(
            `SELECT id, check_number, result, receipt, checked_at_ms, checked_at
             FROM dispatch_reconciliation_checks
             WHERE intent_id = ? ORDER BY check_number`,
          )
          .all(intent.id),
      }));
    task.feedback = this.db
      .prepare(
        `SELECT * FROM feedback_outbox
         WHERE task_id = ? ORDER BY created_at DESC, rowid DESC`,
      )
      .all(taskId)
      .map((feedback) => ({
        ...feedback,
        content: parseJson(
          feedback.content_json,
          `feedback ${feedback.id}`,
        ),
        content_json: undefined,
      }));
    task.sessionReconciliations = this.db
      .prepare(
        `SELECT * FROM session_reconciliations
         WHERE task_id = ? ORDER BY created_at DESC, rowid DESC`,
      )
      .all(taskId);
    return task;
  }

  requireTask(taskId) {
    const task = this.getTask(taskId);
    assert(task, "task_not_found", `Task ${taskId} was not found.`, 404);
    return task;
  }

  getSnapshot({ taskId = null, auditLimit = 100 } = {}) {
    assertInteger(auditLimit, "auditLimit", 0, 1_000);
    const projects = mapJsonRows(
      this.db.prepare("SELECT * FROM projects ORDER BY active DESC, name").all(),
      [["metadata_json", "metadata"]],
    );
    const taskRows = taskId
      ? [this.db.prepare("SELECT * FROM tasks WHERE id = ?").get(taskId)].filter(Boolean)
      : this.db
          .prepare("SELECT * FROM tasks ORDER BY priority DESC, created_at DESC")
          .all();
    const tasks = taskRows.map(({ id }) => this.getTask(id));
    const events =
      auditLimit === 0
        ? []
        : mapJsonRows(
            taskId
              ? this.db
                  .prepare(
                    "SELECT * FROM events WHERE task_id = ? ORDER BY id DESC LIMIT ?",
                  )
                  .all(taskId, auditLimit)
              : this.db
                  .prepare("SELECT * FROM events ORDER BY id DESC LIMIT ?")
                  .all(auditLimit),
            [["payload_json", "payload"]],
          );
    return {
      schemaVersion: 7,
      generatedAt: nowIso(this.clock),
      preferences: {
        theme: this.getThemePreference(),
        splitPercent: this.getSplitPreference(),
      },
      projects,
      tasks,
      improvements: this.db
        .prepare(
          `SELECT * FROM improvement_proposals
           ORDER BY
             CASE status
               WHEN 'suggested' THEN 0
               WHEN 'accepted' THEN 1
               WHEN 'applied' THEN 2
               ELSE 3
             END,
             created_at DESC`,
        )
        .all()
        .map(mapImprovement),
      dispatchPlan: this.planDispatch(),
      pendingFeedback: this.db
        .prepare(
          `SELECT id, task_id, session_id, kind, status, attempts, created_at
           FROM feedback_outbox
           WHERE status IN ('pending', 'claimed')
           ORDER BY created_at`,
        )
        .all(),
      events,
    };
  }

  buildKickoffPrompt(task, intent = null) {
    const criteria = task.criteria
      .map((criterion, index) => `${index + 1}. ${criterion.text}`)
      .join("\n");
    return `You are the development agent for Agent OS task ${task.id}.

Dispatch correlation: ${intent?.correlationKey ?? "not supplied"}
Session name: ${intent?.sessionName ?? "not supplied"}
Dispatch intent: ${intent?.intentId ?? "not supplied"}

Target project: ${task.target_project_name}${task.target_repo ? ` (${task.target_repo})` : ""}
Title: ${task.title}
Priority: P${task.priority}
Estimate: ${task.estimate_minutes} minutes
Predicted scope: ${task.scope.join(", ")}

Task:
${task.description}

Success criteria:
${criteria}

Work in autopilot. First inspect the repository and make a concise implementation plan, then implement, run existing tests/build/lint, self-review the diff, and create or update a pull request. Do not change success criteria. If a criterion is infeasible or should change, report a structured amendment proposal to the Manager and stop for explicit human resolution. On handoff, provide the PR URL, branch, commands run with outcomes, per-criterion evidence, unresolved risks, and any conflict/rebase status.`;
  }

  recordManagerRestart({ actor = "human", operationKey }) {
    return this.withOperation(operationKey, "manager_restart", (key) => {
      const eventId = this.appendEvent({
        type: "manager.restart_requested",
        actor,
        operationKey: key,
        payload: {},
      });
      return { eventId };
    });
  }

  requestManagerAction(action, { actor = "human", operationKey, payload = {} }) {
    const name = assertString(action, "action", { max: 80 });
    return this.withOperation(operationKey, `manager_request_${name}`, (key) => {
      const eventId = this.appendEvent({
        type: `manager.${name}_requested`,
        actor,
        operationKey: key,
        payload,
      });
      return { eventId, action: name };
    });
  }

  health() {
    const row = this.db.prepare("PRAGMA quick_check").get();
    return { ok: row.quick_check === "ok", database: this.dbPath };
  }
}

export { AgentOSError };
