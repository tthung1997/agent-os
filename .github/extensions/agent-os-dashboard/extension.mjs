import { randomBytes } from "node:crypto";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CanvasError,
  createCanvas,
  joinSession,
} from "@github/copilot-sdk/extension";
import {
  dispatchDashboardAction,
  startDashboardServer,
} from "../../../src/dashboard-server.mjs";
import { AgentOSError, AgentOSStore } from "../../../src/store.mjs";

const extensionDirectory = dirname(fileURLToPath(import.meta.url));
const store = new AgentOSStore();
const servers = new Map();
let session;

function asToolResult(value) {
  return {
    textResultForLlm: JSON.stringify(value, null, 2),
    resultType: "success",
  };
}

function publishState() {
  for (const entry of servers.values()) entry.broadcast();
}

async function wakeManager({ action, taskId = null, eventId = null }) {
  await session.send({
    prompt: `[Agent OS event] Dashboard action "${action}" was durably persisted${taskId ? ` for task ${taskId}` : ""}${eventId ? ` as event ${eventId}` : ""}. Act as the Agent OS Manager: read current state with agent_os_get_state, compute legal idempotent next steps, perform only supported platform operations, and record every outcome through Agent OS tools.`,
  });
}

const tools = [
  {
    name: "agent_os_draft_task",
    description:
      "Create a suggested Agent OS task with explicit criteria, estimate, priority, project, scopes, and dependencies for human approval.",
    parameters: {
      type: "object",
      required: [
        "title",
        "description",
        "estimateMinutes",
        "priority",
        "targetProjectId",
        "criteria",
        "scopes",
        "operationKey",
      ],
      properties: {
        title: { type: "string" },
        description: { type: "string" },
        estimateMinutes: { type: "integer", minimum: 1, maximum: 10080 },
        priority: { type: "integer", minimum: 1, maximum: 5 },
        targetProjectId: { type: "string" },
        criteria: {
          type: "array",
          minItems: 1,
          maxItems: 20,
          items: { type: "string" },
        },
        scopes: {
          type: "array",
          minItems: 1,
          maxItems: 30,
          items: { type: "string" },
        },
        dependencyIds: {
          type: "array",
          maxItems: 100,
          items: { type: "string" },
        },
        operationKey: { type: "string" },
      },
      additionalProperties: false,
    },
    handler: async (args) => {
      const result = store.createTask(args, {
        actor: "manager",
        operationKey: args.operationKey,
      });
      publishState();
      return asToolResult(result);
    },
  },
  {
    name: "agent_os_get_state",
    description:
      "Read durable Agent OS projects, tasks, criteria, sessions, reviews, improvement proposals, audit events, and dispatch plan.",
    parameters: {
      type: "object",
      properties: {
        taskId: { type: "string" },
        auditLimit: { type: "integer", minimum: 0, maximum: 1000 },
      },
      additionalProperties: false,
    },
    handler: async (args) =>
      asToolResult(
        store.getSnapshot({
          taskId: args.taskId ?? null,
          auditLimit: args.auditLimit ?? 100,
        }),
      ),
  },
  {
    name: "agent_os_propose_improvement",
    description:
      "Mine durable audit/review history, reconcile accepted outcomes, and deterministically suggest a capped evidence-backed set of advisory governance improvements.",
    parameters: {
      type: "object",
      required: ["targetProjectId"],
      properties: {
       targetProjectId: { type: "string" },
       startEventId: { type: "integer", minimum: 1 },
       endEventId: { type: "integer", minimum: 1 },
       minimumOccurrences: { type: "integer", minimum: 1, maximum: 100 },
       maxProposals: { type: "integer", minimum: 1, maximum: 5 },
       measureAfterTasks: { type: "integer", minimum: 1, maximum: 100 },
      },
      additionalProperties: false,
    },
    handler: async (args) => {
      const result = store.runImprovementRetrospective(args);
      publishState();
      return asToolResult(result);
    },
  },
  {
    name: "agent_os_sync_projects",
    description:
      "Persist the project catalog returned by the app list_projects tool. Reusing operationKey is a safe no-op.",
    parameters: {
      type: "object",
      required: ["projects", "operationKey"],
      properties: {
        operationKey: { type: "string" },
        projects: {
          type: "array",
          maxItems: 500,
          items: {
            type: "object",
            required: ["id", "name"],
            properties: {
              id: { type: "string" },
              name: { type: "string" },
              repo: { type: ["string", "null"] },
              defaultBranch: { type: ["string", "null"] },
              metadata: { type: "object" },
            },
            additionalProperties: false,
          },
        },
      },
      additionalProperties: false,
    },
    handler: async (args) => {
      const result = store.syncProjects(args.projects, {
        actor: "manager",
        operationKey: args.operationKey,
      });
      publishState();
      return asToolResult(result);
    },
  },
  {
    name: "agent_os_dispatch_control",
    description:
      "Prepare a correlated dispatch intent, record/reconcile its project session, or persist a verified dispatch failure.",
    parameters: {
      type: "object",
      required: ["mode", "taskId", "operationKey", "owner"],
      properties: {
        mode: {
          type: "string",
          enum: [
            "prepare",
            "create_started",
            "create_heartbeat",
            "negative_check",
            "record",
            "reconcile",
            "late_result",
            "fail",
            "abandon",
          ],
        },
        taskId: { type: "string" },
        operationKey: { type: "string" },
        owner: { type: "string" },
        leaseMs: { type: "integer", minimum: 1000, maximum: 900000 },
        sessionId: { type: "string" },
        projectId: { type: "string" },
        devModel: { type: ["string", "null"] },
        metadata: { type: "object" },
        reason: { type: "string" },
        intentId: { type: "string" },
        correlationKey: { type: "string" },
        negativeSearchReceipt: { type: "string" },
      },
      additionalProperties: false,
    },
    handler: async (args) => {
      let result;
      if (args.mode === "prepare") {
        result = store.prepareDispatch(args.taskId, {
          actor: "manager",
          operationKey: args.operationKey,
          owner: args.owner,
          leaseMs: args.leaseMs ?? 120_000,
        });
      } else if (
        args.mode === "create_started" ||
        args.mode === "create_heartbeat"
      ) {
        result = store.markDispatchCreation(
          {
            taskId: args.taskId,
            intentId: args.intentId,
            correlationKey: args.correlationKey,
            owner: args.owner,
            leaseMs:
              args.leaseMs == null ? undefined : Math.max(args.leaseMs, 30_000),
          },
          {
            heartbeat: args.mode === "create_heartbeat",
            actor: "manager",
            operationKey: args.operationKey,
          },
        );
      } else if (args.mode === "negative_check") {
        result = store.recordNegativeDispatchCheck(
          {
            taskId: args.taskId,
            intentId: args.intentId,
            correlationKey: args.correlationKey,
            receipt: args.negativeSearchReceipt,
          },
          { actor: "manager", operationKey: args.operationKey },
        );
      } else if (
        args.mode === "record" ||
        args.mode === "reconcile" ||
        args.mode === "late_result"
      ) {
        const dispatchInput = {
          taskId: args.taskId,
          sessionId: args.sessionId,
          projectId: args.projectId,
          owner: args.owner,
          devModel: args.devModel,
          metadata: args.metadata,
          intentId: args.intentId,
          correlationKey: args.correlationKey,
        };
        result =
          args.mode === "record"
            ? store.recordDispatch(dispatchInput, {
                actor: "manager",
                operationKey: args.operationKey,
              })
            : args.mode === "reconcile"
              ? store.reconcileDispatch(dispatchInput, {
                  actor: "manager",
                  operationKey: args.operationKey,
                })
              : store.attachLateDispatch(dispatchInput, {
                  actor: "manager",
                  operationKey: args.operationKey,
                });
      } else if (args.mode === "fail") {
        result = store.failDispatch(
          {
            taskId: args.taskId,
            intentId: args.intentId,
            correlationKey: args.correlationKey,
            owner: args.owner,
            reason: args.reason,
          },
          { actor: "manager", operationKey: args.operationKey },
        );
      } else {
        if (!args.negativeSearchReceipt) {
          throw new AgentOSError(
            "invalid_input",
            "negativeSearchReceipt is required for mode: abandon.",
            400,
          );
        }
        result = store.abandonDispatch(
          {
            taskId: args.taskId,
            intentId: args.intentId,
            correlationKey: args.correlationKey,
            owner: args.owner,
            negativeSearchReceipt: args.negativeSearchReceipt,
          },
          { actor: "manager", operationKey: args.operationKey },
        );
      }
      publishState();
      return asToolResult(result);
    },
  },
  {
    name: "agent_os_session_update",
    description:
      "Persist a development session heartbeat, status, branch, message, or PR handoff. ready_for_review advances the task to manager_review.",
    parameters: {
      type: "object",
      required: ["sessionId", "status", "operationKey"],
      properties: {
        sessionId: { type: "string" },
        status: { type: "string" },
        operationKey: { type: "string" },
        branch: { type: ["string", "null"] },
        prUrl: { type: ["string", "null"] },
        prNumber: { type: ["integer", "null"] },
        lastMessage: { type: ["string", "null"] },
        handoffGeneration: { type: ["integer", "null"], minimum: 0 },
        reconciliationOverrideReason: { type: ["string", "null"] },
      },
      additionalProperties: false,
    },
    handler: async (args) => {
      const result = store.recordSessionUpdate(args, {
        actor: "manager",
        operationKey: args.operationKey,
      });
      publishState();
      return asToolResult(result);
    },
  },
  {
    name: "agent_os_feedback_control",
    description:
      "Claim, acknowledge, or release durable remediation and stop feedback for delivery to a development session.",
    parameters: {
      type: "object",
      required: ["mode", "operationKey", "owner"],
      properties: {
        mode: { type: "string", enum: ["claim", "ack", "release"] },
        operationKey: { type: "string" },
        owner: { type: "string" },
        taskId: { type: ["string", "null"] },
        feedbackId: { type: "string" },
        claimMs: { type: "integer", minimum: 1000, maximum: 900000 },
        receipt: { type: "string" },
        reason: { type: "string" },
      },
      additionalProperties: false,
    },
    handler: async (args) => {
      let result;
      if (args.mode === "claim") {
        result = store.claimFeedback(
          {
            owner: args.owner,
            taskId: args.taskId,
            claimMs: args.claimMs ?? 120_000,
          },
          { actor: "manager", operationKey: args.operationKey },
        );
      } else if (args.mode === "ack") {
        result = store.acknowledgeFeedback(
          args.feedbackId,
          { owner: args.owner, receipt: args.receipt },
          { actor: "manager", operationKey: args.operationKey },
        );
      } else {
        result = store.releaseFeedback(
          args.feedbackId,
          { owner: args.owner, reason: args.reason },
          { actor: "manager", operationKey: args.operationKey },
        );
      }
      publishState();
      return asToolResult(result);
    },
  },
  {
    name: "agent_os_review_control",
    description:
      "Persist independent manager review results, a developer criterion amendment proposal, merge completion, or stale scan.",
    parameters: {
      type: "object",
      required: ["mode", "operationKey"],
      properties: {
        mode: {
          type: "string",
          enum: [
            "submit_review",
            "propose_amendment",
            "complete_merge",
            "mark_stale",
            "escalate",
          ],
        },
        operationKey: { type: "string" },
        taskId: { type: "string" },
        reviewerModel: { type: "string" },
        verdict: { type: "string", enum: ["pass", "warn", "fail"] },
        results: { type: "array", items: { type: "object" } },
        uncertainties: { type: "array", items: { type: "string" } },
        criterionId: { type: ["string", "null"] },
        proposedText: { type: "string" },
        rationale: { type: "string" },
        mergeRef: { type: "string" },
        thresholdMs: { type: "integer" },
        reason: { type: "string" },
      },
      additionalProperties: false,
    },
    handler: async (args) => {
      let result;
      if (args.mode === "submit_review") {
        result = store.submitReview(args, {
          actor: "manager",
          operationKey: args.operationKey,
        });
      } else if (args.mode === "propose_amendment") {
        result = store.proposeAmendment(args, {
          actor: "developer",
          operationKey: args.operationKey,
        });
      } else if (args.mode === "complete_merge") {
        result = store.completeMerge(args, {
          actor: "manager",
          operationKey: args.operationKey,
        });
      } else if (args.mode === "mark_stale") {
        result = store.markStale({
          thresholdMs: args.thresholdMs ?? 900_000,
          actor: "manager",
          operationKey: args.operationKey,
        });
      } else {
        result = store.escalateTask(args.taskId, args.reason, {
          actor: "manager",
          operationKey: args.operationKey,
        });
      }
      publishState();
      return asToolResult(result);
    },
  },
];

