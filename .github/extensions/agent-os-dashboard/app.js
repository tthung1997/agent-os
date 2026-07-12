import { OperationKeyRegistry } from "./operation-keys.js";

const app = document.querySelector("#app");
const token = document.querySelector('meta[name="agent-os-token"]').content;
const operationKeys = new OperationKeyRegistry();
const DEFAULT_SPLIT = 58;
const MIN_SPLIT = 30;
const MAX_SPLIT = 70;
let splitDrag = null;

const STATUS = {
  suggested: ["Suggested", "○"],
  approved: ["Approved", "✓"],
  dispatching: ["Dispatching", "↗"],
  in_progress: ["In progress", "▶"],
  manager_review: ["Manager review", "◇"],
  human_review: ["Human review", "◆"],
  merging: ["Merging", "⇄"],
  done: ["Done", "✓"],
  denied: ["Denied", "×"],
  cancelled: ["Cancelled", "×"],
  dev_fixing: ["Developer fixing", "↻"],
  blocked: ["Blocked", "!"],
  stale: ["Stale", "!"],
  needs_human: ["Needs human", "!"],
};

const GROUPS = [
  ["Proposed", ["suggested", "approved"]],
  ["Running", ["dispatching", "in_progress", "dev_fixing"]],
  ["Review", ["manager_review", "human_review", "merging"]],
  ["Attention", ["blocked", "stale", "needs_human"]],
  ["Completed", ["done", "denied", "cancelled"]],
];

const GROUP_PHASES = {
  Proposed: "proposed",
  Running: "running",
  Review: "review",
  Attention: "attention",
  Completed: "complete",
};

let state = null;
let selectedId = null;
let editing = false;
let pending = false;
let message = null;
let filters = { query: "", project: "all" };
let activeView = "tasks";

applySplit(
  Number(
    document.querySelector('meta[name="agent-os-split"]')?.content ??
      DEFAULT_SPLIT,
  ),
);

const escapeHtml = (value) =>
  String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");

const formatDate = (value) =>
  new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(new Date(value));

const safeHttpsUrl = (value) => {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password
      ? url.href
      : null;
  } catch {
    return null;
  }
};

function applyTheme(theme) {
  const normalized = ["system", "light", "dark"].includes(theme)
    ? theme
    : "system";
  document.documentElement.dataset.aosTheme = normalized;
}

function normalizeSplit(value) {
  const numeric =
    typeof value === "string" ? Number.parseFloat(value) : Number(value);
  if (!Number.isFinite(numeric)) return DEFAULT_SPLIT;
  return Math.round(
    Math.min(MAX_SPLIT, Math.max(MIN_SPLIT, numeric)) * 10,
  ) / 10;
}

function applySplit(value) {
  const splitPercent = normalizeSplit(value);
  document.documentElement.style.setProperty(
    "--aos-list-pane",
    `${splitPercent}%`,
  );
  document
    .querySelector(".workspace")
    ?.style.setProperty("--aos-list-pane", `${splitPercent}%`);
  const splitter = document.querySelector("#workspace-splitter");
  splitter?.setAttribute("aria-valuenow", String(splitPercent));
  return splitPercent;
}

function splitFromPointer(clientX, rect) {
  const raw = ((clientX - rect.left) / rect.width) * 100;
  const minimum = Math.max(MIN_SPLIT, (340 / rect.width) * 100);
  const maximum = Math.min(
    MAX_SPLIT,
    ((rect.width - 345) / rect.width) * 100,
  );
  return normalizeSplit(Math.min(maximum, Math.max(minimum, raw)));
}

const statusMarkup = (status) => {
  const [label, symbol] = STATUS[status] ?? [status, "?"];
  const phase = phaseForStatus(status);
  return `<span class="status phase-${phase}"><span aria-hidden="true">${symbol}</span>${escapeHtml(label)}</span>`;
};

function phaseForStatus(status) {
  if (["suggested", "approved"].includes(status)) return "proposed";
  if (["dispatching", "in_progress", "dev_fixing"].includes(status)) {
    return "running";
  }
  if (["manager_review", "human_review", "merging"].includes(status)) {
    return "review";
  }
  if (["blocked", "stale", "needs_human"].includes(status)) {
    return "attention";
  }
  if (status === "done") return "complete";
  return "neutral";
}

async function fetchState() {
  const response = await fetch("/api/state", {
    headers: { "X-Agent-OS-Token": token },
  });
  const body = await response.json();
  if (!response.ok) throw new Error(body.error?.message ?? "Unable to load state.");
  applyTheme(body.preferences?.theme);
  applySplit(body.preferences?.splitPercent);
  state = body;
  if (
    selectedId &&
    selectedId !== "new" &&
    !state.tasks.some((task) => task.id === selectedId)
  ) {
    selectedId = null;
  }
  if (!splitDrag) render();
}

