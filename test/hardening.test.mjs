import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AgentOSStore } from "../src/store.mjs";

function setup() {
  let time = Date.parse("2026-02-01T00:00:00.000Z");
  const store = new AgentOSStore({
    dbPath: ":memory:",
    clock: () => time,
  });
  store.syncProjects(
    [{ id: "project-a", name: "Project A", repo: "example/a" }],
    { operationKey: "hardening:projects" },
  );
  return {
    store,
    tick(milliseconds) {
      time += milliseconds;
    },
  };
}

function create(store, id, scopes = [`src/${id}`]) {
  return store.createTask(
    {
      id,
      title: `Task ${id}`,
      description: "Exercise hardened orchestration behavior.",
      estimateMinutes: 45,
      priority: 3,
      targetProjectId: "project-a",
      criteria: ["Criterion one", "Criterion two"],
      scopes,
      dependencyIds: [],
    },
    { operationKey: `hardening:create:${id}` },
  ).task;
}

function approve(store, task) {
  return store.transitionTask(task.id, "approved", {
    actor: "human",
    operationKey: `hardening:approve:${task.id}`,
    expectedVersion: task.version,
  }).task;
}

function prepare(store, task, owner, leaseMs = 120_000) {
  return store.prepareDispatch(task.id, {
    operationKey: `hardening:prepare:${task.id}:${owner}`,
    owner,
    leaseMs,
  });
}

function record(store, task, prepared, owner, sessionId) {
  return store.recordDispatch(
    {
      taskId: task.id,
      sessionId,
      projectId: task.target_project_id,
      owner,
      devModel: "gpt-5.4",
      intentId: prepared.intent.id,
      correlationKey: prepared.intent.correlationKey,
    },
    { operationKey: `hardening:record:${task.id}:${sessionId}` },
  ).task;
}

function handoff(store, sessionId, suffix, generation = null) {
  const session = store.db
    .prepare("SELECT task_id FROM sessions WHERE session_id = ?")
    .get(sessionId);
  const task = store.getTask(session.task_id);
  return store.recordSessionUpdate(
    {
      sessionId,
      status: "ready_for_review",
      handoffGeneration: generation ?? task.remediation_generation,
    },
    { operationKey: `hardening:handoff:${suffix}` },
  ).task;
}

function deliverNextFeedback(store, taskId, suffix) {
  const claim = store.claimFeedback(
    { owner: `manager-${suffix}`, taskId },
    { operationKey: `hardening:deliver:${suffix}:claim` },
  );
  assert(claim.feedback);
  store.acknowledgeFeedback(
    claim.feedback.id,
    { owner: `manager-${suffix}`, receipt: `message:${suffix}` },
    { operationKey: `hardening:deliver:${suffix}:ack` },
  );
  return claim.feedback;
}

function reviewResults(task, status) {
  return task.criteria.map((criterion) => ({
    criterionId: criterion.id,
    status,
    evidence: `${status} evidence for ${criterion.text}`,
  }));
}

function insertAbandonedIntent(store, task, suffix) {
  const intentId = `intent-abandoned-${suffix}`;
  const correlationKey = `agent-os-abandoned-${suffix}`;
  store.db
    .prepare(
      `INSERT INTO dispatch_intents(
         id, task_id, project_id, owner, prepare_operation_key,
         correlation_key, session_name, status, expires_at, abandoned_at,
         failure_reason, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, 'failed', ?, ?, ?, ?, ?)`,
    )
    .run(
      intentId,
      task.id,
      task.target_project_id,
      `manager-${suffix}`,
      `prepare-${suffix}`,
      correlationKey,
      `Agent OS abandoned ${suffix}`,
      Date.parse("2026-01-31T23:00:00.000Z"),
      Date.parse("2026-01-31T23:02:00.000Z"),
      "abandoned_after_negative_correlation_search",
      "2026-01-31T23:00:00.000Z",
      "2026-01-31T23:02:00.000Z",
    );
  return { intentId, correlationKey };
}

test("live external work cannot be directly cancelled and uses stop claim/ack", () => {
  const { store } = setup();
  try {
    let task = approve(store, create(store, "safe-stop"));
    const prepared = prepare(store, task, "manager-safe-stop");
    task = prepared.task;
    assert.throws(
      () =>
        store.transitionTask(task.id, "cancelled", {
          actor: "human",
          operationKey: "hardening:cancel:dispatching",
          expectedVersion: task.version,
        }),
      (error) => error.code === "illegal_transition",
    );
    task = record(
      store,
      task,
      prepared,
      "manager-safe-stop",
      "session-safe-stop",
    );
    assert.throws(
      () =>
        store.transitionTask(task.id, "cancelled", {
          actor: "human",
          operationKey: "hardening:cancel:running",
          expectedVersion: task.version,
        }),
      (error) => error.code === "illegal_transition",
    );

    const stop = store.requestStop(task.id, "Work is no longer needed.", {
      operationKey: "hardening:stop:request",
      expectedVersion: task.version,
    });
    assert.equal(stop.task.status, "needs_human");
    assert.equal(stop.task.attention_reason, "stop_requested");
    const claim = store.claimFeedback(
      { owner: "manager-safe-stop", taskId: task.id },
      { operationKey: "hardening:stop:claim" },
    );
    assert.equal(claim.feedback.kind, "stop_request");
    const delivered = store.acknowledgeFeedback(
      claim.feedback.id,
      { owner: "manager-safe-stop", receipt: "message:stop-1" },
      { operationKey: "hardening:stop:ack" },
    );
    assert.equal(delivered.feedback.status, "delivered");
    task = store.recordSessionUpdate(
      { sessionId: "session-safe-stop", status: "stopped" },
      { operationKey: "hardening:stop:session" },
    ).task;
    const cancelled = store.confirmCancellation(task.id, {
      operationKey: "hardening:stop:confirm",
      expectedVersion: task.version,
    });
    assert.equal(cancelled.task.status, "cancelled");
  } finally {
    store.close();
  }
});

test("dispatch intent survives crash and reconciles exactly one session", () => {
  const { store, tick } = setup();
  try {
    let task = approve(store, create(store, "reconcile"));
    const prepared = prepare(store, task, "manager-old", 1_000);
    assert.match(prepared.intent.correlationKey, /^agent-os-/);
    assert.equal(prepared.task.dispatchIntents[0].status, "prepared");
    tick(1_001);

    const reconciled = store.reconcileDispatch(
      {
        taskId: task.id,
        sessionId: "session-recovered",
        projectId: task.target_project_id,
        owner: "manager-new",
        devModel: "gpt-5.4",
        intentId: prepared.intent.id,
        correlationKey: prepared.intent.correlationKey,
      },
      { operationKey: "hardening:reconcile:found" },
    );
    assert.equal(reconciled.task.status, "in_progress");
    assert.equal(reconciled.task.sessions.length, 1);
    assert.equal(reconciled.reconciled, true);
    assert.throws(
      () =>
        store.reconcileDispatch(
          {
            taskId: task.id,
            sessionId: "session-duplicate",
            projectId: task.target_project_id,
            owner: "manager-new",
            devModel: "gpt-5.4",
            intentId: prepared.intent.id,
            correlationKey: prepared.intent.correlationKey,
          },
          { operationKey: "hardening:reconcile:duplicate" },
        ),
      (error) => error.code === "dispatch_already_recorded",
    );
    assert.equal(store.getTask(task.id).sessions.length, 1);
  } finally {
    store.close();
  }
});

