export const TASK_STATUSES = Object.freeze([
  "suggested",
  "approved",
  "dispatching",
  "in_progress",
  "manager_review",
  "human_review",
  "merging",
  "done",
  "denied",
  "cancelled",
  "dev_fixing",
  "blocked",
  "stale",
  "needs_human",
]);

export const TERMINAL_STATUSES = new Set(["done", "denied", "cancelled"]);
export const ATTENTION_STATUSES = new Set(["blocked", "stale", "needs_human"]);
export const ACTIVE_COLLISION_STATUSES = Object.freeze([
  "dispatching",
  "in_progress",
  "manager_review",
  "human_review",
  "dev_fixing",
  "merging",
]);

export const SESSION_STATUSES = new Set([
  "running",
  "ready_for_review",
  "failed",
  "completed",
  "stopped",
  "terminated",
  "cancelled",
  "merged",
]);

export const TERMINAL_SESSION_STATUSES = new Set([
  "completed",
  "stopped",
  "terminated",
  "cancelled",
  "merged",
]);

export const LEGAL_SESSION_TRANSITIONS = Object.freeze({
  running: new Set([
    "running",
    "ready_for_review",
    "failed",
    "completed",
    "stopped",
    "terminated",
    "cancelled",
    "merged",
  ]),
  ready_for_review: new Set([
    "ready_for_review",
    "running",
    "failed",
    "completed",
    "stopped",
    "terminated",
    "cancelled",
    "merged",
  ]),
  failed: new Set(["failed", "running", "stopped", "terminated", "cancelled"]),
  completed: new Set(["completed"]),
  stopped: new Set(["stopped"]),
  terminated: new Set(["terminated"]),
  cancelled: new Set(["cancelled"]),
  merged: new Set(["merged"]),
});

export const LEGAL_TRANSITIONS = Object.freeze({
  suggested: new Set(["approved", "denied", "cancelled"]),
  approved: new Set(["dispatching", "blocked", "stale", "cancelled"]),
  dispatching: new Set(["in_progress", "blocked", "stale", "needs_human"]),
  in_progress: new Set([
    "manager_review",
    "blocked",
    "stale",
    "needs_human",
  ]),
  manager_review: new Set([
    "human_review",
    "dev_fixing",
    "blocked",
    "needs_human",
  ]),
  human_review: new Set([
    "merging",
    "dev_fixing",
    "blocked",
    "needs_human",
  ]),
  dev_fixing: new Set([
    "manager_review",
    "blocked",
    "stale",
    "needs_human",
  ]),
  merging: new Set(["done", "blocked", "needs_human"]),
  blocked: new Set([
    "approved",
    "dispatching",
    "in_progress",
    "manager_review",
    "human_review",
    "dev_fixing",
    "merging",
    "needs_human",
  ]),
  stale: new Set([
    "approved",
    "dispatching",
    "in_progress",
    "manager_review",
    "human_review",
    "dev_fixing",
    "needs_human",
  ]),
  needs_human: new Set([
    "suggested",
    "approved",
    "dispatching",
    "in_progress",
    "manager_review",
    "human_review",
    "dev_fixing",
    "merging",
    "blocked",
    "stale",
    "cancelled",
  ]),
  done: new Set(),
  denied: new Set(),
  cancelled: new Set(),
});

export class AgentOSError extends Error {
  constructor(code, message, status = 400, details = undefined) {
    super(message);
    this.name = "AgentOSError";
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

export function assert(condition, code, message, status = 400, details) {
  if (!condition) throw new AgentOSError(code, message, status, details);
}

export function assertString(value, field, { min = 1, max = 10_000 } = {}) {
  assert(typeof value === "string", "invalid_input", `${field} must be a string.`);
  const normalized = value.trim();
  assert(
    normalized.length >= min && normalized.length <= max,
    "invalid_input",
    `${field} must contain between ${min} and ${max} characters.`,
  );
  return normalized;
}

export function assertStringArray(
  value,
  field,
  { min = 0, max = 50, itemMax = 300 } = {},
) {
  assert(Array.isArray(value), "invalid_input", `${field} must be an array.`);
  assert(
    value.length >= min && value.length <= max,
    "invalid_input",
    `${field} must contain between ${min} and ${max} items.`,
  );
  return value.map((item, index) =>
    assertString(item, `${field}[${index}]`, { max: itemMax }),
  );
}

export function assertInteger(value, field, min, max) {
  assert(
    Number.isInteger(value) && value >= min && value <= max,
    "invalid_input",
    `${field} must be an integer between ${min} and ${max}.`,
  );
  return value;
}

export function assertOperationKey(value) {
  const key = assertString(value, "operationKey", { min: 8, max: 160 });
  assert(
    /^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(key),
    "invalid_operation_key",
    "operationKey contains unsupported characters.",
  );
  return key;
}

export function assertHttpsUrl(value, field) {
  const text = assertString(value, field, { max: 2_000 });
  let url;
  try {
    url = new URL(text);
  } catch {
    throw new AgentOSError("invalid_input", `${field} must be a valid URL.`);
  }
  assert(
    url.protocol === "https:" && !url.username && !url.password,
    "invalid_input",
    `${field} must be an HTTPS URL without embedded credentials.`,
  );
  return url.href;
}

export function parseJson(value, context) {
  try {
    return JSON.parse(value);
  } catch (error) {
    throw new AgentOSError(
      "corrupt_state",
      `Stored ${context} is not valid JSON: ${error.message}`,
      500,
    );
  }
}

export function normalizeScopes(scopes) {
  const normalized = assertStringArray(scopes, "scopes", {
    min: 1,
    max: 30,
    itemMax: 240,
  }).map((scope) => scope.replaceAll("\\", "/").replace(/^\.\/+/, ""));
  return [...new Set(normalized)].sort();
}

export function scopesOverlap(left, right) {
  if (left.includes("*") || right.includes("*")) return true;
  return left.some((a) =>
    right.some(
      (b) =>
        a === b ||
        a.startsWith(`${b}/`) ||
        b.startsWith(`${a}/`) ||
        (a.endsWith("/**") &&
          (b === a.slice(0, -3) || b.startsWith(`${a.slice(0, -3)}/`))) ||
        (b.endsWith("/**") &&
          (a === b.slice(0, -3) || a.startsWith(`${b.slice(0, -3)}/`))),
    ),
  );
}

export function deriveConfidence(results, uncertainties) {
  if (results.some((result) => result.status === "fail")) return "Low";
  if (
    uncertainties.length > 0 ||
    results.some((result) => result.status === "warn")
  ) {
    return "Medium";
  }
  return "High";
}

export function deriveReviewVerdict(results, uncertainties) {
  if (results.some((result) => result.status === "fail")) return "fail";
  if (
    uncertainties.length > 0 ||
    results.some((result) => result.status === "warn")
  ) {
    return "warn";
  }
  return "pass";
}