async function mutate(action, input = {}) {
  const operationKey = operationKeys.keyFor(action, input);
  pending = true;
  message = null;
  render();
  try {
    const response = await fetch("/api/actions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Agent-OS-Token": token,
      },
      body: JSON.stringify({
        action,
        operationKey,
        input,
      }),
    });
    const body = await response.json();
    if (!response.ok) {
      if (body.error?.details?.persisted) {
        await fetchState();
        const event = state.events.find(
          (candidate) => candidate.operation_key === operationKey,
        );
        if (event?.task_id) {
          selectedId = event.task_id;
          editing = false;
        }
        operationKeys.clear(action, input);
        message = {
          type: "error",
          text:
            "Saved, but the Manager wake-up failed. State was refreshed; use Restart manager without resubmitting this action.",
        };
        return { persisted: true, eventId: body.error.details.eventId };
      }
      if (response.status < 500 || !body.error?.details?.retryable) {
        operationKeys.clear(action, input);
      }
      throw new Error(body.error?.message ?? "Action failed.");
    }
    operationKeys.clear(action, input);
    message = {
      type: "success",
      text:
        action === "set_theme"
          ? "Theme preference saved."
          : action === "set_split"
            ? "Layout preference saved."
          : action === "accept_improvement"
             ? "Improvement accepted. A governed suggested task was created."
             : action === "reject_improvement"
               ? "Improvement proposal rejected."
               : "Saved. Manager wake-up requested.",
    };
    await fetchState();
    return body;
  } catch (error) {
    if (action === "set_theme") {
      applyTheme(state?.preferences?.theme);
    } else if (action === "set_split") {
      applySplit(state?.preferences?.splitPercent);
    }
    message = { type: "error", text: error.message };
    render();
    return null;
  } finally {
    pending = false;
    render();
  }
}

function visibleTasks() {
  const query = filters.query.trim().toLowerCase();
  return state.tasks.filter((task) => {
    const matchesProject =
      filters.project === "all" || task.target_project_id === filters.project;
    const matchesQuery =
      !query ||
      task.title.toLowerCase().includes(query) ||
      task.description.toLowerCase().includes(query) ||
      task.target_project_name.toLowerCase().includes(query);
    return matchesProject && matchesQuery;
  });
}

function summaryMarkup() {
  const active = state.tasks.filter((task) =>
    ["dispatching", "in_progress", "dev_fixing"].includes(task.status),
  ).length;
  const review = state.tasks.filter((task) =>
    ["manager_review", "human_review", "merging"].includes(task.status),
  ).length;
  const attention = state.tasks.filter((task) =>
    ["blocked", "stale", "needs_human"].includes(task.status),
  ).length;
  return `<div class="summary" aria-label="Task summary">
    <span class="summary-running"><strong>${active}</strong> running</span>
    <span class="summary-review"><strong>${review}</strong> in review</span>
    <span class="summary-attention"><strong>${attention}</strong> need attention</span>
    <span class="summary-ready"><strong>${state.dispatchPlan.ready.length}</strong> dispatchable</span>
    <span>Updated ${escapeHtml(formatDate(state.generatedAt))}</span>
  </div>`;
}

function improvementSummaryMarkup() {
  const suggested = state.improvements.filter(
    (proposal) => proposal.status === "suggested",
  ).length;
  const accepted = state.improvements.filter(
    (proposal) => proposal.status === "accepted",
  ).length;
  const measured = state.improvements.filter(
    (proposal) => proposal.measurement != null,
  ).length;
  return `<div class="summary" aria-label="Improvement summary">
    <span class="summary-review"><strong>${suggested}</strong> awaiting decision</span>
    <span class="summary-running"><strong>${accepted}</strong> governed tasks open</span>
    <span class="summary-ready"><strong>${measured}</strong> measured</span>
    <span>Updated ${escapeHtml(formatDate(state.generatedAt))}</span>
  </div>`;
}

function formatMetric(metric) {
  if (!metric) return "Not recorded";
  const percentKinds = new Set([
    "first_review_failure_rate",
    "estimate_mean_absolute_drift",
  ]);
  const perUnitLabels = {
    remediation_per_review: "per first review",
    scope_collisions_per_task: "per task",
    stale_blocked_per_task: "per task",
  };
  if (perUnitLabels[metric.kind]) {
    return `${Number(metric.value).toFixed(2)} ${perUnitLabels[metric.kind]} across ${metric.sampleSize ?? 0} observations`;
  }
  const value = percentKinds.has(metric.kind)
    ? `${Math.round(metric.value * 100)}%`
    : String(metric.value);
  return `${value} across ${metric.sampleSize ?? 0} observations`;
}

function improvementEvidenceMarkup(proposal) {
  return proposal.evidence_event_ids
    .map((eventId) => {
      const event = state.events.find((candidate) => candidate.id === eventId);
      return `<li>
        <span class="evidence-check" aria-hidden="true">✓</span>
        <span><code>event ${eventId}</code> · ${escapeHtml(event?.type ?? "durable audit evidence")}${event?.created_at ? ` · ${escapeHtml(formatDate(event.created_at))}` : ""}</span>
      </li>`;
    })
    .join("");
}