test("original owner can finalize a successful session after lease expiry", () => {
  const { store, tick } = setup();
  try {
    const task = approve(store, create(store, "expired-lease"));
    const prepared = prepare(store, task, "manager-owner", 1_000);
    tick(5_000);
    const recorded = record(
      store,
      task,
      prepared,
      "manager-owner",
      "session-expired-lease",
    );
    assert.equal(recorded.status, "in_progress");
    assert.equal(recorded.sessions[0].dispatch_intent_id, prepared.intent.id);
  } finally {
    store.close();
  }
});

test("expired pre-create intent can be abandoned only after negative search", () => {
  const { store, tick } = setup();
  try {
    let task = approve(store, create(store, "abandon-before-create"));
    const prepared = prepare(store, task, "manager-abandon", 1_000);
    assert.throws(
      () =>
        store.abandonDispatch(
          {
            taskId: task.id,
            intentId: prepared.intent.id,
            correlationKey: prepared.intent.correlationKey,
            owner: "manager-recovery",
            negativeSearchReceipt: "session catalog query returned no exact match",
          },
          { operationKey: "hardening:abandon:early" },
        ),
      (error) => error.code === "dispatch_intent_not_expired",
    );
    tick(1_001);
    const firstCheck = store.recordNegativeDispatchCheck(
      {
        taskId: task.id,
        intentId: prepared.intent.id,
        correlationKey: prepared.intent.correlationKey,
        receipt: "first exact catalog search returned no match",
      },
      { operationKey: "hardening:abandon:negative-one" },
    );
    assert.equal(firstCheck.checkNumber, 1);
    assert.throws(
      () =>
        store.abandonDispatch(
          {
            taskId: task.id,
            intentId: prepared.intent.id,
            correlationKey: prepared.intent.correlationKey,
            owner: "manager-recovery",
            negativeSearchReceipt:
              "first exact catalog search returned no match",
          },
          { operationKey: "hardening:abandon:single-check" },
        ),
      (error) => error.code === "dispatch_quiescence_unproven",
    );
    tick(30_000);
    const secondReceipt =
      "second exact catalog search after grace returned no match";
    const secondCheck = store.recordNegativeDispatchCheck(
      {
        taskId: task.id,
        intentId: prepared.intent.id,
        correlationKey: prepared.intent.correlationKey,
        receipt: secondReceipt,
      },
      { operationKey: "hardening:abandon:negative-two" },
    );
    assert.equal(secondCheck.checkNumber, 2);
    const abandoned = store.abandonDispatch(
      {
        taskId: task.id,
        intentId: prepared.intent.id,
        correlationKey: prepared.intent.correlationKey,
        owner: "manager-recovery",
        negativeSearchReceipt: secondReceipt,
      },
      { operationKey: "hardening:abandon:confirmed" },
    );
    assert.equal(abandoned.task.status, "blocked");
    assert.equal(abandoned.task.resume_status, "approved");
    assert.equal(
      abandoned.task.dispatchIntents[0].failure_reason,
      "abandoned_after_negative_correlation_search",
    );
    assert.throws(
      () =>
        store.requestStop(task.id, "Nothing exists to stop.", {
          operationKey: "hardening:abandon:stop-without-session",
          expectedVersion: abandoned.task.version,
        }),
      (error) => error.code === "stop_not_allowed",
    );
    assert.throws(
      () =>
        store.retryTask(task.id, {
          operationKey: "hardening:abandon:retry-too-early",
          expectedVersion: abandoned.task.version,
        }),
      (error) => error.code === "late_result_grace_active",
    );
    const late = store.attachLateDispatch(
      {
        taskId: task.id,
        sessionId: "session-too-late",
        projectId: task.target_project_id,
        owner: "manager-recovery",
        devModel: "gpt-5.4",
        intentId: prepared.intent.id,
        correlationKey: prepared.intent.correlationKey,
      },
      { operationKey: "hardening:abandon:late-session" },
    );
    assert.equal(late.task.status, "needs_human");
    assert.equal(late.task.attention_reason, "external_session_reconciliation");
    assert.equal(late.task.sessions[0].session_id, "session-too-late");
    assert.equal(late.task.feedback[0].kind, "stop_request");
    deliverNextFeedback(store, task.id, "abandon-late-stop");
    store.recordSessionUpdate(
      { sessionId: "session-too-late", status: "stopped" },
      { operationKey: "hardening:abandon:late-stopped" },
    );
    task = store.resolveExternalReconciliation(task.id, {
      operationKey: "hardening:abandon:late-resolved",
      expectedVersion: late.task.version,
    }).task;
    assert.equal(task.status, "approved");
    const next = prepare(store, task, "manager-next");
    assert.notEqual(next.intent.correlationKey, prepared.intent.correlationKey);
    assert.throws(
      () =>
        store.recordDispatch(
          {
            taskId: task.id,
            sessionId: "session-old-intent-during-new-dispatch",
            projectId: task.target_project_id,
            owner: "manager-recovery",
            devModel: "gpt-5.4",
            intentId: prepared.intent.id,
            correlationKey: prepared.intent.correlationKey,
          },
          { operationKey: "hardening:abandon:old-intent-after-retry" },
        ),
      (error) => error.code === "illegal_transition",
    );
  } finally {
    store.close();
  }
});

test("slow creation can reconcile after the first negative check", () => {
  const { store, tick } = setup();
  try {
    const task = approve(store, create(store, "slow-create"));
    const prepared = prepare(store, task, "manager-slow", 1_000);
    store.markDispatchCreation(
      {
        taskId: task.id,
        intentId: prepared.intent.id,
        correlationKey: prepared.intent.correlationKey,
        owner: "manager-slow",
        leaseMs: 30_000,
      },
      { operationKey: "hardening:slow:create-started" },
    );
    tick(150_001);
    store.recordNegativeDispatchCheck(
      {
        taskId: task.id,
        intentId: prepared.intent.id,
        correlationKey: prepared.intent.correlationKey,
        receipt: "first post-quiescence search returned no match",
      },
      { operationKey: "hardening:slow:negative-one" },
    );
    const found = store.reconcileDispatch(
      {
        taskId: task.id,
        sessionId: "session-slow-visible",
        projectId: task.target_project_id,
        owner: "manager-recovery",
        devModel: "gpt-5.4",
        intentId: prepared.intent.id,
        correlationKey: prepared.intent.correlationKey,
      },
      { operationKey: "hardening:slow:found-after-negative" },
    );
    assert.equal(found.task.status, "in_progress");
    assert.equal(found.task.sessions.length, 1);
  } finally {
    store.close();
  }
});

