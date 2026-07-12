# Agent OS

Agent OS is a project-scoped GitHub Copilot App Canvas extension and custom Manager agent for durable, human-governed parallel development. The Manager drafts or receives tasks, the Canvas provides approval and review boundaries, and approved work is dispatched to isolated Copilot project sessions only when dependencies and predicted scopes allow it.

## Architecture

```text
Human
  │
  ▼
Agent OS Canvas (loopback HTTP + SSE)
  │ persists first, then session.send()
  ▼
SQLite durable reducer ◄──────── Agent OS extension tools
  ▲                                  │
  │                                  ▼
Manager custom agent ─────── App project/session/GitHub tools
                                      │
                                      ▼
                              Dev sessions / worktrees / PRs
```

- `.github/extensions/agent-os-dashboard/extension.mjs` registers the Canvas and Manager-facing tools with `@github/copilot-sdk`.
- `src/store.mjs` is the shared, dependency-free data-access layer used by the extension, CLI, tests, and simulation.
- `migrations/001_initial.sql` defines the core state, `002_reconciliation.sql` adds dispatch intents and feedback delivery, `003_handoff_generations.sql` migrates generation-aware recovery, `004_dispatch_quiescence.sql` stores repeated correlation checks, `005_canonical_sessions.sql` tracks canonical ownership and stop targets, and `006_improvement_proposals.sql` adds the Level 4 advisory proposal lifecycle.
- `src/dashboard-server.mjs` serves one loopback-only renderer per open Canvas instance and exposes a token-protected JSON API plus SSE.
- `.github/agents/agent-os-manager.agent.md` is the stateless/idempotent Manager playbook.
- `.agent-os/state.sqlite` is the runtime database. It is intentionally gitignored and is never keyed by Canvas `instanceId`.

Node 24 or newer is required because the implementation uses the built-in `node:sqlite` module. No package installation or extension-local `node_modules` is required; the Copilot runtime resolves `@github/copilot-sdk`.

## Setup

1. Open this repository as a GitHub Copilot App project session.
2. Reload extensions so `.github/extensions/agent-os-dashboard/extension.mjs` is discovered.
3. Select the **Agent OS Manager** custom agent for the coordinating session.
4. Open the `agent-os-dashboard` Canvas.
5. Choose **Refresh projects**. The action is persisted and wakes the Manager; the Manager calls the app's `list_projects` tool and writes the resulting catalog with `agent_os_sync_projects`.

Useful local commands:

```powershell
npm run state
npm run check
npm test
npm run simulate
npm run verify
```

## Manager-session workflow

The Manager begins every turn with `agent_os_get_state` and ends by reading state again. Conversation history is not state.

Default model policy:

- Manager: Claude Opus 4.8, high reasoning
- Developer: GPT-5.6 Sol, high reasoning
- Independent review: Claude Opus 4.8, high reasoning

Custom-agent frontmatter selects the Manager model, while the app controls Manager reasoning effort separately. Developer sessions and review sub-agents receive `reasoning_effort: high` explicitly.

1. The Manager uses `agent_os_draft_task` to persist a suggested task with a target project, priority, estimate, predicted scopes, dependencies, and explicit success criteria. Humans can also add or edit suggested tasks in the Canvas.
2. Human approval changes `suggested -> approved`.
3. The Manager reads the dispatch plan and atomically persists a deterministic dispatch intent/correlation with `agent_os_dispatch_control(mode: "prepare")`.
4. Before `create_session`, the Manager searches for the persisted correlation, marks `create_started` with a conservative deadline, and creates only when absent. Crash recovery waits for creation heartbeat/deadline quiescence, persists two exact negative searches separated by a fixed grace interval, and only then permits abandonment. Late results are attached into stop-required reconciliation rather than orphaned.
5. Notifications and session inspection are persisted through `agent_os_session_update`. Initial handoff generation is `0`. Remediation increments a task generation; feedback must be acknowledged and a fresh matching-generation handoff must arrive before `manager_review`. Stale/repeated notifications are audited no-ops.
6. The Manager first creates a deterministic per-criterion evidence checklist, then launches a fresh different-model code review. Structured results are persisted with `agent_os_review_control(mode: "submit_review")`.
7. Passing/warning results advance to `human_review`. Failed review evidence and human comments enter a durable claim/ack outbox. Only failed rounds count toward the cap; the second failure requires an explicit audited human override.
8. Live external work cannot be directly cancelled. A safe-stop request is delivered and acknowledged, the Manager confirms the session stopped, and only then can the human finalize cancellation.
9. Human approval advances to `merging`; only a confirmed supported merge operation can advance to `done`.