function improvementsMarkup() {
  if (state.improvements.length === 0) {
    return `<section class="improvements-view" aria-labelledby="improvements-heading">
      <div class="empty">
        <div>
          <h2 id="improvements-heading">No improvement proposals</h2>
          <p>The Manager retrospective creates proposals only when recurring durable audit or review evidence crosses its threshold.</p>
        </div>
      </div>
    </section>`;
  }
  return `<section class="improvements-view" aria-labelledby="improvements-heading">
    <header class="improvements-header">
      <div>
        <h2 id="improvements-heading">Level 4 improvements</h2>
        <p>Advisory proposals from durable history. Acceptance creates a normal suggested task; it never edits governance directly.</p>
      </div>
    </header>
    ${message ? `<div class="notice ${message.type === "error" ? "error" : ""}" role="${message.type === "error" ? "alert" : "status"}">${escapeHtml(message.text)}</div>` : ""}
    <ol class="improvement-list">
      ${state.improvements
        .map((proposal) => {
          const linkedTask = state.tasks.find(
            (task) => task.id === proposal.accepted_task_id,
          );
          return `<li>
            <article class="improvement-row">
              <header class="improvement-row-header">
                <div>
                  <h3>${escapeHtml(proposal.target)}</h3>
                  <p class="task-meta mono">${escapeHtml(proposal.signal_key)} · v${proposal.version}</p>
                </div>
                <span class="improvement-status improvement-${escapeHtml(proposal.status)}">${escapeHtml(proposal.status)}</span>
              </header>
              <p class="description">${escapeHtml(proposal.rationale)}</p>
              <div class="improvement-change">
                <strong>Proposed governance change</strong>
                <p>${escapeHtml(proposal.proposed_change)}</p>
              </div>
              <h4>Evidence checklist</h4>
              <ul class="evidence-list">${improvementEvidenceMarkup(proposal)}</ul>
              <dl class="metric-list">
                <div><dt>Baseline at acceptance</dt><dd>${escapeHtml(formatMetric(proposal.baseline_metric))}</dd></div>
                <div><dt>Measurement gate</dt><dd>${proposal.measure_after_tasks} subsequent completed task${proposal.measure_after_tasks === 1 ? "" : "s"}</dd></div>
                <div><dt>Measured outcome</dt><dd>${
                  proposal.measurement
                    ? `${proposal.measurement.improved ? "Improved" : "Not improved"} · ${escapeHtml(formatMetric(proposal.measurement))} · ${proposal.measurement.conclusive ? "conclusive" : "insufficient evidence"}`
                    : "Not yet eligible"
                }</dd></div>
              </dl>
              ${linkedTask ? `<p class="linked-task">Governed task: <button type="button" class="link-button" data-command="open-linked-task" data-task-id="${escapeHtml(linkedTask.id)}">${escapeHtml(linkedTask.title)}</button> · ${escapeHtml(STATUS[linkedTask.status]?.[0] ?? linkedTask.status)}</p>` : ""}
              ${
                proposal.status === "suggested"
                  ? `<div class="improvement-actions">
                    <button type="button" class="button-primary" data-command="accept-improvement" data-proposal-id="${escapeHtml(proposal.id)}">Accept and draft task</button>
                    <form class="reject-improvement-form" data-proposal-id="${escapeHtml(proposal.id)}" data-version="${proposal.version}">
                      <label>Rejection reason
                        <input name="reason" maxlength="5000" required placeholder="Why this proposal should not change governance">
                      </label>
                      <button type="submit" class="button-danger">Reject proposal</button>
                    </form>
                  </div>`
                  : ""
              }
            </article>
          </li>`;
        })
        .join("")}
    </ol>
  </section>`;
}

function taskRow(task) {
  const [, symbol] = STATUS[task.status] ?? ["Unknown", "?"];
  const phase = phaseForStatus(task.status);
  const dependencyText = task.dependencies.length
    ? ` · ${task.dependencies.length} ${task.dependencies.length === 1 ? "dependency" : "dependencies"}`
    : "";
  return `<li>
    <button class="task-row" type="button" data-phase="${phase}" data-command="select" data-task-id="${escapeHtml(task.id)}" aria-current="${task.id === selectedId}">
      <span class="state-symbol phase-${phase}" aria-hidden="true">${symbol}</span>
      <span>
        <span class="task-title">${escapeHtml(task.title)}</span>
        <span class="task-meta">${escapeHtml(task.target_project_name)} · ${escapeHtml(STATUS[task.status]?.[0] ?? task.status)}${dependencyText}</span>
      </span>
      <span class="priority">P${task.priority}</span>
    </button>
  </li>`;
}

function boardMarkup() {
  const tasks = visibleTasks();
  if (state.tasks.length === 0) {
    return `<div class="empty">
      <div>
        <h2>No tasks yet</h2>
        <p>Refresh configured projects, then draft a task with explicit success criteria and predicted file scope.</p>
        <div class="actions">
          <button type="button" data-command="refresh-projects">Refresh projects</button>
          <button type="button" class="button-primary" data-command="new-task" ${state.projects.filter((project) => project.active).length ? "" : "disabled"}>Draft first task</button>
        </div>
      </div>
    </div>`;
  }
  const groups = GROUPS.map(([name, statuses]) => {
    const grouped = tasks.filter((task) => statuses.includes(task.status));
    if (grouped.length === 0) return "";
    return `<section class="group" aria-labelledby="group-${name.toLowerCase()}">
      <h2 class="group-heading phase-${GROUP_PHASES[name]}" id="group-${name.toLowerCase()}">${name}<span>${grouped.length}</span></h2>
      <ul class="task-list">${grouped.map(taskRow).join("")}</ul>
    </section>`;
  }).join("");
  return groups || `<div class="empty"><div><h2>No matching tasks</h2><p>Adjust the project or search filters.</p></div></div>`;
}

function projectOptions(selected) {
  return state.projects
    .filter((project) => project.active)
    .map(
      (project) =>
        `<option value="${escapeHtml(project.id)}"${project.id === selected ? " selected" : ""}>${escapeHtml(project.name)}${project.repo ? ` — ${escapeHtml(project.repo)}` : ""}</option>`,
    )
    .join("");
}