test("existing safe-stop intent absorbs a late duplicate before cancellation", () => {
  const { store } = setup();
  try {
    let task = approve(store, create(store, "stop-with-late"));
    const prepared = prepare(store, task, "manager-stop-with-late");
    task = record(
      store,
      task,
      prepared,
      "manager-stop-with-late",
      "session-stop-canonical",
    );
    store.db
      .prepare(
        `INSERT INTO dispatch_intents(
           id, task_id, project_id, owner, prepare_operation_key,
           correlation_key, session_name, status, expires_at, abandoned_at,
           failure_reason, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 'failed', ?, ?, ?, ?, ?)`,
      )
      .run(
        "intent-stop-late-old",
        task.id,
        task.target_project_id,
        "manager-old-stop",
        "prepare-stop-late-old",
        "agent-os-stop-late-old",
        "Agent OS stop late old",
        Date.parse("2026-01-31T23:00:00.000Z"),
        Date.parse("2026-01-31T23:02:00.000Z"),
        "abandoned_after_negative_correlation_search",
        "2026-01-31T23:00:00.000Z",
        "2026-01-31T23:02:00.000Z",
      );
    task = store.requestStop(task.id, "Cancel all correlated work.", {
      operationKey: "hardening:stop-late:request",
      expectedVersion: task.version,
    }).task;
    assert.equal(task.attention_reason, "stop_requested");
    task = store.attachLateDispatch(
      {
        taskId: task.id,
        sessionId: "session-stop-late-old",
        projectId: task.target_project_id,
        owner: "manager-old-stop",
        devModel: "gpt-5.4",
        intentId: "intent-stop-late-old",
        correlationKey: "agent-os-stop-late-old",
      },
      { operationKey: "hardening:stop-late:attach" },
    ).task;
    assert.equal(task.attention_reason, "stop_requested");
    assert.equal(task.feedback.filter(({ kind }) => kind === "stop_request").length, 2);
    deliverNextFeedback(store, task.id, "stop-late-canonical");
    deliverNextFeedback(store, task.id, "stop-late-duplicate");
    store.recordSessionUpdate(
      { sessionId: "session-stop-canonical", status: "stopped" },
      { operationKey: "hardening:stop-late:canonical-stopped" },
    );
    task = store.recordSessionUpdate(
      { sessionId: "session-stop-late-old", status: "stopped" },
      { operationKey: "hardening:stop-late:old-stopped" },
    ).task;
    task = store.confirmCancellation(task.id, {
      operationKey: "hardening:stop-late:confirm",
      expectedVersion: task.version,
    }).task;
    assert.equal(task.status, "cancelled");
  } finally {
    store.close();
  }
});

test("late old session stops without sacrificing live canonical replacement", () => {
  const { store, tick } = setup();
  try {
    let task = approve(store, create(store, "canonical-replacement", ["src/canonical"]));
    const old = prepare(store, task, "manager-old-replacement", 1_000);
    tick(1_001);
    store.recordNegativeDispatchCheck(
      {
        taskId: task.id,
        intentId: old.intent.id,
        correlationKey: old.intent.correlationKey,
        receipt: "old intent negative search one",
      },
      { operationKey: "hardening:canonical:negative-one" },
    );
    tick(30_000);
    store.recordNegativeDispatchCheck(
      {
        taskId: task.id,
        intentId: old.intent.id,
        correlationKey: old.intent.correlationKey,
        receipt: "old intent negative search two",
      },
      { operationKey: "hardening:canonical:negative-two" },
    );
    task = store.abandonDispatch(
      {
        taskId: task.id,
        intentId: old.intent.id,
        correlationKey: old.intent.correlationKey,
        owner: "manager-old-recovery",
        negativeSearchReceipt: "old intent negative search two",
      },
      { operationKey: "hardening:canonical:abandon-old" },
    ).task;
    tick(120_000);
    task = store.retryTask(task.id, {
      operationKey: "hardening:canonical:retry",
      expectedVersion: task.version,
    }).task;
    const replacement = prepare(store, task, "manager-replacement");
    task = record(
      store,
      task,
      replacement,
      "manager-replacement",
      "session-canonical-replacement",
    );
    assert.equal(task.canonical_session_id, "session-canonical-replacement");

    const late = store.attachLateDispatch(
      {
        taskId: task.id,
        sessionId: "session-late-old",
        projectId: task.target_project_id,
        owner: "manager-old-recovery",
        devModel: "gpt-5.4",
        intentId: old.intent.id,
        correlationKey: old.intent.correlationKey,
      },
      { operationKey: "hardening:canonical:late-old" },
    );
    assert.equal(late.task.status, "needs_human");
    assert.equal(late.task.canonical_session_id, "session-canonical-replacement");
    assert.equal(
      late.task.sessions.find(
        ({ session_id: id }) => id === "session-canonical-replacement",
      ).status,
      "running",
    );
    assert.deepEqual(
      late.task.sessionReconciliations
        .filter(({ status }) => status === "pending")
        .map(({ session_id: id }) => id),
      ["session-late-old"],
    );
    deliverNextFeedback(store, task.id, "canonical-late-stop");
    store.recordSessionUpdate(
      { sessionId: "session-late-old", status: "stopped" },
      { operationKey: "hardening:canonical:late-stopped" },
    );
    const resolved = store.resolveExternalReconciliation(task.id, {
      operationKey: "hardening:canonical:resolved",
      expectedVersion: late.task.version,
    });

    assert.equal(resolved.task.status, "in_progress");
    assert.equal(
      resolved.task.sessions.find(
        ({ session_id: id }) => id === "session-canonical-replacement",
      ).status,
      "running",
    );
    assert.equal(
      resolved.task.sessions.find(
        ({ session_id: id }) => id === "session-late-old",
      ).status,
      "stopped",
    );
    task = handoff(
      store,
      "session-canonical-replacement",
      "canonical-post-late-pass",
      0,
    );
    task = store.submitReview(
      {
        taskId: task.id,
        reviewerModel: "claude-sonnet-4.6",
        verdict: "pass",
        results: reviewResults(task, "pass"),
        uncertainties: [],
      },
      { operationKey: "hardening:canonical:post-late-pass" },
    ).task;
    task = store.humanComment(task.id, "Update the canonical replacement.", {
      operationKey: "hardening:canonical:human-comment",
      expectedVersion: task.version,
    }).task;
    assert.equal(
      task.feedback[0].session_id,
      "session-canonical-replacement",
    );
    deliverNextFeedback(store, task.id, "canonical-human-comment");
    task = handoff(
      store,
      "session-canonical-replacement",
      "canonical-post-late-fail",
      task.remediation_generation,
    );
    const failed = store.submitReview(
      {
        taskId: task.id,
        reviewerModel: "claude-sonnet-4.6",
        verdict: "fail",
        results: reviewResults(task, "fail"),
        uncertainties: [],
      },
      { operationKey: "hardening:canonical:manager-fail" },
    );
    assert.equal(
      failed.task.feedback[0].session_id,
      "session-canonical-replacement",
    );
    const stopped = store.requestStop(
      task.id,
      "Stop the canonical session safely.",
      {
        operationKey: "hardening:canonical:request-stop",
        expectedVersion: failed.task.version,
      },
    );
    assert.equal(
      stopped.task.feedback[0].session_id,
      "session-canonical-replacement",
    );
    assert.throws(
      () =>
        store.confirmCancellation(task.id, {
          operationKey: "hardening:canonical:premature-cancel",
          expectedVersion: stopped.task.version,
        }),
      (error) => error.code === "session_still_active",
    );
  } finally {
    store.close();
  }
});

