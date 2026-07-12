import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { extname, resolve } from "node:path";
import { AgentOSError } from "./store.mjs";

const MAX_BODY_BYTES = 128 * 1024;

function sendJson(response, status, value) {
  const body = JSON.stringify(value);
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  response.end(body);
}

function escapeAttribute(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function renderHtml({ token, instanceId, theme, splitPercent }) {
  return `<!doctype html>
<html lang="en" data-aos-theme="${escapeAttribute(theme)}">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <meta name="color-scheme" content="light dark">
    <meta name="agent-os-token" content="${escapeAttribute(token)}">
    <meta name="agent-os-instance" content="${escapeAttribute(instanceId)}">
    <meta name="agent-os-split" content="${escapeAttribute(splitPercent)}">
    <title>Agent OS</title>
    <link rel="icon" href="data:,">
    <link rel="stylesheet" href="/app.css">
  </head>
  <body>
    <div id="app" aria-busy="true"></div>
    <script type="module" src="/app.js"></script>
  </body>
</html>`;
}

async function readJsonBody(request) {
  const contentType = request.headers["content-type"] ?? "";
  if (!contentType.toLowerCase().startsWith("application/json")) {
    throw new AgentOSError(
      "unsupported_media_type",
      "Use application/json for action requests.",
      415,
    );
  }
  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      throw new AgentOSError("body_too_large", "Request body is too large.", 413);
    }
    chunks.push(chunk);
  }
  if (chunks.length === 0) {
    throw new AgentOSError("invalid_json", "Request body is required.", 400);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch (error) {
    throw new AgentOSError("invalid_json", `Invalid JSON: ${error.message}`, 400);
  }
}

function requireToken(request, url, token) {
  const supplied =
    request.headers["x-agent-os-token"] ?? url.searchParams.get("token");
  if (supplied !== token) {
    throw new AgentOSError("unauthorized", "Invalid dashboard token.", 401);
  }
}

function requireSameOrigin(request, origin) {
  const supplied = request.headers.origin;
  if (supplied && supplied !== origin) {
    throw new AgentOSError(
      "origin_rejected",
      "Dashboard actions must originate from this canvas.",
      403,
    );
  }
}

function requireLoopbackHost(request, port) {
  const host = request.headers.host;
  const allowed = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  if (typeof host !== "string" || !allowed.has(host.toLowerCase())) {
    throw new AgentOSError(
      "host_rejected",
      "Dashboard requests must use the bound loopback host.",
      421,
    );
  }
}

export function dispatchDashboardAction(store, body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new AgentOSError("invalid_input", "Action body must be an object.", 400);
  }
  const { action, operationKey, input = {} } = body;
  switch (action) {
    case "create_task":
      return store.createTask(input, { operationKey });
    case "update_task":
      return store.updateTask(input, { operationKey });
    case "approve_task":
      return store.transitionTask(input.taskId, "approved", {
        actor: "human",
        operationKey,
        expectedVersion: input.expectedVersion,
        reason: "human_approved_task",
      });
    case "deny_task":
      return store.transitionTask(input.taskId, "denied", {
        actor: "human",
        operationKey,
        expectedVersion: input.expectedVersion,
        reason: input.reason ?? "human_denied_task",
      });
    case "cancel_task":
      return store.transitionTask(input.taskId, "cancelled", {
        actor: "human",
        operationKey,
        expectedVersion: input.expectedVersion,
        reason: input.reason ?? "human_cancelled_task",
      });
    case "human_approve":
      return store.transitionTask(input.taskId, "merging", {
        actor: "human",
        operationKey,
        expectedVersion: input.expectedVersion,
        reason: "human_approved_merge",
      });
    case "human_comment":
      return store.humanComment(input.taskId, input.comment, {
        actor: "human",
        operationKey,
        expectedVersion: input.expectedVersion,
      });
    case "decide_amendment":
      return store.decideAmendment(input.amendmentId, input.decision, {
        actor: "human",
        operationKey,
        expectedVersion: input.expectedVersion,
      });
    case "accept_improvement":
      return store.acceptImprovement(input.proposalId, {
        actor: "human",
        operationKey,
        expectedVersion: input.expectedVersion,
      });
    case "reject_improvement":
      return store.rejectImprovement(input.proposalId, input.reason, {
        actor: "human",
        operationKey,
        expectedVersion: input.expectedVersion,
      });
    case "retry_task":
      return store.retryTask(input.taskId, {
        actor: "human",
        operationKey,
        expectedVersion: input.expectedVersion,
      });
    case "remove_failed_dependency":
      return store.removeFailedDependency(
        input.taskId,
        input.dependencyId,
        {
          actor: "human",
          operationKey,
          expectedVersion: input.expectedVersion,
        },
      );
    case "request_stop":
      return store.requestStop(input.taskId, input.reason, {
        actor: "human",
        operationKey,
        expectedVersion: input.expectedVersion,
      });
    case "confirm_cancellation":
      return store.confirmCancellation(input.taskId, {
        actor: "human",
        operationKey,
        expectedVersion: input.expectedVersion,
      });
    case "resolve_external_reconciliation":
      return store.resolveExternalReconciliation(input.taskId, {
        actor: "human",
        operationKey,
        expectedVersion: input.expectedVersion,
      });
    case "override_review_cap":
      return store.overrideReviewCap(input.taskId, input.justification, {
        actor: "human",
        operationKey,
        expectedVersion: input.expectedVersion,
      });
    case "set_theme":
      return store.setThemePreference(input.theme, {
        actor: "human",
        operationKey,
      });
    case "set_split":
      return store.setSplitPreference(input.splitPercent, {
        actor: "human",
        operationKey,
      });
    case "refresh_projects":
      return store.requestManagerAction("refresh_projects", { operationKey });
    case "restart_manager":
      return store.recordManagerRestart({ operationKey });
    default:
      throw new AgentOSError(
        "unknown_action",
        `Unsupported dashboard action: ${String(action)}`,
        400,
      );
  }
}

