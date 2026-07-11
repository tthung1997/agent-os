import assert from "node:assert/strict";
import { test } from "node:test";
import { AgentOSStore } from "../src/store.mjs";
import { scopesOverlap } from "../src/domain.mjs";

function setup() {
  let time = Date.parse("2026-01-01T00:00:00.000Z");
  const store = new AgentOSStore({
    dbPath: ":memory:",
    clock: () => time,
  });
  store.syncProjects(
    [
      { id: "project-a", name: "Project A", repo: "example/a" },
      { id: "project-b", name: "Project B", repo: "example/b" },
    ],
    { operationKey: "setup:projects" },
  );
  return {
    store,
    tick(milliseconds = 1_000) {
      time += milliseconds;
    },
  };
}

function createTask(store, overrides = {}, suffix = crypto.randomUUID()) {
  return store.createTask(
    {
      id: `task-${suffix}`,
      title: `Task ${suffix}`,
      description: "Implement deterministic behavior with tests.",
      estimateMinutes: 60,
      priority: 3,
      targetProjectId: "project-a",
      criteria: ["Behavior works", "Tests pass"],
      scopes: [`src/${suffix}`],
      dependencyIds: [],
      ...overrides,
    },
    { operationKey: `create:${suffix}` },
  ).task;
}

function approve(store, task) {
  return store.transitionTask(task.id, "approved", {
    actor: "human",
    operationKey: `approve:${task.id}`,
    expectedVersion: task.version,
  }).task;
}

function dispatch(store, task, suffix = task.id) {
  const owner = `manager:${suffix}`;
  const prepared = store.prepareDispatch(task.id, {
    operationKey: `prepare:${suffix}`,
    owner,
  });
  return store.recordDispatch(
    {
      taskId: task.id,
      sessionId: `session-${suffix}`,
      projectId: task.target_project_id,
      owner,
      devModel: "gpt-5.4",
      intentId: prepared.intent.id,
      correlationKey: prepared.intent.correlationKey,
    },
    { operationKey: `record:${suffix}` },
  ).task;
}

test("legal transitions are versioned and idempotent", () => {
  const { store } = setup();
  try {
    const task = createTask(store, {}, "state");
    const first = store.transitionTask(task.id, "approved", {
      actor: "human",
      operationKey: "transition:state:approve",
      expectedVersion: task.version,
    });
    const duplicate = store.transitionTask(task.id, "approved", {
      actor: "human",
      operationKey: "transition:state:approve",
      expectedVersion: task.version,
    });
    assert.equal(first.task.status, "approved");
    assert.equal(duplicate.idempotent, true);
    assert.equal(duplicate.task.version, first.task.version);
    assert.throws(
      () =>
        store.transitionTask(task.id, "done", {
          actor: "human",
          operationKey: "transition:state:illegal",
        }),
      (error) => error.code === "illegal_transition",
    );
  } finally {
    store.close();
  }
});

test("optimistic concurrency rejects stale edits and dependency cycles", () => {
  const { store } = setup();
  try {
    const first = createTask(store, {}, "first");
    const second = createTask(
      store,
      { dependencyIds: [first.id], scopes: ["src/second"] },
      "second",
    );
    const updated = store.updateTask(
      {
        taskId: first.id,
        expectedVersion: first.version,
        title: first.title,
        description: first.description,
        estimateMinutes: first.estimate_minutes,
        priority: first.priority,
        targetProjectId: first.target_project_id,
        criteria: first.criteria.map(({ text }) => text),
        scopes: first.scope,
        dependencyIds: [],
      },
      { operationKey: "update:first" },
    );
    assert.equal(updated.task.version, first.version + 1);
    assert.throws(
      () =>
        store.updateTask(
          {
            taskId: first.id,
            expectedVersion: first.version,
            title: first.title,
            description: first.description,
            estimateMinutes: 30,
            priority: 2,
            targetProjectId: first.target_project_id,
            criteria: ["Still valid"],
            scopes: ["src/first"],
            dependencyIds: [],
          },
          { operationKey: "update:first:stale" },
        ),
      (error) => error.code === "version_conflict",
    );
    assert.throws(
      () =>
        store.updateTask(
          {
            taskId: first.id,
            expectedVersion: updated.task.version,
            title: first.title,
            description: first.description,
            estimateMinutes: 30,
            priority: 2,
            targetProjectId: first.target_project_id,
            criteria: ["Still valid"],
            scopes: ["src/first"],
            dependencyIds: [second.id],
          },
          { operationKey: "update:first:cycle" },
        ),
      (error) => error.code === "dependency_cycle",
    );
  } finally {
    store.close();
  }
});