test("late reconciliation preserves human_review over canonical ready status", () => {
  const { store } = setup();
  try {
    let task = approve(store, create(store, "resume-human-review"));
    const prepared = prepare(store, task, "manager-resume-human");
    task = record(
      store,
      task,
      prepared,
      "manager-resume-human",
      "session-resume-human",
    );
    task = handoff(store, "session-resume-human", "resume-human-initial", 0);
    task = store.submitReview(
      {
        taskId: task.id,
        reviewerModel: "claude-sonnet-4.6",
        verdict: "pass",
        results: reviewResults(task, "pass"),
        uncertainties: [],
      },
      { operationKey: "hardening:resume-human:pass" },
    ).task;
    assert.equal(task.status, "human_review");
    const old = insertAbandonedIntent(store, task, "resume-human");
    const late = store.attachLateDispatch(
      {
        taskId: task.id,
        sessionId: "session-resume-human-late",
        projectId: task.target_project_id,
        owner: "manager-resume-human-old",
        devModel: "gpt-5.4",
        intentId: old.intentId,
        correlationKey: old.correlationKey,
      },
      { operationKey: "hardening:resume-human:late" },
    );
    assert.equal(late.task.resume_status, "human_review");
    deliverNextFeedback(store, task.id, "resume-human-stop");
    store.recordSessionUpdate(
      { sessionId: "session-resume-human-late", status: "stopped" },
      { operationKey: "hardening:resume-human:stopped" },
    );
    const resolved = store.resolveExternalReconciliation(task.id, {
      operationKey: "hardening:resume-human:resolved",
      expectedVersion: late.task.version,
    });
    assert.equal(resolved.task.status, "human_review");
    assert.equal(
      resolved.task.sessions.find(
        ({ session_id: id }) => id === "session-resume-human",
      ).status,
      "ready_for_review",
    );
  } finally {
    store.close();
  }
});

test("late reconciliation preserves dev_fixing until fresh generation handoff", () => {
  const { store } = setup();
  try {
    let task = approve(store, create(store, "resume-dev-fixing"));
    const prepared = prepare(store, task, "manager-resume-fixing");
    task = record(
      store,
      task,
      prepared,
      "manager-resume-fixing",
      "session-resume-fixing",
    );
    task = handoff(store, "session-resume-fixing", "resume-fixing-initial", 0);
    task = store.submitReview(
      {
        taskId: task.id,
        reviewerModel: "claude-sonnet-4.6",
        verdict: "fail",
        results: reviewResults(task, "fail"),
        uncertainties: [],
      },
      { operationKey: "hardening:resume-fixing:fail" },
    ).task;
    assert.equal(task.status, "dev_fixing");
    assert.equal(task.remediation_generation, 1);
    deliverNextFeedback(store, task.id, "resume-fixing-feedback");
    const old = insertAbandonedIntent(store, task, "resume-fixing");
    const late = store.attachLateDispatch(
      {
        taskId: task.id,
        sessionId: "session-resume-fixing-late",
        projectId: task.target_project_id,
        owner: "manager-resume-fixing-old",
        devModel: "gpt-5.4",
        intentId: old.intentId,
        correlationKey: old.correlationKey,
      },
      { operationKey: "hardening:resume-fixing:late" },
    );
    assert.equal(late.task.resume_status, "dev_fixing");
    deliverNextFeedback(store, task.id, "resume-fixing-stop");
    store.recordSessionUpdate(
      { sessionId: "session-resume-fixing-late", status: "stopped" },
      { operationKey: "hardening:resume-fixing:stopped" },
    );
    task = store.resolveExternalReconciliation(task.id, {
      operationKey: "hardening:resume-fixing:resolved",
      expectedVersion: late.task.version,
    }).task;
    assert.equal(task.status, "dev_fixing");

    let handoffResult = store.recordSessionUpdate(
      {
        sessionId: "session-resume-fixing",
        status: "ready_for_review",
        handoffGeneration: 0,
      },
      { operationKey: "hardening:resume-fixing:stale-handoff" },
    );
    assert.equal(handoffResult.ignored, true);
    assert.equal(handoffResult.reason, "stale_handoff_generation");
    assert.equal(handoffResult.task.status, "dev_fixing");
    handoffResult = store.recordSessionUpdate(
      {
        sessionId: "session-resume-fixing",
        status: "ready_for_review",
        handoffGeneration: 1,
      },
      { operationKey: "hardening:resume-fixing:fresh-handoff" },
    );
    assert.equal(handoffResult.ignored, false);
    assert.equal(handoffResult.task.status, "manager_review");
  } finally {
    store.close();
  }
});

test("review verdict is derived from criterion evidence", () => {
  const { store } = setup();
  try {
    let task = approve(store, create(store, "derived-verdict"));
    const prepared = prepare(store, task, "manager-review");
    task = record(
      store,
      task,
      prepared,
      "manager-review",
      "session-derived-verdict",
    );
    task = handoff(store, "session-derived-verdict", "derived-verdict");
    assert.throws(
      () =>
        store.submitReview(
          {
            taskId: task.id,
            reviewerModel: "claude-sonnet-4.6",
            verdict: "pass",
            results: reviewResults(task, "fail"),
            uncertainties: [],
          },
          { operationKey: "hardening:review:inconsistent" },
        ),
      (error) => error.code === "inconsistent_review_verdict",
    );
    assert.equal(store.getTask(task.id).status, "manager_review");
    assert.equal(store.getTask(task.id).reviews.length, 0);
  } finally {
    store.close();
  }
});