function dependencyOptions(task) {
  return state.tasks
    .filter(
      (candidate) =>
        candidate.id !== task?.id &&
        !["denied", "cancelled"].includes(candidate.status),
    )
    .map((candidate) => {
      const selected = task?.dependencies.some(
        (dependency) => dependency.id === candidate.id,
      );
      return `<option value="${escapeHtml(candidate.id)}"${selected ? " selected" : ""}>${escapeHtml(candidate.title)} (${escapeHtml(STATUS[candidate.status]?.[0] ?? candidate.status)})</option>`;
    })
    .join("");
}

function taskForm(task = null) {
  const criteria = task?.criteria.map((criterion) => criterion.text).join("\n") ?? "";
  return `<form id="task-form" data-mode="${task ? "edit" : "create"}">
    <div class="form-grid">
      <label class="wide">Task title
        <input name="title" maxlength="240" required value="${escapeHtml(task?.title ?? "")}">
      </label>
      <label class="wide">Description
        <textarea name="description" maxlength="20000" required>${escapeHtml(task?.description ?? "")}</textarea>
      </label>
      <label>Target project
        <select name="targetProjectId" required>${projectOptions(task?.target_project_id)}</select>
      </label>
      <label>Priority
        <select name="priority">
          ${[1, 2, 3, 4, 5].map((value) => `<option value="${value}"${(task?.priority ?? 3) === value ? " selected" : ""}>P${value}${value === 5 ? " — highest" : ""}</option>`).join("")}
        </select>
      </label>
      <label>Estimate in minutes
        <input name="estimateMinutes" type="number" min="1" max="10080" required value="${task?.estimate_minutes ?? 60}">
      </label>
      <label>Predicted scopes, comma-separated
        <input name="scopes" required placeholder="src/auth, test/auth" value="${escapeHtml(task?.scope.join(", ") ?? "")}">
      </label>
      <label class="wide">Success criteria, one per line
        <textarea name="criteria" required placeholder="Existing tests pass&#10;New behavior has automated coverage">${escapeHtml(criteria)}</textarea>
      </label>
      <label class="wide">Dependencies
        <select name="dependencyIds" multiple size="4">${dependencyOptions(task)}</select>
      </label>
    </div>
    <div class="actions">
      <button type="submit" class="button-primary" ${pending ? "disabled" : ""}>${task ? "Save task" : "Create suggested task"}</button>
      <button type="button" data-command="cancel-edit">Cancel</button>
    </div>
  </form>`;
}

function reviewMarkup(review) {
  return `<div class="notice review-notice">
    <strong>Round ${review.round_number}: ${escapeHtml(review.verdict)} · ${escapeHtml(review.confidence)} confidence</strong>
    <div class="task-meta">Independent model: ${escapeHtml(review.reviewer_model)} · ${escapeHtml(formatDate(review.created_at))}</div>
    <ul class="review-results">
      ${review.evidence
        .map(
          (result) =>
            `<li class="review-result-${escapeHtml(result.status)}"><span aria-hidden="true">${result.status === "pass" ? "✓" : result.status === "warn" ? "!" : "×"}</span><span><strong>${escapeHtml(result.status)}</strong><br>${escapeHtml(result.evidence)}</span></li>`,
        )
        .join("")}
    </ul>
    ${review.uncertainties.length ? `<p><strong>Uncertainties:</strong> ${escapeHtml(review.uncertainties.join(" · "))}</p>` : ""}
  </div>`;
}