All Manager mutation keys follow `manager:<task-or-global>:<operation>:<source-event-or-attempt>`. Retrying the same logical operation reuses the key and returns the prior result without changing state again.

## Level 4 retrospective loop

Level 4 is an advisory hill-climbing loop over the durable store. On terminal/merge events and the periodic heartbeat, the Manager calls `agent_os_propose_improvement`. The store reads audit events, review rounds, tasks, and sessions—never conversation history—and deterministically extracts:

- first-review failure rates by recurring criterion
- clustered remediation reasons and review uncertainties
- PR-time scope collisions missed by predicted scopes
- estimate drift between estimated minutes and completed duration
- stale and blocked hotspots

The store hashes the evidence event window into `manager:global:improvement:<window-digest>`. Repeating the same window is an idempotent no-op, proposals are capped at five, and every proposal contains concrete audit event IDs, a git-tracked governance target, a proposed change, and a baseline metric.

The loop has only two powers: **suggest** and **measure**. It cannot edit prompts, criteria, templates, or heuristics. A human explicitly accepts or rejects each proposal in the Canvas. Rejection is terminal and changes no governance file. Acceptance records the baseline and atomically creates a normal `suggested` task scoped to the target file. That task must still pass human task approval, dispatch, independent Manager review, human merge approval, and a reviewed merge.

Later retrospectives reconcile the generated task: a merged task marks the proposal `applied`; a denied/cancelled task marks it `rejected`. After the configured number of subsequent completed tasks, Agent OS re-measures the same metric and surfaces the observed value, sample size, evidence event IDs, and whether it improved. It never infers progress from prose or agent confidence.

## Dashboard

The Canvas provides **Tasks** and **Improvements** views. Tasks are grouped into Proposed, Running, Review, Attention, and Completed phases instead of equal kanban columns. Filters, search, task forms, and the inspector are keyboard accessible and responsive. The inspector shows:

- project, priority, estimate, version, and durable status
- criteria, dependencies, predicted scopes, and dispatch waiting reasons
- app session, branch, PR, and developer handoff
- structured Manager review evidence and uncertainty
- pending criterion amendment decisions
- task audit trail and legal human actions

The Improvements view lists target files, proposed changes, evidence checklists, baseline/remeasurement data, linked governed tasks, and explicit **Accept and draft task** / **Reject proposal** controls. Available human actions remain contextual: create/edit/approve/deny, cancel, comment, approve for merge, accept/reject a criterion amendment or improvement, retry blocked/stale work, refresh projects, and restart the Manager reducer.

The top bar includes a persistent **System / Light / Dark** theme selector. System follows Copilot host tokens; explicit modes use accessible restrained palettes. Theme changes are UI-only durable settings and do not wake the Manager.

Workflow color is deliberately sparse: olive marks active work, blue marks review, amber marks attention, green marks completion/pass evidence, and red is reserved for failures. Unselected task rows remain neutral; phase color appears primarily in state symbols, counts, badges, selected rows, and review evidence.

On desktop, use the divider's sticky left/right buttons to resize the task list and inspector; they remain centered in the viewport while long task details scroll. Dragging is also supported where the Canvas host delivers continuous pointer movement. The separator is keyboard accessible: Left/Right adjusts by 2%, Home/End selects the limits, and double-click resets it. The saved split applies to every Canvas instance; narrow layouts remain stacked.

The Canvas also declares `apply_dashboard_action`, which routes those same validated mutations through the Canvas runtime for agent-driven operation without opening a separate browser. Human approval, denial, criterion, cancellation, and merge boundaries still require an explicit user instruction.

## State machine

```text
suggested → approved → dispatching → in_progress → manager_review
    │           │            │              │             │
    ├ denied    └ blocked     └ blocked      ├ blocked     ├ dev_fixing ─┐
    └ cancelled              └ stale         ├ stale       └ needs_human│
                                               └ needs_human              │
                                                                            │
manager_review → human_review → merging → done                              │
                       │           ├ blocked                                 │
                       ├ dev_fixing └ needs_human                            │
                       └ needs_human                                         │
                              ▲                                              │
                              └──────────────────────────────────────────────┘
```

The reducer validates every transition. `blocked`, `stale`, and `needs_human` retain a safe resume state. Terminal states are `done`, `denied`, and `cancelled`.

## Parallelism and conflicts

The dispatch plan sorts approved work by priority and creation time, requires every dependency to be `done`, and prevents concurrent work when normalized predicted scopes overlap. Scope matching includes identical paths, parent/child paths, and `/**` prefixes. This is only a scheduling heuristic.