test("human and Manager remediation feedback use durable delivery state", () => {
  const { store } = setup();
  try {
    let task = approve(store, create(store, "feedback"));
    const prepared = prepare(store, task, "manager-feedback");
    task = record(
      store,
      task,
      prepared,
      "manager-feedback",
      "session-feedback",
    );
    task = handoff(store, "session-feedback", "feedback-pass");
    task = store.submitReview(
      {
        taskId: task.id,
        reviewerModel: "claude-sonnet-4.6",
        verdict: "pass",
        results: reviewResults(task, "pass"),
        uncertainties: [],
      },
      { operationKey: "hardening:feedback:pass" },
    ).task;
    const comment = store.humanComment(task.id, "Please add a regression case.", {
      operationKey: "hardening:feedback:comment",
      expectedVersion: task.version,
    });
    assert.equal(comment.task.feedback[0].status, "pending");
    const claim = store.claimFeedback(
      { owner: "manager-feedback", taskId: task.id },
      { operationKey: "hardening:feedback:claim" },
    );
    const duplicateClaim = store.claimFeedback(
      { owner: "manager-feedback", taskId: task.id },
      { operationKey: "hardening:feedback:claim" },
    );
    assert.equal(duplicateClaim.idempotent, true);
    assert.equal(duplicateClaim.feedback.id, claim.feedback.id);
    store.acknowledgeFeedback(
      claim.feedback.id,
      { owner: "manager-feedback", receipt: "message:comment-1" },
      { operationKey: "hardening:feedback:ack" },
    );
    assert.equal(
      store.claimFeedback(
        { owner: "manager-feedback", taskId: task.id },
        { operationKey: "hardening:feedback:claim-empty" },
      ).feedback,
      null,
    );

    task = handoff(store, "session-feedback", "feedback-fail");
    const failed = store.submitReview(
      {
        taskId: task.id,
        reviewerModel: "claude-sonnet-4.6",
        verdict: "fail",
        results: reviewResults(task, "fail"),
        uncertainties: [],
      },
      { operationKey: "hardening:feedback:manager-fail" },
    );
    assert.equal(failed.task.status, "dev_fixing");
    assert.equal(failed.task.feedback[0].kind, "manager_review");
    assert.equal(failed.task.feedback[0].status, "pending");
    assert.equal(failed.task.feedback[0].session_id, "session-feedback");
    const managerClaim = store.claimFeedback(
      { owner: "manager-feedback", taskId: task.id },
      { operationKey: "hardening:feedback:manager-claim" },
    );
    assert.equal(managerClaim.feedback.kind, "manager_review");
    store.acknowledgeFeedback(
      managerClaim.feedback.id,
      { owner: "manager-feedback", receipt: "message:manager-review-1" },
      { operationKey: "hardening:feedback:manager-ack" },
    );
    assert.equal(
      store.getFeedback(managerClaim.feedback.id).status,
      "delivered",
    );
  } finally {
    store.close();
  }
});

test("only failed rounds count toward cap and override is explicit", () => {
  const { store } = setup();
  try {
    let task = approve(store, create(store, "review-cap-policy"));
    const prepared = prepare(store, task, "manager-cap");
    task = record(
      store,
      task,
      prepared,
      "manager-cap",
      "session-review-cap-policy",
    );
    task = handoff(store, "session-review-cap-policy", "cap-warn");
    task = store.submitReview(
      {
        taskId: task.id,
        reviewerModel: "claude-sonnet-4.6",
        verdict: "warn",
        results: reviewResults(task, "warn"),
        uncertainties: [],
      },
      { operationKey: "hardening:cap:warn" },
    ).task;
    task = store.humanComment(task.id, "Resolve warnings.", {
      operationKey: "hardening:cap:comment",
      expectedVersion: task.version,
    }).task;
    deliverNextFeedback(store, task.id, "cap-comment");
    task = handoff(store, "session-review-cap-policy", "cap-fail-one");
    let review = store.submitReview(
      {
        taskId: task.id,
        reviewerModel: "claude-sonnet-4.6",
        verdict: "fail",
        results: reviewResults(task, "fail"),
        uncertainties: [],
      },
      { operationKey: "hardening:cap:fail-one" },
    );
    assert.equal(review.review.roundNumber, 2);
    assert.equal(review.review.failedRoundCount, 1);
    assert.equal(review.task.status, "dev_fixing");
    deliverNextFeedback(store, task.id, "cap-manager-one");
    task = handoff(store, "session-review-cap-policy", "cap-fail-two");
    review = store.submitReview(
      {
        taskId: task.id,
        reviewerModel: "claude-sonnet-4.6",
        verdict: "fail",
        results: reviewResults(task, "fail"),
        uncertainties: [],
      },
      { operationKey: "hardening:cap:fail-two" },
    );
    assert.equal(review.review.roundNumber, 3);
    assert.equal(review.review.failedRoundCount, 2);
    assert.equal(review.task.status, "needs_human");
    assert.throws(
      () =>
        store.retryTask(task.id, {
          operationKey: "hardening:cap:generic-retry",
          expectedVersion: review.task.version,
        }),
      (error) => error.code === "human_override_required",
    );
    const override = store.overrideReviewCap(
      task.id,
      "The human reviewed the evidence and authorizes one bounded attempt.",
      {
        operationKey: "hardening:cap:override",
        expectedVersion: review.task.version,
      },
    );
    assert.equal(override.task.status, "dev_fixing");
    assert.equal(override.task.feedback[0].status, "pending");
    assert.match(
      override.task.feedback[0].content.humanOverride.justification,
      /one bounded attempt/,
    );
  } finally {
    store.close();
  }
});

test("attention tasks with unmerged sessions continue reserving scope", () => {
  const { store } = setup();
  try {
    let active = approve(store, create(store, "scope-owner", ["src/shared"]));
    const prepared = prepare(store, active, "manager-scope");
    active = record(
      store,
      active,
      prepared,
      "manager-scope",
      "session-scope-owner",
    );
    const waiting = approve(
      store,
      create(store, "scope-waiter", ["src/shared/module"]),
    );
    assert.equal(
      store.planDispatch().waiting.find(({ taskId }) => taskId === waiting.id)
        .reason,
      "predicted_scope_collision",
    );
    const amendment = store.proposeAmendment(
      {
        taskId: active.id,
        criterionId: active.criteria[0].id,
        proposedText: "Criterion one with explicit platform coverage",
        rationale: "Clarify the expected platforms.",
      },
      { operationKey: "hardening:scope:amend" },
    );
    assert.equal(amendment.task.status, "needs_human");
    assert.equal(
      store.planDispatch().waiting.find(({ taskId }) => taskId === waiting.id)
        .reason,
      "predicted_scope_collision",
    );
    active = store.decideAmendment(amendment.amendmentId, "accepted", {
      operationKey: "hardening:scope:accept",
      expectedVersion: amendment.task.version,
    }).task;
    active = store.transitionTask(active.id, "blocked", {
      actor: "manager",
      operationKey: "hardening:scope:blocked",
      expectedVersion: active.version,
      reason: "external_dependency",
    }).task;
    assert.equal(
      store.planDispatch().waiting.find(({ taskId }) => taskId === waiting.id)
        .reason,
      "predicted_scope_collision",
    );
    store.recordSessionUpdate(
      { sessionId: "session-scope-owner", status: "stopped" },
      { operationKey: "hardening:scope:stopped" },
    );
    assert.equal(
      store.planDispatch().ready.some(({ taskId }) => taskId === waiting.id),
      true,
    );
  } finally {
    store.close();
  }
});

