import assert from "node:assert/strict";
import { test } from "node:test";
import { AgentOSStore } from "../src/store.mjs";

function setup() {
  let time = Date.parse("2026-06-01T00:00:00.000Z");
  const store = new AgentOSStore({ dbPath: ":memory:", clock: () => time });
  store.syncProjects(
    [{ id: "project-a", name: "Project A", repo: "example/a" }],
    { operationKey: "improvements:projects" },
  );
  return {
    store,
    tick(minutes = 1) {
      time += minutes * 60_000;
    },
  };
}

function createTask(store, suffix, overrides = {}) {
  return store.createTask(
    {
      id: `task-${suffix}`,
      title: `Task ${suffix}`,
      description: "Exercise durable retrospective evidence.",
      estimateMinutes: 60,
      priority: 3,
      targetProjectId: "project-a",
      criteria: ["Recurring behavior works"],
      scopes: [`src/${suffix}`],
      dependencyIds: [],
      ...overrides,
    },
    { operationKey: `improvements:create:${suffix}` },
  ).task;
}

function approve(store, task, suffix) {
  return store.transitionTask(task.id, "approved", {
    actor: "human",
    operationKey: `improvements:approve:${suffix}`,
    expectedVersion: task.version,
  }).task;
}

function dispatch(store, task, suffix) {
  const owner = `improvements-manager:${suffix}`;
  const prepared = store.prepareDispatch(task.id, {
    operationKey: `improvements:prepare:${suffix}`,
    owner,
  });
  return store.recordDispatch(
    {
      taskId: task.id,
      sessionId: `improvements-session-${suffix}`,
      projectId: task.target_project_id,
      owner,
      devModel: "gpt-5.6-sol",
      intentId: prepared.intent.id,
      correlationKey: prepared.intent.correlationKey,
    },
    { operationKey: `improvements:record:${suffix}` },
  ).task;
}

function handoff(store, task, suffix) {
  return store.recordSessionUpdate(
    {
      sessionId: `improvements-session-${suffix}`,
      status: "ready_for_review",
      branch: `improvements/${suffix}`,
      prUrl: `https://github.com/example/a/pull/${suffix.length + 10}`,
      prNumber: suffix.length + 10,
      lastMessage: "Retrospective fixture handoff.",
    },
    { operationKey: `improvements:handoff:${suffix}` },
  ).task;
}

function review(store, task, suffix, status, evidence, uncertainties = []) {
  return store.submitReview(
    {
      taskId: task.id,
      reviewerModel: "claude-opus-4.8",
      verdict: status === "fail" ? "fail" : "pass",
      results: task.criteria.map((criterion) => ({
        criterionId: criterion.id,
        status,
        evidence,
      })),
      uncertainties,
    },
    { operationKey: `improvements:review:${suffix}` },
  ).task;
}

function completeTask(context, task, suffix) {
  let current = approve(context.store, task, suffix);
  context.tick(15);
  current = dispatch(context.store, current, suffix);
  context.tick(90);
  current = handoff(context.store, current, suffix);
  current = review(
    context.store,
    current,
    suffix,
    "pass",
    "Direct durable evidence passed.",
  );
  current = context.store.transitionTask(current.id, "merging", {
    actor: "human",
    operationKey: `improvements:merge-approve:${suffix}`,
    expectedVersion: current.version,
  }).task;
  context.tick(15);
  return context.store.completeMerge(
    { taskId: current.id, mergeRef: `merge-${suffix}` },
    { operationKey: `improvements:merge:${suffix}` },
  ).task;
}

function seedSignals(context) {
  for (const suffix of ["failure-a", "failure-b"]) {
    let task = approve(
      context.store,
      createTask(context.store, suffix),
      suffix,
    );
    task = dispatch(context.store, task, suffix);
    task = handoff(context.store, task, suffix);
    review(
      context.store,
      task,
      suffix,
      "fail",
      "Missing boundary validation",
      ["Boundary evidence was not supplied"],
    );
  }
  let blocked = approve(
    context.store,
    createTask(context.store, "blocked"),
    "blocked",
  );
  blocked = context.store.transitionTask(blocked.id, "blocked", {
    actor: "manager",
    operationKey: "improvements:block:fixture",
    expectedVersion: blocked.version,
    reason: "repeated_dispatch_failure",
  }).task;
  assert.equal(blocked.status, "blocked");
  completeTask(
    context,
    createTask(context.store, "estimate", { estimateMinutes: 30 }),
    "estimate",
  );
  context.store.appendEvent({
    taskId: "task-estimate",
    type: "scope.collision_detected",
    actor: "manager",
    payload: {
      scopeCollision: true,
      files: ["src/shared/config.mjs"],
      predictedOverlap: false,
    },
  });
}