test("dispatch planning serializes predicted collisions and honors leases", () => {
  const { store } = setup();
  try {
    const primary = approve(
      store,
      createTask(store, { priority: 5, scopes: ["src/auth"] }, "primary"),
    );
    const collision = approve(
      store,
      createTask(store, { priority: 4, scopes: ["src/auth/login"] }, "collision"),
    );
    const independent = approve(
      store,
      createTask(
        store,
        { priority: 3, targetProjectId: "project-b", scopes: ["src/auth"] },
        "independent",
      ),
    );
    const plan = store.planDispatch();
    assert.deepEqual(
      plan.ready.map(({ taskId }) => taskId),
      [primary.id, independent.id],
    );
    assert.equal(
      plan.waiting.find(({ taskId }) => taskId === collision.id).reason,
      "predicted_scope_collision",
    );

    const prepared = store.prepareDispatch(primary.id, {
      operationKey: "dispatch:primary:prepare",
      owner: "manager-1",
    });
    const duplicate = store.prepareDispatch(primary.id, {
      operationKey: "dispatch:primary:prepare",
      owner: "manager-1",
    });
    assert.equal(prepared.task.status, "dispatching");
    assert.equal(duplicate.idempotent, true);
    assert.throws(
      () =>
        store.recordDispatch(
          {
            taskId: primary.id,
            sessionId: "session-primary",
            projectId: "project-a",
            owner: "manager-2",
            devModel: "gpt-5.4",
            intentId: prepared.intent.id,
            correlationKey: prepared.intent.correlationKey,
          },
          { operationKey: "dispatch:primary:wrong-owner" },
        ),
      (error) => error.code === "dispatch_owner_mismatch",
    );
  } finally {
    store.close();
  }
});

test("criterion amendments require explicit human acceptance or rejection", () => {
  const { store } = setup();
  try {
    let task = approve(store, createTask(store, {}, "amend"));
    task = dispatch(store, task, "amend");
    const originalCriterion = task.criteria[0];
    const proposal = store.proposeAmendment(
      {
        taskId: task.id,
        criterionId: originalCriterion.id,
        proposedText: "Behavior works on Windows and Linux",
        rationale: "The implementation is cross-platform.",
      },
      { operationKey: "amend:propose" },
    );
    assert.equal(proposal.task.status, "needs_human");
    assert.equal(proposal.task.criteria[0].text, originalCriterion.text);

    const accepted = store.decideAmendment(proposal.amendmentId, "accepted", {
      operationKey: "amend:accept",
      expectedVersion: proposal.task.version,
    });
    assert.equal(accepted.task.status, "in_progress");
    assert.equal(
      accepted.task.criteria[0].text,
      "Behavior works on Windows and Linux",
    );
  } finally {
    store.close();
  }
});

test("two failed manager reviews escalate to needs_human", () => {
  const { store } = setup();
  try {
    let task = approve(store, createTask(store, {}, "review-cap"));
    task = dispatch(store, task, "review-cap");
    task = store.recordSessionUpdate(
      {
        sessionId: "session-review-cap",
        status: "ready_for_review",
        prUrl: "https://github.com/example/a/pull/1",
        prNumber: 1,
        lastMessage: "Tests pass.",
      },
      { operationKey: "review-cap:handoff:1" },
    ).task;
    const results = task.criteria.map((criterion) => ({
      criterionId: criterion.id,
      status: "fail",
      evidence: "Required evidence is missing.",
    }));
    const first = store.submitReview(
      {
        taskId: task.id,
        reviewerModel: "claude-sonnet-4.6",
        verdict: "fail",
        results,
        uncertainties: ["No direct integration test."],
      },
      { operationKey: "review-cap:round:1" },
    );
    assert.equal(first.task.status, "dev_fixing");
    const feedback = store.claimFeedback(
      { owner: "manager-review-cap", taskId: task.id },
      { operationKey: "review-cap:feedback:claim" },
    );
    store.acknowledgeFeedback(
      feedback.feedback.id,
      { owner: "manager-review-cap", receipt: "message:review-cap-round-1" },
      { operationKey: "review-cap:feedback:ack" },
    );
    task = store.recordSessionUpdate(
      {
        sessionId: "session-review-cap",
        status: "ready_for_review",
        handoffGeneration: first.task.remediation_generation,
        lastMessage: "Fix attempted.",
      },
      { operationKey: "review-cap:handoff:2" },
    ).task;
    const second = store.submitReview(
      {
        taskId: task.id,
        reviewerModel: "claude-sonnet-4.6",
        verdict: "fail",
        results,
        uncertainties: [],
      },
      { operationKey: "review-cap:round:2" },
    );
    assert.equal(second.review.confidence, "Low");
    assert.equal(second.task.status, "needs_human");
    assert.equal(second.task.resume_status, "manager_review");
  } finally {
    store.close();
  }
});

test("review model must differ from the persisted developer model", () => {
  const { store } = setup();
  try {
    let task = approve(store, createTask(store, {}, "model"));
    task = dispatch(store, task, "model");
    task = store.recordSessionUpdate(
      { sessionId: "session-model", status: "ready_for_review" },
      { operationKey: "model:handoff" },
    ).task;
    assert.throws(
      () =>
        store.submitReview(
          {
            taskId: task.id,
            reviewerModel: "gpt-5.4",
            verdict: "pass",
            results: task.criteria.map((criterion) => ({
              criterionId: criterion.id,
              status: "pass",
              evidence: "Direct evidence.",
            })),
            uncertainties: [],
          },
          { operationKey: "model:review" },
        ),
      (error) => error.code === "review_model_not_independent",
    );
  } finally {
    store.close();
  }
});