At PR time the Manager must inspect actual changed files and base status. Real collisions are serialized, and the later dev session receives the rebase/conflict work. A conflicted PR cannot enter human review.

## Recovery

- **Restart:** Open a new Manager session or use **Restart manager**. The Manager reconstructs work exclusively from SQLite.
- **Duplicate invocation:** Stable operation keys return the original result with `idempotent: true`.
- **Concurrent dispatch:** `BEGIN IMMEDIATE`, task versions, leases, and pre-call dispatch correlations prevent duplicate dispatch. Expired original owners can still finalize known successful sessions; new owners must reconcile by correlation.
- **SQLite contention:** a bounded busy timeout waits for short writer conflicts and then returns a retryable `database_busy` error. Retrying uses the same operation key.
- **Stale session:** Heartbeat scans move abandoned running work to `stale`; retry is explicit.
- **Crash before session creation:** the intent records creation start, heartbeat, and deadline. Two durable negative searches after quiescence are required for abandonment. Explicit retry remains disabled during a late-result grace window.
- **Late external result:** a late correlation is attached and tracked, competing prepared intents are suppressed, scope remains reserved, and durable stop feedback is queued for the late duplicate only. A valid live replacement remains canonical and determines restored state.
- **Wake failure:** The Canvas persists the action first and returns a visible `manager_wake_failed` error with `persisted: true`. Restarting the Manager safely resumes it.
- **Criterion change:** The task enters `needs_human` until acceptance or rejection; the original criterion remains unchanged until acceptance.
- **Feedback delivery:** manager failures, human comments, and stop requests use durable pending/claimed/delivered states. Claims expire for recovery; acknowledgement records a delivery receipt.
- **Handoff freshness:** remediation feedback and developer handoffs share a monotonically increasing generation. Pending feedback, old generation notifications, and repeated ready signals cannot advance review.
- **Session monotonicity:** terminal session states reject delayed updates. A verified correction requires an explicit audited reconciliation reason.
- **Terminal task reconciliation:** evidence of a live session on a done/cancelled task moves it to needs-human reconciliation and queues a stop; terminal task state is restored only after resolution.
- **Merge terminality:** merge completion atomically marks the canonical session merged. Unexpected noncanonical sessions are stopped through reconciliation before the task can become done.
- **Nested attention:** blocked/stale/needs-human transitions preserve the original operational resume state rather than overwriting it with another attention state.
- **Review loop:** Two failed Manager rounds cap subjective remediation. Generic retry cannot bypass the cap; a human override requires an audited justification.
- **Retrospective replay:** Evidence-window digests prevent duplicate proposals; accepted outcomes and measurements are reconstructed from durable task/event state.

Use `npm run state` for an inspectable snapshot. The intentionally small CLI supports only `state`, `plan`, and `health`.

## Security boundaries

- Renderer servers bind only to `127.0.0.1` on ephemeral ports.
- Every request validates `Host` against `127.0.0.1:<port>` or `localhost:<port>` before routing, preventing DNS-rebinding access to the token-bearing renderer.
- Every state, health, SSE, and mutation request requires a random per-instance bearer token.
- Mutations reject foreign `Origin` values, accept only JSON, and cap request bodies.
- The renderer uses a restrictive Content Security Policy and does not load remote scripts, styles, fonts, or images.
- SQL values are parameterized; state mutations are schema/domain validated and audited.
- Extension stdout remains reserved for SDK JSON-RPC. Runtime errors use `session.log`.
- No secrets are stored by the schema or committed by this repository.

The token protects the loopback API from ordinary cross-origin web pages. As with any local extension, a process running as the same OS user can inspect local memory/files and is outside this boundary.

## Platform boundaries and limitations

- Extension code cannot directly enumerate app projects or create/merge project sessions. Project refresh and orchestration are deliberately Manager-mediated through app tools.
- A merge is recorded only after a supported GitHub/App primitive confirms it. If the current runtime exposes no merge primitive, the Manager must escalate to `needs_human`; Agent OS never fakes a merge.
- Canvas registration is an experimental SDK surface and may require updates with future Copilot SDK changes.
- `node:sqlite` is currently marked experimental by Node 24, although the synchronous API used here is available without native dependencies.
- Predicted scopes reduce collisions but cannot replace PR-time diff, rebase, and conflict checks.

Denied or cancelled dependencies are unsatisfiable rather than merely incomplete. Approved dependents move to an audited `blocked` state; the dashboard requires a human to remove each failed edge explicitly before returning the task to `approved`.
- `.impeccable/live/config.json` is intentionally absent: this Canvas serves generated HTML plus static assets from an extension loopback server, not an injectable framework HTML entry.