function actionMarkup(task) {
  if (task.status === "suggested") {
    return `<div class="actions">
      <button type="button" class="button-primary" data-command="approve-task">Approve task</button>
      <button type="button" data-command="edit-task">Edit</button>
      <button type="button" class="button-danger" data-command="deny-task">Deny task</button>
    </div>`;
  }
  if (task.status === "human_review") {
    return `<div class="notice review-notice">
      <strong>Human merge boundary</strong>
      <p>Inspect the PR and evidence above. Approval asks the Manager to merge through supported platform tools; comments return to the same developer session.</p>
      <div class="actions">
        <button type="button" class="button-primary" data-command="human-approve">Approve for merge</button>
      </div>
      <form id="comment-form">
        <label>Review comment
          <textarea name="comment" required maxlength="10000" placeholder="Describe the change required before approval."></textarea>
        </label>
        <div class="actions"><button type="submit">Return to developer</button></div>
      </form>
      <form id="stop-form">
        <label>Stop reason
          <textarea name="reason" required maxlength="5000" placeholder="Why should this external session stop without merging?"></textarea>
        </label>
        <div class="actions"><button type="submit" class="button-danger">Request safe stop</button></div>
      </form>
    </div>`;
  }
  const pendingAmendment = task.amendments.find(
    (amendment) => amendment.status === "pending",
  );
  if (task.status === "needs_human" && pendingAmendment) {
    return `<div class="notice attention-notice">
      <strong>Criterion amendment requires a decision</strong>
      <p>${escapeHtml(pendingAmendment.proposed_text)}</p>
      <p class="task-meta">Rationale: ${escapeHtml(pendingAmendment.rationale)}</p>
      <div class="actions">
        <button type="button" class="button-primary" data-command="decide-amendment" data-decision="accepted" data-amendment-id="${escapeHtml(pendingAmendment.id)}">Accept amendment</button>
        <button type="button" data-command="decide-amendment" data-decision="rejected" data-amendment-id="${escapeHtml(pendingAmendment.id)}">Reject amendment</button>
      </div>
    </div>`;
  }
  if (
    task.status === "needs_human" &&
    task.attention_reason === "review_remediation_cap_reached"
  ) {
    return `<div class="notice attention-notice">
      <strong>Manager remediation cap reached</strong>
      <p>Two failed Manager review rounds require an explicit human decision. Generic retry is disabled.</p>
      <form id="override-form">
        <label>Why authorize one more remediation round?
          <textarea name="justification" required maxlength="5000"></textarea>
        </label>
        <div class="actions"><button type="submit" class="button-primary">Authorize one more round</button></div>
      </form>
    </div>`;
  }
  if (
    task.status === "blocked" &&
    task.attention_reason === "dependency_failed"
  ) {
    const failed = task.dependencies.filter((dependency) =>
      ["denied", "cancelled"].includes(dependency.status),
    );
    return `<div class="notice attention-notice">
      <strong>Dependency cannot complete</strong>
      <p>Remove a denied or cancelled dependency explicitly before dispatch can resume.</p>
      <div class="actions">
        ${failed.map((dependency) => `<button type="button" data-command="remove-failed-dependency" data-dependency-id="${escapeHtml(dependency.id)}">Remove ${escapeHtml(dependency.title)} and retry</button>`).join("")}
      </div>
    </div>`;
  }
  if (
    task.status === "needs_human" &&
    task.attention_reason === "stop_requested"
  ) {
    const session = task.sessions[0];
    const stopped = session &&
      ["stopped", "cancelled", "terminated"].includes(session.status);
    return `<div class="notice attention-notice">
      <strong>Safe stop requested</strong>
      <p>${stopped ? "The Manager confirmed the external session stopped. Cancellation can now be finalized." : "Direct cancellation is disabled while an external session may still be live. The Manager must deliver the stop request and confirm session state."}</p>
      ${stopped ? `<div class="actions"><button type="button" class="button-danger" data-command="confirm-cancellation">Confirm cancellation</button></div>` : ""}
    </div>`;
  }
  if (
    task.status === "needs_human" &&
    task.attention_reason === "external_session_reconciliation"
  ) {
    const live = task.sessions.filter(
      (session) =>
        !["completed", "stopped", "terminated", "cancelled", "merged"].includes(
          session.status,
        ),
    );
    return `<div class="notice attention-notice">
      <strong>External session reconciliation required</strong>
      <p>${live.length ? `${live.length} correlated external session${live.length === 1 ? "" : "s"} must be stopped before this task can resume ${escapeHtml(STATUS[task.resume_status]?.[0] ?? task.resume_status)}.` : "All correlated sessions are terminal. Restore the task's prior state when ready."}</p>
      ${live.length === 0 ? `<div class="actions"><button type="button" class="button-primary" data-command="resolve-external">Resolve and restore task</button></div>` : ""}
    </div>`;
  }
  if (task.status === "needs_human") {
    return `<div class="actions"><button type="button" class="button-primary" data-command="retry-task">Retry from ${escapeHtml(STATUS[task.resume_status]?.[0] ?? "previous state")}</button></div>`;
  }
  if (["blocked", "stale"].includes(task.status)) {
    const canStop = task.sessions.some(
      (session) =>
        !["merged", "cancelled", "stopped", "terminated"].includes(session.status),
    );
    return `<div class="actions"><button type="button" class="button-primary" data-command="retry-task">Retry from ${escapeHtml(STATUS[task.resume_status]?.[0] ?? "previous state")}</button></div>
      ${canStop ? `<form id="stop-form"><label>Stop reason<textarea name="reason" required maxlength="5000"></textarea></label><div class="actions"><button type="submit" class="button-danger">Request safe stop</button></div></form>` : ""}`;
  }
  if (task.status === "approved") {
    return `<div class="actions"><button type="button" class="button-danger" data-command="cancel-task">Cancel task</button></div>`;
  }
  if (task.status === "dispatching") {
    return `<div class="notice running-notice"><strong>Dispatch intent is being reconciled</strong><p>Cancellation is unavailable until the external session correlation is resolved.</p></div>`;
  }
  if (["in_progress", "manager_review", "dev_fixing"].includes(task.status)) {
    return `<form id="stop-form">
      <label>Stop reason
        <textarea name="reason" required maxlength="5000"></textarea>
      </label>
      <div class="actions"><button type="submit" class="button-danger">Request safe stop</button></div>
    </form>`;
  }
  return "";
}