export async function startDashboardServer({
  store,
  instanceId,
  token,
  assetDirectory,
  onWake,
  onMutation,
  onError,
}) {
  const assets = {
    "/app.css": readFileSync(resolve(assetDirectory, "app.css")),
    "/app.js": readFileSync(resolve(assetDirectory, "app.js")),
    "/operation-keys.js": readFileSync(
      resolve(assetDirectory, "operation-keys.js"),
    ),
  };
  const clients = new Set();
  let origin = null;
  let port = null;

  const server = createServer(async (request, response) => {
    try {
      requireLoopbackHost(request, port);
      const url = new URL(request.url ?? "/", origin ?? "http://127.0.0.1");
      if (request.method === "GET" && url.pathname === "/") {
        const body = renderHtml({
          token,
          instanceId,
          theme: store.getThemePreference(),
          splitPercent: store.getSplitPreference(),
        });
        response.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Content-Length": Buffer.byteLength(body),
          "Cache-Control": "no-store",
          "Content-Security-Policy":
            "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; font-src 'self'; base-uri 'none'; form-action 'self'",
          "Referrer-Policy": "no-referrer",
          "X-Content-Type-Options": "nosniff",
        });
        response.end(body);
        return;
      }
      if (request.method === "GET" && assets[url.pathname]) {
        const contentType =
          extname(url.pathname) === ".css"
            ? "text/css; charset=utf-8"
            : "text/javascript; charset=utf-8";
        response.writeHead(200, {
          "Content-Type": contentType,
          "Content-Length": assets[url.pathname].length,
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        });
        response.end(assets[url.pathname]);
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/state") {
        requireToken(request, url, token);
        sendJson(response, 200, store.getSnapshot({ auditLimit: 200 }));
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/health") {
        requireToken(request, url, token);
        sendJson(response, 200, store.health());
        return;
      }
      if (request.method === "GET" && url.pathname === "/events") {
        requireToken(request, url, token);
        response.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
        });
        response.write("event: ready\ndata: {}\n\n");
        clients.add(response);
        request.on("close", () => clients.delete(response));
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/actions") {
        requireSameOrigin(request, origin);
        requireToken(request, url, token);
        const body = await readJsonBody(request);
        const result = dispatchDashboardAction(store, body);
        onMutation?.();
        if (!["set_theme", "set_split"].includes(body.action)) {
          try {
            await onWake({
              action: body.action,
              taskId: body.input?.taskId ?? result.task?.id ?? null,
              eventId: result.eventId,
            });
          } catch (error) {
            throw new AgentOSError(
              "manager_wake_failed",
              `The action was saved, but the Manager could not be woken: ${error.message}`,
              503,
              { persisted: true, eventId: result.eventId },
            );
          }
        }
        sendJson(response, 200, result);
        return;
      }
      sendJson(response, 404, {
        error: { code: "not_found", message: "Route not found." },
      });
    } catch (error) {
      if (!(error instanceof AgentOSError)) onError?.(error);
      const status = error instanceof AgentOSError ? error.status : 500;
      sendJson(response, status, {
        error: {
          code: error instanceof AgentOSError ? error.code : "internal_error",
          message:
            error instanceof AgentOSError
              ? error.message
              : "The dashboard encountered an internal error.",
          details: error instanceof AgentOSError ? error.details : undefined,
        },
      });
    }
  });

  await new Promise((resolvePromise, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolvePromise);
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new AgentOSError("server_start_failed", "Loopback server has no TCP address.", 500);
  }
  port = address.port;
  origin = `http://127.0.0.1:${address.port}`;

  const heartbeat = setInterval(() => {
    for (const client of clients) client.write(": heartbeat\n\n");
  }, 20_000);
  heartbeat.unref();

  return {
    server,
    url: `${origin}/`,
    broadcast() {
      for (const client of clients) {
        client.write(`event: state\ndata: ${JSON.stringify({ at: Date.now() })}\n\n`);
      }
    },
    async close() {
      clearInterval(heartbeat);
      for (const client of clients) client.end();
      clients.clear();
      await new Promise((resolvePromise, reject) =>
        server.close((error) => (error ? reject(error) : resolvePromise())),
      );
    },
  };
}