test("stale tasks with unmerged sessions reserve scope", () => {
  const { store } = setup();
  try {
    let active = approve(store, create(store, "stale-owner", ["src/stale"]));
    const prepared = prepare(store, active, "manager-stale");
    active = record(
      store,
      active,
      prepared,
      "manager-stale",
      "session-stale-owner",
    );
    const waiting = approve(
      store,
      create(store, "stale-waiter", ["src/stale/child"]),
    );
    active = store.transitionTask(active.id, "stale", {
      actor: "manager",
      operationKey: "hardening:stale:transition",
      expectedVersion: active.version,
      reason: "heartbeat_expired",
    }).task;
    assert.equal(active.status, "stale");
    assert.equal(
      store.planDispatch().waiting.find(({ taskId }) => taskId === waiting.id)
        .reason,
      "predicted_scope_collision",
    );
  } finally {
    store.close();
  }
});

test("nested attention recovery preserves the original operational state", () => {
  for (const attentionStatus of ["blocked", "stale"]) {
    const { store } = setup();
    try {
      let task = approve(
        store,
        create(store, `escalate-${attentionStatus}`, [
          `src/${attentionStatus}`,
        ]),
      );
      const prepared = prepare(store, task, `manager-${attentionStatus}`);
      task = record(
        store,
        task,
        prepared,
        `manager-${attentionStatus}`,
        `session-escalate-${attentionStatus}`,
      );
      task = store.transitionTask(task.id, attentionStatus, {
        actor: "manager",
        operationKey: `hardening:escalate:${attentionStatus}:attention`,
        expectedVersion: task.version,
        reason: "operational_attention",
      }).task;
      task = store.escalateTask(task.id, "human_decision_required", {
        operationKey: `hardening:escalate:${attentionStatus}:human`,
      }).task;
      assert.equal(task.status, "needs_human");
      assert.equal(task.resume_status, "in_progress");
      task = store.retryTask(task.id, {
        operationKey: `hardening:escalate:${attentionStatus}:retry`,
        expectedVersion: task.version,
      }).task;
      assert.equal(task.status, "in_progress");
    } finally {
      store.close();
    }
  }
});

test("remediation handoff requires delivered feedback and a fresh generation", () => {
  const { store } = setup();
  try {
    let task = approve(store, create(store, "handoff-generation"));
    const prepared = prepare(store, task, "manager-generation");
    task = record(
      store,
      task,
      prepared,
      "manager-generation",
      "session-handoff-generation",
    );
    task = handoff(store, "session-handoff-generation", "generation-initial", 0);
    task = store.submitReview(
      {
        taskId: task.id,
        reviewerModel: "claude-sonnet-4.6",
        verdict: "fail",
        results: reviewResults(task, "fail"),
        uncertainties: [],
      },
      { operationKey: "hardening:generation:review" },
    ).task;
    assert.equal(task.remediation_generation, 1);

    let update = store.recordSessionUpdate(
      {
        sessionId: "session-handoff-generation",
        status: "ready_for_review",
        handoffGeneration: 0,
      },
      { operationKey: "hardening:generation:before-delivery" },
    );
    assert.equal(update.ignored, true);
    assert.equal(update.reason, "stale_handoff_generation");
    assert.equal(update.task.status, "dev_fixing");

    update = store.recordSessionUpdate(
      {
        sessionId: "session-handoff-generation",
        status: "ready_for_review",
        handoffGeneration: 1,
      },
      { operationKey: "hardening:generation:fresh-before-delivery" },
    );
    assert.equal(update.ignored, true);
    assert.equal(update.reason, "feedback_not_delivered");
    assert.equal(update.task.status, "dev_fixing");

    deliverNextFeedback(store, task.id, "generation-feedback");
    update = store.recordSessionUpdate(
      {
        sessionId: "session-handoff-generation",
        status: "ready_for_review",
        handoffGeneration: 0,
      },
      { operationKey: "hardening:generation:old-after-delivery" },
    );
    assert.equal(update.ignored, true);
    assert.equal(update.reason, "stale_handoff_generation");
    assert.equal(update.task.status, "dev_fixing");

    update = store.recordSessionUpdate(
      {
        sessionId: "session-handoff-generation",
        status: "ready_for_review",
        handoffGeneration: 1,
      },
      { operationKey: "hardening:generation:fresh" },
    );
    assert.equal(update.ignored, false);
    assert.equal(update.task.status, "manager_review");

    const repeated = store.recordSessionUpdate(
      {
        sessionId: "session-handoff-generation",
        status: "ready_for_review",
        handoffGeneration: 1,
      },
      { operationKey: "hardening:generation:repeated" },
    );
    assert.equal(repeated.ignored, true);
    assert.equal(repeated.reason, "task_not_awaiting_handoff");
  } finally {
    store.close();
  }
});

test("terminal session status ignores delayed updates unless explicitly reconciled", () => {
  const { store } = setup();
  try {
    let task = approve(store, create(store, "terminal-session"));
    const prepared = prepare(store, task, "manager-terminal");
    task = record(
      store,
      task,
      prepared,
      "manager-terminal",
      "session-terminal",
    );
    store.recordSessionUpdate(
      { sessionId: "session-terminal", status: "stopped" },
      { operationKey: "hardening:terminal:stop" },
    );
    const delayed = store.recordSessionUpdate(
      {
        sessionId: "session-terminal",
        status: "running",
        lastMessage: "Delayed heartbeat",
      },
      { operationKey: "hardening:terminal:delayed-running" },
    );
    assert.equal(delayed.ignored, true);
    assert.equal(delayed.reason, "terminal_status");
    assert.equal(store.getTask(task.id).sessions[0].status, "stopped");
    const reconciled = store.recordSessionUpdate(
      {
        sessionId: "session-terminal",
        status: "running",
        reconciliationOverrideReason:
          "Platform inspection confirmed the earlier stop signal was incorrect.",
      },
      { operationKey: "hardening:terminal:override" },
    );
    assert.equal(reconciled.ignored, false);
    assert.equal(reconciled.task.sessions[0].status, "running");
    const audit = store
      .getSnapshot({ taskId: task.id, auditLimit: 20 })
      .events.find((event) => event.type === "session.terminal_reconciled");
    assert(audit);
    store.recordSessionUpdate(
      { sessionId: "session-terminal", status: "stopped" },
      { operationKey: "hardening:terminal:stop-again" },
    );
    const readyOverride = store.recordSessionUpdate(
      {
        sessionId: "session-terminal",
        status: "ready_for_review",
        handoffGeneration: 0,
        reconciliationOverrideReason:
          "Platform inspection confirmed a completed handoff after the incorrect stop signal.",
      },
      { operationKey: "hardening:terminal:ready-override" },
    );
    assert.equal(readyOverride.task.status, "manager_review");
    const handoffAudit = store
      .getSnapshot({ taskId: task.id, auditLimit: 20 })
      .events.find(
        (event) =>
          event.operation_key === "hardening:terminal:ready-override",
      );
    assert.match(
      handoffAudit.payload.reconciliationOverrideReason,
      /completed handoff/,
    );
  } finally {
    store.close();
  }
});