function inspectorMarkup() {
  if (selectedId === "new") {
    return `<div class="inspector-inner">
      <div class="inspector-header"><div><h2>Draft task</h2><p class="task-meta">The Manager will dispatch only after human approval.</p></div></div>
      ${taskForm()}
    </div>`;
  }
  const task = state.tasks.find((candidate) => candidate.id === selectedId);
  if (!task) {
    return `<div class="empty"><div><h2>Select a task</h2><p>Inspect criteria, dependencies, session evidence, review rounds, and the audit trail here.</p></div></div>`;
  }
  if (editing) {
    return `<div class="inspector-inner"><div class="inspector-header"><h2>Edit suggested task</h2>${statusMarkup(task.status)}</div>${taskForm(task)}</div>`;
  }
  const events = state.events.filter((event) => event.task_id === task.id);
  const waiting = state.dispatchPlan.waiting.find((entry) => entry.taskId === task.id);
  return `<article class="inspector-inner">
    <header class="inspector-header">
      <div><h2>${escapeHtml(task.title)}</h2><div class="metadata"><span>${escapeHtml(task.target_project_name)}</span><span>P${task.priority}</span><span>${task.estimate_minutes} min</span><span class="mono">v${task.version}</span></div></div>
      ${statusMarkup(task.status)}
    </header>
    ${message ? `<div class="notice ${message.type === "error" ? "error" : ""}" role="${message.type === "error" ? "alert" : "status"}">${escapeHtml(message.text)}</div>` : ""}
    ${waiting ? `<div class="notice attention-notice"><strong>Dispatch waiting: ${escapeHtml(waiting.reason.replaceAll("_", " "))}</strong><p>${escapeHtml(waiting.blockedBy.map((item) => item.title ?? item.id).join(", "))}</p></div>` : ""}
    <p class="description">${escapeHtml(task.description)}</p>
    <h3>Success criteria</h3>
    <ul class="criteria">${task.criteria.map((criterion) => `<li><span aria-hidden="true">□</span><span>${escapeHtml(criterion.text)}</span></li>`).join("")}</ul>
    <h3>Predicted scope</h3>
    <p class="mono">${escapeHtml(task.scope.join(", "))}</p>
    <h3>Dependencies</h3>
    <p>${task.dependencies.length ? task.dependencies.map((dependency) => `${escapeHtml(dependency.title)} (${escapeHtml(STATUS[dependency.status]?.[0] ?? dependency.status)})`).join("<br>") : "None"}</p>
    ${task.sessions.length ? `<h3>Development session</h3>${task.sessions.map((session) => {
      const prUrl = safeHttpsUrl(session.pr_url);
      return `<div class="notice"><strong>${escapeHtml(session.status)}</strong><div class="task-meta mono">${escapeHtml(session.session_id)}</div>${prUrl ? `<p><a href="${escapeHtml(prUrl)}" target="_blank" rel="noreferrer">Open pull request</a></p>` : ""}${session.last_message ? `<p>${escapeHtml(session.last_message)}</p>` : ""}</div>`;
    }).join("")}` : ""}
    ${task.reviews.length ? `<h3>Manager pre-review</h3>${task.reviews.map(reviewMarkup).join("")}` : ""}
    ${task.feedback.length ? `<h3>Feedback delivery</h3><ul class="audit">${task.feedback.map((feedback) => `<li><code>${escapeHtml(feedback.kind)}</code> · ${escapeHtml(feedback.status)} · attempt ${feedback.attempts}</li>`).join("")}</ul>` : ""}
    ${actionMarkup(task)}
    <h3>Audit trail</h3>
    <ul class="audit">${events.length ? events.map((event) => `<li><code>${escapeHtml(event.type)}</code> by ${escapeHtml(event.actor)} · ${escapeHtml(formatDate(event.created_at))}</li>`).join("") : "<li>No task events loaded.</li>"}</ul>
  </article>`;
}

function render() {
  if (!state) {
    app.innerHTML = `<main class="app-shell"><div class="topbar"><div class="brand"><h1>Agent OS</h1><p>Operational task control</p></div></div><div class="board" aria-label="Loading tasks">${'<div class="skeleton"></div>'.repeat(5)}</div></main>`;
    return;
  }
  const suggestedImprovements = state.improvements.filter(
    (proposal) => proposal.status === "suggested",
  ).length;
  app.innerHTML = `<main class="app-shell">
    <header class="topbar">
      <div class="brand"><h1>Agent OS</h1><p>Operational task control</p></div>
      <nav class="view-tabs" aria-label="Agent OS views">
        <button type="button" data-command="switch-view" data-view="tasks" aria-current="${activeView === "tasks" ? "page" : "false"}">Tasks</button>
        <button type="button" data-command="switch-view" data-view="improvements" aria-current="${activeView === "improvements" ? "page" : "false"}">Improvements${suggestedImprovements ? ` <span>${suggestedImprovements}</span>` : ""}</button>
      </nav>
      ${activeView === "tasks" ? `<label class="search"><span class="sr-only">Search tasks</span><input id="task-search" type="search" placeholder="Search tasks" value="${escapeHtml(filters.query)}"></label>` : '<div class="topbar-spacer"></div>'}
      <label class="theme-control">Theme
        <select id="theme-select" aria-label="Color theme">
          ${[
            ["system", "System"],
            ["light", "Light"],
            ["dark", "Dark"],
          ]
            .map(
              ([value, label]) =>
                `<option value="${value}"${state.preferences?.theme === value ? " selected" : ""}>${label}</option>`,
            )
            .join("")}
        </select>
      </label>
      <button type="button" data-command="refresh-projects" ${pending ? "disabled" : ""}>Refresh projects</button>
      <button type="button" data-command="restart-manager" ${pending ? "disabled" : ""}>Restart manager</button>
      ${activeView === "tasks" ? `<button type="button" class="button-primary" data-command="new-task" ${pending || !state.projects.some((project) => project.active) ? "disabled" : ""}>Add task</button>` : ""}
    </header>
    ${activeView === "tasks" ? summaryMarkup() : improvementSummaryMarkup()}
    ${
      activeView === "tasks"
        ? `<div class="workspace">
      <section class="board" aria-label="Task board" tabindex="0">
        <div class="filters">
          <label>Project<select id="project-filter"><option value="all">All projects</option>${projectOptions(filters.project)}</select></label>
          <label>Dispatch state<select disabled><option>${state.dispatchPlan.ready.length} ready · ${state.dispatchPlan.waiting.length} waiting</option></select></label>
        </div>
        ${message && !selectedId ? `<div class="notice ${message.type === "error" ? "error" : ""}" role="${message.type === "error" ? "alert" : "status"}">${escapeHtml(message.text)}</div>` : ""}
        ${boardMarkup()}
      </section>
      <div
        class="splitter"
        id="workspace-splitter"
        role="separator"
        aria-label="Resize task list and task details"
        aria-orientation="vertical"
        aria-valuemin="${MIN_SPLIT}"
        aria-valuemax="${MAX_SPLIT}"
        aria-valuenow="${normalizeSplit(state.preferences?.splitPercent)}"
        tabindex="0"
        title="Resize task list and task details"
      >
        <div class="splitter-controls" aria-label="Resize panels">
          <button
            type="button"
            class="splitter-nudge"
            data-command="nudge-split-left"
            aria-label="Make task list narrower"
            title="Make task list narrower"
          >‹</button>
          <button
            type="button"
            class="splitter-nudge"
            data-command="nudge-split-right"
            aria-label="Make task list wider"
            title="Make task list wider"
          >›</button>
        </div>
      </div>
      <aside class="inspector" aria-label="Task details" tabindex="0">${inspectorMarkup()}</aside>
    </div>`
        : improvementsMarkup()
    }
    <div class="sr-only" aria-live="polite">${escapeHtml(message?.text ?? "")}</div>
  </main>`;
  app.setAttribute("aria-busy", String(pending));
}