const canvas = createCanvas({
  id: "agent-os-dashboard",
  displayName: "Agent OS",
  description:
    "Review, approve, dispatch, and recover durable multi-project development tasks.",
  inputSchema: {
    type: "object",
    properties: {
      taskId: { type: "string", minLength: 1, maxLength: 160 },
    },
    additionalProperties: false,
  },
  actions: [
    {
      name: "apply_dashboard_action",
      description:
        "Apply a validated durable dashboard action without browser automation. Human-boundary actions require explicit user confirmation.",
      inputSchema: {
        type: "object",
        required: ["action", "operationKey", "input"],
        properties: {
          action: {
            type: "string",
            enum: [
              "create_task",
              "update_task",
              "approve_task",
              "deny_task",
              "cancel_task",
              "human_approve",
              "human_comment",
              "decide_amendment",
              "accept_improvement",
              "reject_improvement",
              "retry_task",
              "remove_failed_dependency",
              "request_stop",
              "confirm_cancellation",
              "resolve_external_reconciliation",
              "override_review_cap",
              "set_theme",
              "set_split",
              "refresh_projects",
              "restart_manager",
            ],
          },
          operationKey: {
            type: "string",
            minLength: 8,
            maxLength: 160,
          },
          input: {
            type: "object",
          },
        },
        additionalProperties: false,
      },
      handler: async (ctx) => {
        try {
          const result = dispatchDashboardAction(store, ctx.input);
          publishState();
          if (!["set_theme", "set_split"].includes(ctx.input.action)) {
            try {
              await wakeManager({
                action: ctx.input.action,
                taskId: ctx.input.input?.taskId ?? result.task?.id ?? null,
                eventId: result.eventId,
              });
            } catch (error) {
              throw new CanvasError(
                "manager_wake_failed",
                `Action persisted as event ${result.eventId ?? "unknown"}, but Manager wake failed: ${error.message}`,
              );
            }
          }
          return result;
        } catch (error) {
          if (error instanceof CanvasError) throw error;
          throw new CanvasError(
            error.code ?? "dashboard_action_failed",
            error.message,
          );
        }
      },
    },
    {
      name: "refresh",
      description: "Return a fresh durable dashboard summary.",
      inputSchema: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      handler: async () => {
        const snapshot = store.getSnapshot({ auditLimit: 20 });
        return {
          generatedAt: snapshot.generatedAt,
          projects: snapshot.projects.length,
          tasks: snapshot.tasks.length,
          dispatchable: snapshot.dispatchPlan.ready.length,
          waiting: snapshot.dispatchPlan.waiting.length,
        };
      },
    },
    {
      name: "manager_tick",
      description:
        "Persist and send an idempotent request for the Manager to resume orchestration.",
      inputSchema: {
        type: "object",
        required: ["operationKey"],
        properties: {
          operationKey: { type: "string", minLength: 8, maxLength: 160 },
        },
        additionalProperties: false,
      },
      handler: async (ctx) => {
        try {
          const result = store.requestManagerAction("tick", {
            actor: "agent",
            operationKey: ctx.input.operationKey,
          });
          publishState();
          await wakeManager({ action: "manager_tick", eventId: result.eventId });
          return result;
        } catch (error) {
          throw new CanvasError(error.code ?? "manager_tick_failed", error.message);
        }
      },
    },
  ],
  open: async (ctx) => {
    let entry = servers.get(ctx.instanceId);
    if (!entry) {
      entry = await startDashboardServer({
        store,
        instanceId: ctx.instanceId,
        token: randomBytes(32).toString("base64url"),
        assetDirectory: extensionDirectory,
        onWake: wakeManager,
        onMutation: publishState,
        onError: (error) =>
          session.log(`Agent OS dashboard error: ${error.message}`, {
            level: "error",
          }),
      });
      servers.set(ctx.instanceId, entry);
    }
    const requestedTask = ctx.input?.taskId
      ? store.getTask(ctx.input.taskId)
      : null;
    return {
      title: requestedTask ? `Agent OS · ${requestedTask.title}` : "Agent OS",
      status: requestedTask?.status ?? "Operational task control",
      url: entry.url,
    };
  },
  onClose: async (ctx) => {
    const entry = servers.get(ctx.instanceId);
    if (entry) {
      servers.delete(ctx.instanceId);
      await entry.close();
    }
  },
});

session = await joinSession({
  canvases: [canvas],
  tools,
  hooks: {
    onSessionStart: async () => ({
      additionalContext:
        "Agent OS is available in this repository. The durable store is the source of truth; use agent_os_get_state before orchestration and write outcomes with Agent OS tools.",
    }),
  },
});

process.once("SIGTERM", async () => {
  await Promise.all([...servers.values()].map((entry) => entry.close()));
  store.close();
});