test("terminal task cannot coexist with an overridden live session", () => {
  const { store } = setup();
  try {
    let cancelled = approve(store, create(store, "cancelled-terminal"));
    let prepared = prepare(store, cancelled, "manager-cancelled-terminal");
    cancelled = record(
      store,
      cancelled,
      prepared,
      "manager-cancelled-terminal",
      "session-cancelled-terminal",
    );
    cancelled = store.requestStop(cancelled.id, "Cancel safely.", {
      operationKey: "hardening:terminal-task:stop-request",
      expectedVersion: cancelled.version,
    }).task;
    const stopFeedback = deliverNextFeedback(
      store,
      cancelled.id,
      "terminal-cancelled-stop",
    );
    assert.equal(stopFeedback.kind, "stop_request");
    cancelled = store.recordSessionUpdate(
      { sessionId: "session-cancelled-terminal", status: "stopped" },
      { operationKey: "hardening:terminal-task:stopped" },
    ).task;
    cancelled = store.confirmCancellation(cancelled.id, {
      operationKey: "hardening:terminal-task:cancelled",
      expectedVersion: cancelled.version,
    }).task;
    assert.equal(cancelled.status, "cancelled");

    let recovery = store.recordSessionUpdate(
      {
        sessionId: "session-cancelled-terminal",
        status: "running",
        reconciliationOverrideReason:
          "Platform inspection proves the cancelled task session is live.",
      },
      { operationKey: "hardening:terminal-task:cancelled-live" },
    );
    assert.equal(recovery.reconciliationRequired, true);
    assert.equal(recovery.task.status, "needs_human");
    assert.equal(recovery.task.resume_status, "cancelled");
    assert.equal(recovery.task.sessions[0].status, "running");
    assert.equal(recovery.task.feedback[0].kind, "stop_request");
    deliverNextFeedback(store, cancelled.id, "terminal-cancelled-reconcile");
    cancelled = store.recordSessionUpdate(
      { sessionId: "session-cancelled-terminal", status: "stopped" },
      { operationKey: "hardening:terminal-task:cancelled-restopped" },
    ).task;
    cancelled = store.resolveExternalReconciliation(cancelled.id, {
      operationKey: "hardening:terminal-task:cancelled-resolved",
      expectedVersion: cancelled.version,
    }).task;
    assert.equal(cancelled.status, "cancelled");

    let done = approve(store, create(store, "done-terminal"));
    prepared = prepare(store, done, "manager-done-terminal");
    done = record(
      store,
      done,
      prepared,
      "manager-done-terminal",
      "session-done-terminal",
    );
    done = handoff(store, "session-done-terminal", "done-initial", 0);
    done = store.submitReview(
      {
        taskId: done.id,
        reviewerModel: "claude-sonnet-4.6",
        verdict: "pass",
        results: reviewResults(done, "pass"),
        uncertainties: [],
      },
      { operationKey: "hardening:terminal-task:done-review" },
    ).task;
    done = store.transitionTask(done.id, "merging", {
      actor: "human",
      operationKey: "hardening:terminal-task:done-merge-approval",
      expectedVersion: done.version,
    }).task;
    done = store.completeMerge(
      { taskId: done.id, mergeRef: "merge-done-terminal" },
      { operationKey: "hardening:terminal-task:done-complete" },
    ).task;
    assert.equal(done.status, "done");
    assert.equal(done.sessions[0].status, "merged");

    recovery = store.recordSessionUpdate(
      {
        sessionId: "session-done-terminal",
        status: "running",
      },
      { operationKey: "hardening:terminal-task:done-live" },
    );
    assert.equal(recovery.reconciliationRequired, true);
    assert.equal(recovery.task.status, "needs_human");
    assert.equal(recovery.task.resume_status, "done");
    assert.equal(recovery.task.sessions[0].status, "running");
    deliverNextFeedback(store, done.id, "terminal-done-reconcile");
    done = store.recordSessionUpdate(
      { sessionId: "session-done-terminal", status: "stopped" },
      { operationKey: "hardening:terminal-task:done-restopped" },
    ).task;
    done = store.resolveExternalReconciliation(done.id, {
      operationKey: "hardening:terminal-task:done-resolved",
      expectedVersion: done.version,
    }).task;
    assert.equal(done.status, "done");

    let denied = create(store, "denied-terminal");
    denied = store.transitionTask(denied.id, "denied", {
      actor: "human",
      operationKey: "hardening:terminal-task:denied",
      expectedVersion: denied.version,
      reason: "human_denied_task",
    }).task;
    store.db
      .prepare(
        `INSERT INTO sessions(
           session_id, task_id, project_id, status, metadata_json,
           started_at, last_seen_at, completed_at, last_ready_generation
         ) VALUES (?, ?, ?, 'ready_for_review', '{}', ?, ?, ?, -1)`,
      )
      .run(
        "session-denied-terminal",
        denied.id,
        denied.target_project_id,
        "2026-02-01T00:00:00.000Z",
        "2026-02-01T00:00:00.000Z",
        "2026-02-01T00:00:00.000Z",
      );
    recovery = store.recordSessionUpdate(
      {
        sessionId: "session-denied-terminal",
        status: "running",
      },
      { operationKey: "hardening:terminal-task:denied-live" },
    );
    assert.equal(recovery.task.status, "needs_human");
    assert.equal(recovery.task.resume_status, "denied");
    deliverNextFeedback(store, denied.id, "terminal-denied-reconcile");
    denied = store.recordSessionUpdate(
      { sessionId: "session-denied-terminal", status: "stopped" },
      { operationKey: "hardening:terminal-task:denied-restopped" },
    ).task;
    denied = store.resolveExternalReconciliation(denied.id, {
      operationKey: "hardening:terminal-task:denied-resolved",
      expectedVersion: denied.version,
    }).task;
    assert.equal(denied.status, "denied");
  } finally {
    store.close();
  }
});