test("durable signals are deterministic and cite concrete event IDs", () => {
  const context = setup();
  try {
    seedSignals(context);
    const first = context.store.extractImprovementSignals();
    const second = context.store.extractImprovementSignals();
    assert.deepEqual(second, first);
    assert.equal(first.criterionFailures[0].failures, 2);
    assert.equal(
      first.remediationClusters.some((cluster) => cluster.count === 2),
      true,
    );
    assert.equal(first.scopeCollisions.length, 1);
    assert.equal(first.estimateDrift.length, 1);
    assert.equal(first.staleBlockedHotspots.length, 1);
    for (const signal of [
      ...first.criterionFailures,
      ...first.remediationClusters,
      ...first.scopeCollisions,
      ...first.estimateDrift,
      ...first.staleBlockedHotspots,
    ]) {
      assert.equal(signal.eventIds.length > 0, true);
      assert.equal(signal.eventIds.every(Number.isInteger), true);
    }
  } finally {
    context.store.close();
  }
});

test("retrospective proposals are capped, idempotent, and human governed", () => {
  const context = setup();
  try {
    seedSignals(context);
    const first = context.store.runImprovementRetrospective({
      targetProjectId: "project-a",
      minimumOccurrences: 1,
      maxProposals: 3,
      measureAfterTasks: 1,
    });
    const duplicate = context.store.runImprovementRetrospective({
      targetProjectId: "project-a",
      minimumOccurrences: 1,
      maxProposals: 3,
      measureAfterTasks: 1,
    });
    assert.match(
      first.operationKey,
      /^manager:global:improvement:[a-f0-9]{24}$/,
    );
    assert.equal(first.proposals.length, 3);
    assert.equal(duplicate.idempotent, true);
    assert.equal(context.store.getSnapshot().improvements.length, 3);
    assert.equal(
      first.proposals.every(
        (proposal) => proposal.evidence_event_ids.length > 0,
      ),
      true,
    );
    assert.throws(
      () =>
        context.store.runImprovementRetrospective({
          targetProjectId: "missing-project",
          minimumOccurrences: 1,
        }),
      (error) => error.code === "project_not_found",
    );
    context.store.syncProjects(
      [
        { id: "project-a", name: "Project A", repo: "example/a" },
        { id: "project-b", name: "Project B", repo: "example/b" },
      ],
      { operationKey: "improvements:projects:add-b" },
    );
    const otherProject = context.store.runImprovementRetrospective({
      targetProjectId: "project-b",
      minimumOccurrences: 1,
      maxProposals: 1,
      measureAfterTasks: 1,
    });
    assert.equal(otherProject.idempotent, false);
    assert.equal(otherProject.proposals[0].target_project_id, "project-b");

    const accepted = context.store.acceptImprovement(first.proposals[0].id, {
      actor: "human",
      operationKey: "improvements:accept:first",
      expectedVersion: first.proposals[0].version,
    });
    assert.equal(accepted.proposal.status, "accepted");
    assert.equal(accepted.task.status, "suggested");
    assert.deepEqual(accepted.task.scope, [accepted.proposal.target]);
    assert.equal(
      accepted.task.metadata.improvementProposalId,
      accepted.proposal.id,
    );
    assert.equal(accepted.proposal.baseline_metric.acceptedAt != null, true);
    assert.throws(
      () =>
        context.store.acceptImprovement(first.proposals[0].id, {
          actor: "human",
          operationKey: "improvements:accept:stale",
          expectedVersion: first.proposals[0].version,
        }),
      (error) => error.code === "improvement_transition_not_allowed",
    );

    const beforeRejectTaskCount = context.store.getSnapshot().tasks.length;
    const rejected = context.store.rejectImprovement(
      first.proposals[1].id,
      "The evidence does not justify changing policy.",
      {
        actor: "human",
        operationKey: "improvements:reject:second",
        expectedVersion: first.proposals[1].version,
      },
    );
    assert.equal(rejected.proposal.status, "rejected");
    assert.equal(rejected.proposal.accepted_task_id, null);
    assert.equal(
      context.store.getSnapshot().tasks.length,
      beforeRejectTaskCount,
    );

    completeTask(context, accepted.task, "accepted-improvement");
    const reconciled = context.store.reconcileImprovementOutcomes();
    const applied = context.store.getImprovementProposal(accepted.proposal.id);
    assert.equal(reconciled.appliedProposalIds.includes(applied.id), true);
    assert.equal(applied.status, "applied");
    assert.equal(applied.measurement.conclusive, true);
    assert.equal(typeof applied.measurement.improved, "boolean");
    assert.equal(applied.measurement.evidenceEventIds.length > 0, true);
  } finally {
    context.store.close();
  }
});