test("glob scopes honor path boundaries and PR URLs require HTTPS", () => {
  assert.equal(scopesOverlap(["src/**"], ["src/auth"]), true);
  assert.equal(scopesOverlap(["src/**"], ["src-admin"]), false);
  const { store } = setup();
  try {
    let task = approve(store, createTask(store, {}, "url"));
    task = dispatch(store, task, "url");
    assert.throws(
      () =>
        store.recordSessionUpdate(
          {
            sessionId: "session-url",
            status: "ready_for_review",
            prUrl: "javascript:alert(1)",
          },
          { operationKey: "url:unsafe" },
        ),
      (error) => error.code === "invalid_input",
    );
  } finally {
    store.close();
  }
});

test("terminal dependency blocks approved dependent and supports audited removal", () => {
  const { store } = setup();
  try {
    const dependency = createTask(store, {}, "dependency-terminal");
    let dependent = createTask(
      store,
      {
        dependencyIds: [dependency.id],
        scopes: ["src/dependent-terminal"],
      },
      "dependent-terminal",
    );
    dependent = approve(store, dependent);
    assert.equal(
      store.planDispatch().waiting.find(({ taskId }) => taskId === dependent.id)
        .reason,
      "dependencies",
    );
    const cancelled = store.transitionTask(dependency.id, "cancelled", {
      actor: "human",
      operationKey: "dependency-terminal:cancel",
      expectedVersion: dependency.version,
      reason: "Dependency is no longer required.",
    });

    assert.equal(cancelled.task.status, "cancelled");
    dependent = store.getTask(dependent.id);
    assert.equal(dependent.status, "blocked");
    assert.equal(dependent.resume_status, "approved");
    assert.equal(dependent.attention_reason, "dependency_failed");
    assert.equal(
      dependent.dependencies.find(({ id }) => id === dependency.id).status,
      "cancelled",
    );
    assert.equal(
      store
        .getSnapshot({ taskId: dependent.id, auditLimit: 20 })
        .events.some((event) => event.type === "task.dependency_failed"),
      true,
    );
    assert.throws(
      () =>
        store.retryTask(dependent.id, {
          operationKey: "dependency-terminal:blind-retry",
          expectedVersion: dependent.version,
        }),
      (error) => error.code === "human_override_required",
    );
    const recovered = store.removeFailedDependency(
      dependent.id,
      dependency.id,
      {
        operationKey: "dependency-terminal:remove",
        expectedVersion: dependent.version,
      },
    );
    assert.equal(recovered.task.status, "approved");
    assert.equal(recovered.task.dependencies.length, 0);
    assert.equal(
      store.planDispatch().ready.some(
        ({ taskId }) => taskId === dependent.id,
      ),
      true,
    );
    assert.equal(
      store
        .getSnapshot({ taskId: dependent.id, auditLimit: 20 })
        .events.some(
          (event) =>
            event.type === "task.transitioned" &&
            event.payload.reason === "failed_dependency_removed",
        ),
      true,
    );
  } finally {
    store.close();
  }
});

test("approval immediately blocks task whose dependency already failed", () => {
  const { store } = setup();
  try {
    const dependency = createTask(store, {}, "dependency-failed-first");
    let dependent = createTask(
      store,
      {
        dependencyIds: [dependency.id],
        scopes: ["src/dependent-approved-later"],
      },
      "dependent-approved-later",
    );
    store.transitionTask(dependency.id, "denied", {
      actor: "human",
      operationKey: "dependency-failed-first:deny",
      expectedVersion: dependency.version,
      reason: "Dependency proposal was rejected.",
    });
    dependent = approve(store, dependent);
    assert.equal(dependent.status, "blocked");
    assert.equal(dependent.resume_status, "approved");
    assert.equal(dependent.attention_reason, "dependency_failed");
    assert.equal(
      store.planDispatch().ready.some(({ taskId }) => taskId === dependent.id),
      false,
    );
    assert.throws(
      () =>
        store.retryTask(dependent.id, {
          operationKey: "dependency-failed-first:retry",
          expectedVersion: dependent.version,
        }),
      (error) =>
        error.code === "human_override_required" &&
        /Remove each denied or cancelled dependency/.test(error.message),
    );
    const recovered = store.removeFailedDependency(
      dependent.id,
      dependency.id,
      {
        operationKey: "dependency-failed-first:remove",
        expectedVersion: dependent.version,
      },
    );
    assert.equal(recovered.task.status, "approved");
    assert.equal(recovered.task.dependencies.length, 0);
    assert.equal(
      store.planDispatch().ready.some(({ taskId }) => taskId === dependent.id),
      true,
    );
  } finally {
    store.close();
  }
});
