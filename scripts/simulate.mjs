import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentOSStore } from "../src/store.mjs";

const directory = mkdtempSync(join(tmpdir(), "agent-os-simulation-"));
const store = new AgentOSStore({ dbPath: join(directory, "state.sqlite") });

function create(input, key) {
  return store.createTask(input, { actor: "manager", operationKey: key }).task;
}

function approve(task, key) {
  return store.transitionTask(task.id, "approved", {
    actor: "human",
    operationKey: key,
    expectedVersion: task.version,
  }).task;
}

function complete(task, suffix) {
  const owner = `simulation-manager:${suffix}`;
  const prepared = store.prepareDispatch(task.id, {
    actor: "manager",
    operationKey: `simulation:${suffix}:prepare`,
    owner,
  });
  let current = store.recordDispatch(
    {
      taskId: task.id,
      sessionId: `simulation-session-${suffix}`,
      projectId: task.target_project_id,
      owner,
      devModel: "gpt-5.6-sol",
      intentId: prepared.intent.id,
      correlationKey: prepared.intent.correlationKey,
    },
    { operationKey: `simulation:${suffix}:record` },
  ).task;
  assert.match(prepared.kickoffPrompt, /Success criteria:/);
  current = store.recordSessionUpdate(
    {
      sessionId: `simulation-session-${suffix}`,
      status: "ready_for_review",
      branch: `simulation/${suffix}`,
      prUrl: `https://github.com/example/${suffix}/pull/1`,
      prNumber: 1,
      lastMessage: "Deterministic simulation: checks passed.",
    },
    { operationKey: `simulation:${suffix}:handoff` },
  ).task;
  current = store.submitReview(
    {
      taskId: task.id,
      reviewerModel: "claude-opus-4.8",
      verdict: "pass",
      results: current.criteria.map((criterion) => ({
        criterionId: criterion.id,
        status: "pass",
        evidence: "Simulation supplied direct criterion and test evidence.",
      })),
      uncertainties: [],
    },
    { operationKey: `simulation:${suffix}:review` },
  ).task;
  current = store.transitionTask(current.id, "merging", {
    actor: "human",
    operationKey: `simulation:${suffix}:approve-merge`,
    expectedVersion: current.version,
  }).task;
  return store.completeMerge(
    { taskId: current.id, mergeRef: `simulation-merge-${suffix}` },
    { operationKey: `simulation:${suffix}:merge` },
  ).task;
}

try {
  store.syncProjects(
    [
      { id: "web", name: "Web app", repo: "example/web" },
      { id: "api", name: "API", repo: "example/api" },
    ],
    { operationKey: "simulation:projects" },
  );

  let web = create(
    {
      id: "task-web",
      title: "Add account settings UI",
      description: "Implement account settings with tests.",
      estimateMinutes: 90,
      priority: 5,
      targetProjectId: "web",
      criteria: ["Settings save", "UI tests pass"],
      scopes: ["src/settings"],
      dependencyIds: [],
    },
    "simulation:create:web",
  );
  let api = create(
    {
      id: "task-api",
      title: "Add account settings API",
      description: "Implement settings persistence with tests.",
      estimateMinutes: 120,
      priority: 5,
      targetProjectId: "api",
      criteria: ["Endpoint validates input", "API tests pass"],
      scopes: ["src/accounts"],
      dependencyIds: [],
    },
    "simulation:create:api",
  );
  let followUp = create(
    {
      id: "task-api-follow-up",
      title: "Add settings audit event",
      description: "Emit a durable event after a settings update.",
      estimateMinutes: 45,
      priority: 4,
      targetProjectId: "api",
      criteria: ["Event emitted once", "Event tests pass"],
      scopes: ["src/accounts/events"],
      dependencyIds: [api.id],
    },
    "simulation:create:follow-up",
  );
  web = approve(web, "simulation:approve:web");
  api = approve(api, "simulation:approve:api");
  followUp = approve(followUp, "simulation:approve:follow-up");

  const firstPlan = store.planDispatch();
  assert.deepEqual(
    new Set(firstPlan.ready.map(({ taskId }) => taskId)),
    new Set([web.id, api.id]),
  );
  assert.equal(
    firstPlan.waiting.find(({ taskId }) => taskId === followUp.id).reason,
    "dependencies",
  );

  web = complete(web, "web");
  api = complete(api, "api");
  assert.equal(web.status, "done");
  assert.equal(api.status, "done");

  const secondPlan = store.planDispatch();
  assert.deepEqual(secondPlan.ready.map(({ taskId }) => taskId), [followUp.id]);
  followUp = complete(store.getTask(followUp.id), "follow-up");
  assert.equal(followUp.status, "done");

  const snapshot = store.getSnapshot({ auditLimit: 1_000 });
  assert.equal(snapshot.projects.length, 2);
  assert.equal(snapshot.tasks.every((task) => task.status === "done"), true);
  assert.equal(snapshot.events.length > 20, true);
  store.appendEvent({
    taskId: web.id,
    type: "scope.collision_detected",
    actor: "manager",
    payload: {
      scopeCollision: true,
      files: ["src/settings/shared.mjs"],
      predictedOverlap: false,
    },
  });
  const retrospective = store.runImprovementRetrospective({
    targetProjectId: "web",
    minimumOccurrences: 1,
    maxProposals: 3,
    measureAfterTasks: 2,
  });
  const repeatedRetrospective = store.runImprovementRetrospective({
    targetProjectId: "web",
    minimumOccurrences: 1,
    maxProposals: 3,
    measureAfterTasks: 2,
  });
  assert.equal(retrospective.proposals.length > 0, true);
  assert.equal(repeatedRetrospective.idempotent, true);
  const accepted = store.acceptImprovement(retrospective.proposals[0].id, {
    actor: "human",
    operationKey: "simulation:improvement:accept",
    expectedVersion: retrospective.proposals[0].version,
  });
  assert.equal(accepted.task.status, "suggested");
  if (retrospective.proposals[1]) {
    const rejected = store.rejectImprovement(
      retrospective.proposals[1].id,
      "Simulation exercises the explicit rejection boundary.",
      {
        actor: "human",
        operationKey: "simulation:improvement:reject",
        expectedVersion: retrospective.proposals[1].version,
      },
    );
    assert.equal(rejected.proposal.status, "rejected");
  }
  const finalSnapshot = store.getSnapshot({ auditLimit: 1_000 });
  process.stdout.write(
    `${JSON.stringify({
      projects: finalSnapshot.projects.length,
      tasks: finalSnapshot.tasks.length,
      completed: finalSnapshot.tasks.filter((task) => task.status === "done").length,
      initialConcurrentDispatches: firstPlan.ready.length,
      dependencyReleased: secondPlan.ready[0].taskId,
      improvementProposals: finalSnapshot.improvements.length,
      governedImprovementTask: accepted.task.id,
      auditEvents: finalSnapshot.events.length,
    })}\n`,
  );
} finally {
  store.close();
  rmSync(directory, { recursive: true, force: true });
}