test("proposal evidence is capped without losing aggregate signal counts", () => {
  const context = setup();
  try {
    for (let index = 0; index < 101; index += 1) {
      context.store.appendEvent({
        type: "scope.collision_detected",
        actor: "manager",
        payload: {
          scopeCollision: true,
          files: ["src/shared.mjs"],
          occurrence: index,
        },
      });
    }
    const result = context.store.runImprovementRetrospective({
      targetProjectId: "project-a",
      minimumOccurrences: 1,
      maxProposals: 1,
    });
    assert.equal(result.proposals[0].evidence_event_ids.length, 100);
    assert.match(result.proposals[0].rationale, /101 PR-time scope collisions/);
  } finally {
    context.store.close();
  }
});

test("frequency measurements compare normalized rates across equal task windows", () => {
  const context = setup();
  try {
    const baselineTask = createTask(context.store, "rate-baseline");
    context.store.appendEvent({
      taskId: baselineTask.id,
      type: "scope.collision_detected",
      actor: "manager",
      payload: { scopeCollision: true, files: ["src/rate-shared.mjs"] },
    });
    const retrospective = context.store.runImprovementRetrospective({
      targetProjectId: "project-a",
      minimumOccurrences: 1,
      maxProposals: 1,
      measureAfterTasks: 1,
    });
    const accepted = context.store.acceptImprovement(
      retrospective.proposals[0].id,
      {
        operationKey: "improvements:rate:accept",
        expectedVersion: retrospective.proposals[0].version,
      },
    );
    completeTask(context, accepted.task, "rate-accepted");
    context.store.appendEvent({
      taskId: accepted.task.id,
      type: "scope.collision_detected",
      actor: "manager",
      payload: { scopeCollision: true, files: ["src/rate-shared.mjs"] },
    });
    context.store.reconcileImprovementOutcomes();
    const measured = context.store.getImprovementProposal(
      accepted.proposal.id,
    );
    assert.equal(measured.baseline_metric.value, 1);
    assert.equal(measured.measurement.value, 1);
    assert.equal(measured.measurement.improved, false);
  } finally {
    context.store.close();
  }
});

test("cancelled and denied governed tasks reject accepted proposals after cached no-op reconciliation", () => {
  for (const terminalStatus of ["cancelled", "denied"]) {
    const context = setup();
    try {
      const evidenceTask = createTask(
        context.store,
        `outcome-${terminalStatus}`,
      );
      context.store.appendEvent({
        taskId: evidenceTask.id,
        type: "scope.collision_detected",
        actor: "manager",
        payload: {
          scopeCollision: true,
          files: [`src/outcome-${terminalStatus}.mjs`],
        },
      });
      const retrospective = context.store.runImprovementRetrospective({
        targetProjectId: "project-a",
        minimumOccurrences: 1,
        maxProposals: 1,
      });
      const accepted = context.store.acceptImprovement(
        retrospective.proposals[0].id,
        {
          operationKey: `improvements:outcome:${terminalStatus}:accept`,
          expectedVersion: retrospective.proposals[0].version,
        },
      );
      const pendingReconcile = context.store.reconcileImprovementOutcomes();
      assert.equal(pendingReconcile.idempotent, false);
      assert.equal(
        context.store.getImprovementProposal(accepted.proposal.id).status,
        "accepted",
      );

      context.store.transitionTask(accepted.task.id, terminalStatus, {
        actor: "human",
        operationKey: `improvements:outcome:${terminalStatus}:task`,
        expectedVersion: accepted.task.version,
        reason: `fixture_${terminalStatus}`,
      });
      const terminalReconcile = context.store.reconcileImprovementOutcomes();
      assert.deepEqual(terminalReconcile.rejectedProposalIds, [
        accepted.proposal.id,
      ]);
      assert.equal(
        context.store.getImprovementProposal(accepted.proposal.id).status,
        "rejected",
      );

      const repeated = context.store.reconcileImprovementOutcomes();
      assert.deepEqual(repeated.rejectedProposalIds, []);
      assert.equal(
        context.store.getImprovementProposal(accepted.proposal.id).status,
        "rejected",
      );
    } finally {
      context.store.close();
    }
  }
});