app.addEventListener("click", async (event) => {
  const button = event.target.closest("[data-command]");
  if (!button || pending) return;
  const command = button.dataset.command;
  const task = state.tasks.find((candidate) => candidate.id === selectedId);
  if (command === "switch-view") {
    activeView = button.dataset.view;
    message = null;
    render();
  } else if (command === "open-linked-task") {
    activeView = "tasks";
    selectedId = button.dataset.taskId;
    editing = false;
    message = null;
    render();
  } else if (command === "accept-improvement") {
    const proposal = state.improvements.find(
      (candidate) => candidate.id === button.dataset.proposalId,
    );
    await mutate("accept_improvement", {
      proposalId: proposal.id,
      expectedVersion: proposal.version,
    });
  } else if (command === "select") {
    selectedId = button.dataset.taskId;
    editing = false;
    message = null;
    render();
  } else if (command === "new-task") {
    selectedId = "new";
    editing = false;
    message = null;
    render();
    document.querySelector('[name="title"]')?.focus();
  } else if (command === "cancel-edit") {
    if (selectedId === "new") selectedId = null;
    editing = false;
    render();
  } else if (command === "edit-task") {
    editing = true;
    render();
    document.querySelector('[name="title"]')?.focus();
  } else if (command === "refresh-projects") {
    await mutate("refresh_projects");
  } else if (command === "restart-manager") {
    await mutate("restart_manager");
  } else if (
    command === "nudge-split-left" ||
    command === "nudge-split-right"
  ) {
    const current = normalizeSplit(
      document.documentElement.style.getPropertyValue("--aos-list-pane"),
    );
    const direction = command === "nudge-split-left" ? -8 : 8;
    const splitPercent = applySplit(current + direction);
    await mutate("set_split", { splitPercent });
  } else if (command === "approve-task") {
    await mutate("approve_task", { taskId: task.id, expectedVersion: task.version });
  } else if (command === "deny-task") {
    await mutate("deny_task", { taskId: task.id, expectedVersion: task.version });
  } else if (command === "cancel-task") {
    await mutate("cancel_task", { taskId: task.id, expectedVersion: task.version });
  } else if (command === "human-approve") {
    await mutate("human_approve", { taskId: task.id, expectedVersion: task.version });
  } else if (command === "retry-task") {
    await mutate("retry_task", { taskId: task.id, expectedVersion: task.version });
  } else if (command === "decide-amendment") {
    await mutate("decide_amendment", {
      amendmentId: button.dataset.amendmentId,
      decision: button.dataset.decision,
      expectedVersion: task.version,
    });

    function beginSplitDrag(kind, id, splitter) {
      const workspace = splitter.closest(".workspace");
      splitDrag = {
        kind,
        id,
        rect: workspace.getBoundingClientRect(),
      };
      document.body.classList.add("is-resizing");
    }

    function updateSplitDrag(clientX) {
      if (!splitDrag) return;
      applySplit(splitFromPointer(clientX, splitDrag.rect));
    }

    function finishSplitDrag(clientX) {
      if (!splitDrag) return;
      const splitPercent = splitFromPointer(clientX, splitDrag.rect);
      splitDrag = null;
      document.body.classList.remove("is-resizing");
      mutate("set_split", { splitPercent });
    }

    app.addEventListener("mousedown", (event) => {
      const splitter = event.target.closest("#workspace-splitter");
      if (
        !splitter ||
        event.target.closest(".splitter-nudge") ||
        event.button !== 0
      ) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      beginSplitDrag("mouse", "mouse", splitter);
    });

    window.addEventListener("mousemove", (event) => {
      if (splitDrag?.kind !== "mouse") return;
      event.preventDefault();
      updateSplitDrag(event.clientX);
    });

    window.addEventListener("mouseup", (event) => {
      if (splitDrag?.kind !== "mouse") return;
      event.preventDefault();
      finishSplitDrag(event.clientX);
    });

    app.addEventListener(
      "touchstart",
      (event) => {
        const splitter = event.target.closest("#workspace-splitter");
        const touch = event.changedTouches[0];
        if (!splitter || event.target.closest(".splitter-nudge") || !touch) return;
        event.preventDefault();
        beginSplitDrag("touch", touch.identifier, splitter);
      },
      { passive: false },
    );

    window.addEventListener(
      "touchmove",
      (event) => {
        if (splitDrag?.kind !== "touch") return;
        const touch = Array.from(event.changedTouches).find(
          (candidate) => candidate.identifier === splitDrag.id,
        );
        if (!touch) return;
        event.preventDefault();
        updateSplitDrag(touch.clientX);
      },
      { passive: false },
    );

    window.addEventListener("touchend", (event) => {
      if (splitDrag?.kind !== "touch") return;
      const touch = Array.from(event.changedTouches).find(
        (candidate) => candidate.identifier === splitDrag.id,
      );
      if (!touch) return;
      finishSplitDrag(touch.clientX);
    });

    window.addEventListener("touchcancel", () => {
      if (splitDrag?.kind !== "touch") return;
      splitDrag = null;
      document.body.classList.remove("is-resizing");
      applySplit(state?.preferences?.splitPercent);
      render();
    });

    app.addEventListener("dblclick", (event) => {
      if (!event.target.closest("#workspace-splitter")) return;
      const splitPercent = applySplit(DEFAULT_SPLIT);
      mutate("set_split", { splitPercent });
    });

    app.addEventListener("keydown", (event) => {
      if (event.target.id !== "workspace-splitter" || pending) return;
      const current = normalizeSplit(
        document.documentElement.style.getPropertyValue("--aos-list-pane"),
      );
      let next = current;
      if (event.key === "ArrowLeft") next = current - 2;
      else if (event.key === "ArrowRight") next = current + 2;
      else if (event.key === "Home") next = MIN_SPLIT;
      else if (event.key === "End") next = MAX_SPLIT;
      else return;
      event.preventDefault();
      const splitPercent = applySplit(next);
      mutate("set_split", { splitPercent });
    });
  } else if (command === "remove-failed-dependency") {
    await mutate("remove_failed_dependency", {
      taskId: task.id,
      dependencyId: button.dataset.dependencyId,
      expectedVersion: task.version,
    });
  } else if (command === "confirm-cancellation") {
    await mutate("confirm_cancellation", {
      taskId: task.id,
      expectedVersion: task.version,
    });
  } else if (command === "resolve-external") {
    await mutate("resolve_external_reconciliation", {
      taskId: task.id,
      expectedVersion: task.version,
    });
  }
});