test("merge terminalizes canonical session and reconciles unexpected live session", () => {
  const { store } = setup();
  try {
    let task = approve(store, create(store, "merge-unexpected"));
    const prepared = prepare(store, task, "manager-merge-unexpected");
    task = record(
      store,
      task,
      prepared,
      "manager-merge-unexpected",
      "session-merge-canonical",
    );
    store.db
      .prepare(
        `INSERT INTO sessions(
           session_id, task_id, project_id, status, metadata_json,
           started_at, last_seen_at, last_ready_generation
         ) VALUES (?, ?, ?, 'running', '{}', ?, ?, -1)`,
      )
      .run(
        "session-merge-unexpected",
        task.id,
        task.target_project_id,
        "2026-02-01T00:00:01.000Z",
        "2026-02-01T00:00:01.000Z",
      );
    task = handoff(store, "session-merge-canonical", "merge-unexpected", 0);
    task = store.submitReview(
      {
        taskId: task.id,
        reviewerModel: "claude-sonnet-4.6",
        verdict: "pass",
        results: reviewResults(task, "pass"),
        uncertainties: [],
      },
      { operationKey: "hardening:merge-unexpected:review" },
    ).task;
    task = store.transitionTask(task.id, "merging", {
      actor: "human",
      operationKey: "hardening:merge-unexpected:approval",
      expectedVersion: task.version,
    }).task;
    let merge = store.completeMerge(
      { taskId: task.id, mergeRef: "merge-with-unexpected" },
      { operationKey: "hardening:merge-unexpected:first" },
    );
    assert.equal(merge.requiresReconciliation, true);
    assert.equal(merge.task.status, "needs_human");
    assert.equal(merge.task.resume_status, "merging");
    assert.equal(
      merge.task.sessions.find(
        ({ session_id: id }) => id === "session-merge-canonical",
      ).status,
      "merged",
    );
    assert.deepEqual(
      merge.task.sessionReconciliations
        .filter(({ status }) => status === "pending")
        .map(({ session_id: id }) => id),
      ["session-merge-unexpected"],
    );
    deliverNextFeedback(store, task.id, "merge-unexpected-stop");
    store.recordSessionUpdate(
      { sessionId: "session-merge-unexpected", status: "stopped" },
      { operationKey: "hardening:merge-unexpected:stopped" },
    );
    task = store.resolveExternalReconciliation(task.id, {
      operationKey: "hardening:merge-unexpected:resolved",
      expectedVersion: merge.task.version,
    }).task;
    assert.equal(task.status, "merging");
    merge = store.completeMerge(
      { taskId: task.id, mergeRef: "merge-with-unexpected" },
      { operationKey: "hardening:merge-unexpected:final" },
    );
    assert.equal(merge.task.status, "done");
  } finally {
    store.close();
  }
});

test("terminal task and terminal session matrix always enters reconciliation", () => {
  const taskStatuses = ["denied", "cancelled", "done"];
  const sessionStatuses = [
    "completed",
    "stopped",
    "terminated",
    "cancelled",
    "merged",
  ];
  const attemptedStatuses = ["running", "ready_for_review"];
  for (const taskStatus of taskStatuses) {
    for (const sessionStatus of sessionStatuses) {
      for (const attemptedStatus of attemptedStatuses) {
        const { store } = setup();
        try {
          const id = `matrix-${taskStatus}-${sessionStatus}-${attemptedStatus}`;
          const task = create(store, id);
        store.db
          .prepare(
            `UPDATE tasks SET status = ?, completed_at = CASE WHEN ? = 'done' THEN ? ELSE NULL END
             WHERE id = ?`,
          )
          .run(
            taskStatus,
            taskStatus,
            "2026-02-01T00:00:00.000Z",
            task.id,
          );
        store.db
          .prepare(
            `INSERT INTO sessions(
               session_id, task_id, project_id, status, metadata_json,
               started_at, last_seen_at, completed_at, last_ready_generation
             ) VALUES (?, ?, ?, ?, '{}', ?, ?, ?, -1)`,
          )
          .run(
            `session-${id}`,
            task.id,
            task.target_project_id,
            sessionStatus,
            "2026-02-01T00:00:00.000Z",
            "2026-02-01T00:00:00.000Z",
            "2026-02-01T00:00:00.000Z",
          );
          const recovery = store.recordSessionUpdate(
            {
              sessionId: `session-${id}`,
              status: attemptedStatus,
              handoffGeneration: 0,
            },
            { operationKey: `hardening:${id}:update` },
          );
          assert.equal(recovery.reconciliationRequired, true);
          assert.equal(recovery.task.status, "needs_human");
          assert.equal(recovery.task.resume_status, taskStatus);
          assert.equal(recovery.task.sessions[0].status, attemptedStatus);
          assert.equal(
            recovery.task.sessionReconciliations[0].status,
            "pending",
          );
          assert.equal(recovery.task.feedback[0].kind, "stop_request");
        } finally {
          store.close();
        }
      }
    }
  }
});

test("competing SQLite writer receives bounded retryable busy error", () => {
  const directory = mkdtempSync(join(tmpdir(), "agent-os-contention-"));
  const dbPath = join(directory, "state.sqlite");
  const first = new AgentOSStore({ dbPath, busyTimeoutMs: 50 });
  const second = new AgentOSStore({ dbPath, busyTimeoutMs: 50 });
  try {
    first.db.exec("BEGIN IMMEDIATE");
    assert.throws(
      () =>
        second.requestManagerAction("contention", {
          operationKey: "hardening:contention",
        }),
      (error) =>
        error.code === "database_busy" &&
        error.status === 503 &&
        error.details.retryable === true,
    );
  } finally {
    first.db.exec("ROLLBACK");
    first.close();
    second.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("theme preference persists across store restarts and is idempotent", () => {
  const directory = mkdtempSync(join(tmpdir(), "agent-os-theme-"));
  const dbPath = join(directory, "state.sqlite");
  let store = new AgentOSStore({ dbPath });
  try {
    const first = store.setThemePreference("dark", {
      operationKey: "hardening:theme:dark",
    });
    const repeated = store.setThemePreference("dark", {
      operationKey: "hardening:theme:dark",
    });
    assert.equal(first.theme, "dark");
    assert.equal(repeated.idempotent, true);
    assert.equal(store.getSnapshot().preferences.theme, "dark");
    const split = store.setSplitPreference(63.26, {
      operationKey: "hardening:split:63",
    });
    assert.equal(split.splitPercent, 63.3);
    assert.equal(store.getSnapshot().preferences.splitPercent, 63.3);
    assert.throws(
      () =>
        store.setThemePreference("midnight", {
          operationKey: "hardening:theme:invalid",
        }),
      (error) => error.code === "invalid_theme",
    );
    assert.throws(
      () =>
        store.setSplitPreference(85, {
          operationKey: "hardening:split:invalid",
        }),
      (error) => error.code === "invalid_split",
    );
    store.close();
    store = new AgentOSStore({ dbPath });
    assert.equal(store.getThemePreference(), "dark");
    assert.equal(store.getSplitPreference(), 63.3);
    assert.equal(store.getSnapshot().schemaVersion, 6);
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
