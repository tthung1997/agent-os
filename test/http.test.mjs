import assert from "node:assert/strict";
import { request } from "node:http";
import { resolve } from "node:path";
import { test } from "node:test";
import { startDashboardServer } from "../src/dashboard-server.mjs";
import { AgentOSStore } from "../src/store.mjs";

function createStore() {
  const store = new AgentOSStore({ dbPath: ":memory:" });
  store.syncProjects(
    [{ id: "project-a", name: "Project A", repo: "example/a" }],
    { operationKey: "http:projects" },
  );
  return store;
}

function requestWithHost(url, host, headers = {}) {
  return new Promise((resolvePromise, reject) => {
    const target = new URL(url);
    const outgoing = request(
      {
        hostname: target.hostname,
        port: target.port,
        path: `${target.pathname}${target.search}`,
        method: "GET",
        headers: { ...headers, Host: host },
      },
      (response) => {
        const chunks = [];
        response.on("data", (chunk) => chunks.push(chunk));
        response.on("end", () =>
          resolvePromise({
            status: response.statusCode,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    outgoing.on("error", reject);
    outgoing.end();
  });
}

test("dashboard API enforces token, origin, validation, persistence, and wake-up", async () => {
  const store = createStore();
  const wakes = [];
  const dashboard = await startDashboardServer({
    store,
    instanceId: "test-instance",
    token: "test-token",
    assetDirectory: resolve(".github", "extensions", "agent-os-dashboard"),
    onWake: async (event) => wakes.push(event),
    onMutation: () => {},
  });
  try {
    const foreignHost = await requestWithHost(
      dashboard.url,
      "attacker.example",
    );
    assert.equal(foreignHost.status, 421);
    const rejected = JSON.parse(foreignHost.body);
    assert.equal(rejected.error.code, "host_rejected");

    const validIpHost = await fetch(`${dashboard.url}`);
    assert.equal(validIpHost.status, 200);
    const loopbackPort = new URL(dashboard.url).port;
    const validLocalhost = await requestWithHost(
      `${dashboard.url}api/state`,
      `localhost:${loopbackPort}`,
      {
        "X-Agent-OS-Token": "test-token",
      },
    );
    assert.equal(validLocalhost.status, 200);

    const theme = await fetch(`${dashboard.url}api/actions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Agent-OS-Token": "test-token",
        Origin: dashboard.url.slice(0, -1),
      },
      body: JSON.stringify({
        action: "set_theme",
        operationKey: "http:set-theme:dark",
        input: { theme: "dark" },
      }),
    });
    assert.equal(theme.status, 200);
    assert.equal(store.getSnapshot().preferences.theme, "dark");
    assert.equal(wakes.length, 0);
    const themedHtml = await fetch(dashboard.url);
    assert.match(await themedHtml.text(), /data-aos-theme="dark"/);

    const split = await fetch(`${dashboard.url}api/actions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Agent-OS-Token": "test-token",
        Origin: dashboard.url.slice(0, -1),
      },
      body: JSON.stringify({
        action: "set_split",
        operationKey: "http:set-split:64",
        input: { splitPercent: 64 },
      }),
    });
    assert.equal(split.status, 200);
    assert.equal(store.getSnapshot().preferences.splitPercent, 64);
    assert.equal(wakes.length, 0);
    const splitHtml = await fetch(dashboard.url);
    assert.match(
      await splitHtml.text(),
      /meta name="agent-os-split" content="64"/,
    );

    const unauthorized = await fetch(`${dashboard.url}api/state`);
    assert.equal(unauthorized.status, 401);

    const badOrigin = await fetch(`${dashboard.url}api/actions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Agent-OS-Token": "test-token",
        Origin: "http://evil.invalid",
      },
      body: JSON.stringify({
        action: "refresh_projects",
        operationKey: "http:bad-origin",
      }),
    });
    assert.equal(badOrigin.status, 403);

    const created = await fetch(`${dashboard.url}api/actions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Agent-OS-Token": "test-token",
        Origin: dashboard.url.slice(0, -1),
      },
      body: JSON.stringify({
        action: "create_task",
        operationKey: "http:create:task",
        input: {
          title: "HTTP task",
          description: "Exercise the loopback API.",
          estimateMinutes: 30,
          priority: 4,
          targetProjectId: "project-a",
          criteria: ["Mutation persists"],
          scopes: ["src/http"],
          dependencyIds: [],
        },
      }),
    });
    assert.equal(created.status, 200);
    const body = await created.json();
    assert.equal(body.task.status, "suggested");
    assert.equal(store.getSnapshot().tasks.length, 1);
    assert.equal(wakes.length, 1);
    assert.equal(wakes[0].action, "create_task");

    for (const file of ["src/shared-a.mjs", "src/shared-b.mjs"]) {
      store.appendEvent({
        taskId: body.task.id,
        type: "scope.collision_detected",
        actor: "manager",
        payload: { scopeCollision: true, files: [file] },
      });
    }
    const retrospective = store.runImprovementRetrospective({
      targetProjectId: "project-a",
      minimumOccurrences: 1,
      maxProposals: 2,
    });
    const [acceptedProposal, rejectedProposal] = retrospective.proposals;
    const accepted = await fetch(`${dashboard.url}api/actions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Agent-OS-Token": "test-token",
        Origin: dashboard.url.slice(0, -1),
      },
      body: JSON.stringify({
        action: "accept_improvement",
        operationKey: "http:accept:improvement",
        input: {
          proposalId: acceptedProposal.id,
          expectedVersion: acceptedProposal.version,
        },
      }),
    });
    assert.equal(accepted.status, 200);
    const acceptedBody = await accepted.json();
    assert.equal(acceptedBody.proposal.status, "accepted");
    assert.equal(acceptedBody.task.status, "suggested");
    assert.equal(wakes.at(-1).action, "accept_improvement");

    const improvementRejectResponse = await fetch(`${dashboard.url}api/actions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Agent-OS-Token": "test-token",
        Origin: dashboard.url.slice(0, -1),
      },
      body: JSON.stringify({
        action: "reject_improvement",
        operationKey: "http:reject:improvement",
        input: {
          proposalId: rejectedProposal.id,
          expectedVersion: rejectedProposal.version,
          reason: "Not enough durable impact.",
        },
      }),
    });
    assert.equal(improvementRejectResponse.status, 200);
    assert.equal(
      (await improvementRejectResponse.json()).proposal.status,
      "rejected",
    );
    assert.equal(wakes.at(-1).action, "reject_improvement");

    const invalidJson = await fetch(`${dashboard.url}api/actions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Agent-OS-Token": "test-token",
        Origin: dashboard.url.slice(0, -1),
      },
      body: "{",
    });
    assert.equal(invalidJson.status, 400);
  } finally {
    await dashboard.close();
    store.close();
  }
});

test("a failed Manager wake reports persistence without rolling back the action", async () => {
  const store = createStore();
  const dashboard = await startDashboardServer({
    store,
    instanceId: "wake-failure",
    token: "test-token",
    assetDirectory: resolve(".github", "extensions", "agent-os-dashboard"),
    onWake: async () => {
      throw new Error("session unavailable");
    },
    onMutation: () => {},
  });
  try {
    const request = {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Agent-OS-Token": "test-token",
        Origin: dashboard.url.slice(0, -1),
      },
      body: JSON.stringify({
        action: "refresh_projects",
        operationKey: "http:wake:failure",
      }),
    };
    const response = await fetch(`${dashboard.url}api/actions`, request);
    assert.equal(response.status, 503);
    const body = await response.json();
    assert.equal(body.error.code, "manager_wake_failed");
    assert.equal(body.error.details.persisted, true);
    assert.equal(
      store
        .getSnapshot()
        .events.some((event) => event.type === "manager.refresh_projects_requested"),
      true,
    );
    const repeated = await fetch(`${dashboard.url}api/actions`, request);
    assert.equal(repeated.status, 503);
    assert.equal(
      store
        .getSnapshot()
        .events.filter(
          (event) => event.type === "manager.refresh_projects_requested",
        ).length,
      1,
    );
  } finally {
    await dashboard.close();
    store.close();
  }
});