app.addEventListener("input", (event) => {
  if (event.target.id === "task-search") {
    filters.query = event.target.value;
    render();
    document.querySelector("#task-search")?.focus();
  }
});

app.addEventListener("change", (event) => {
  if (event.target.id === "project-filter") {
    filters.project = event.target.value;
    render();
  } else if (event.target.id === "theme-select") {
    const theme = event.target.value;
    applyTheme(theme);
    mutate("set_theme", { theme });
  }
});

app.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (pending) return;
  const form = event.target;
  if (form.id === "task-form") {
    const data = new FormData(form);
    const task = state.tasks.find((candidate) => candidate.id === selectedId);
    const input = {
      title: data.get("title"),
      description: data.get("description"),
      targetProjectId: data.get("targetProjectId"),
      priority: Number(data.get("priority")),
      estimateMinutes: Number(data.get("estimateMinutes")),
      scopes: String(data.get("scopes"))
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean),
      criteria: String(data.get("criteria"))
        .split("\n")
        .map((item) => item.trim())
        .filter(Boolean),
      dependencyIds: data.getAll("dependencyIds"),
    };
    if (form.dataset.mode === "edit") {
      const result = await mutate("update_task", {
        ...input,
        taskId: task.id,
        expectedVersion: task.version,
      });
      if (result) editing = false;
    } else {
      const result = await mutate("create_task", input);
      if (result?.task?.id) selectedId = result.task.id;
    }
    render();
  } else if (form.id === "comment-form") {
    const task = state.tasks.find((candidate) => candidate.id === selectedId);
    const data = new FormData(form);
    await mutate("human_comment", {
      taskId: task.id,
      expectedVersion: task.version,
      comment: data.get("comment"),
    });
  } else if (form.id === "stop-form") {
    const task = state.tasks.find((candidate) => candidate.id === selectedId);
    const data = new FormData(form);
    await mutate("request_stop", {
      taskId: task.id,
      expectedVersion: task.version,
      reason: data.get("reason"),
    });
  } else if (form.id === "override-form") {
    const task = state.tasks.find((candidate) => candidate.id === selectedId);
    const data = new FormData(form);
    await mutate("override_review_cap", {
      taskId: task.id,
      expectedVersion: task.version,
      justification: data.get("justification"),
    });
  } else if (form.classList.contains("reject-improvement-form")) {
    const data = new FormData(form);
    await mutate("reject_improvement", {
      proposalId: form.dataset.proposalId,
      expectedVersion: Number(form.dataset.version),
      reason: data.get("reason"),
    });
  }
});

render();
fetchState().catch((error) => {
  message = { type: "error", text: error.message };
  state = {
    projects: [],
    tasks: [],
    improvements: [],
    events: [],
    preferences: { theme: "system", splitPercent: DEFAULT_SPLIT },
    dispatchPlan: { ready: [], waiting: [] },
    generatedAt: new Date().toISOString(),
  };
  render();
});

const events = new EventSource(`/events?token=${encodeURIComponent(token)}`);
events.addEventListener("state", () => {
  fetchState().catch((error) => {
    message = { type: "error", text: error.message };
    render();
  });
});
events.onerror = () => {
  message = { type: "error", text: "Live updates disconnected; the browser will retry automatically." };
  render();
};
