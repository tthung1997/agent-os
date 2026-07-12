# Agent OS Design System

## Overview

Agent OS is a restrained operational workspace embedded in the GitHub Copilot App. The physical scene is a developer using the dashboard for hours in mixed office light, moving repeatedly between task triage, progress inspection, and review. The interface therefore follows the host theme rather than imposing light or dark mode, minimizes decorative surface changes, and keeps attention on state and evidence.

## Color

### Strategy

Restrained. Host semantic theme tokens own background, text, border, and focus behavior. Product state uses a small semantic vocabulary and always includes a text label or symbol.

### Canvas tokens

```css
:root {
  --aos-bg: var(--background-color-default, oklch(1 0 0));
  --aos-surface: var(--background-color-muted, oklch(0.965 0 0));
  --aos-ink: var(--text-color-default, oklch(0.22 0.012 113));
  --aos-muted: var(--text-color-muted, oklch(0.48 0.01 113));
  --aos-border: var(--border-color-default, oklch(0.86 0 0));
  --aos-focus: var(--color-focus-outline, oklch(0.58 0.15 113));
  --aos-primary: var(--color-focus-outline, oklch(0.58 0.15 113));
}
```

The olive fallback is the generated brand seed adapted to a readable product accent. It appears only when the host does not supply semantic tokens. Success, warning, error, and information treatments use the host's documented true-color tokens with low-chroma surface tints and explicit labels.

### Theme modes

The dashboard offers **System**, **Light**, and **Dark** modes. System follows the Copilot host semantic tokens. Explicit Light and Dark modes use restrained OKLCH neutrals with the same olive action accent, preserving hierarchy and non-color state cues across modes. The preference is stored in the durable Agent OS database, applies before the stylesheet paints, and is shared by every dashboard instance.

### Semantic color dosage

Color remains under roughly 10% of the interface. Neutral surfaces carry the workspace; color appears only where it improves operational scanning:

- Olive: proposed, dispatchable, and running work
- Blue: Manager and human review
- Amber: blocked, stale, needs-human, and waiting states
- Green: completed work and passing evidence
- Red: failed evidence and destructive/error feedback

Selected task rows receive a low-chroma phase tint and full hairline border. Unselected rows stay neutral, with only the leading state symbol carrying color.

## Typography

Use the host sans stack (`--font-sans`) for all interface text and the host mono stack (`--font-mono`) for identifiers, operation keys, branches, and timestamps. Use a fixed compact scale:

- Page title: 20px / 28px, semibold
- Section title: 15px / 22px, semibold
- Body: host `--text-body-medium`, normally 14px / 20px
- Compact metadata: 12px / 17px
- Code and identifiers: host `--text-code-inline`

Prose is capped at 72 characters. Tables and operational metadata may run wider.

## Layout

The dashboard uses a compact top command bar with standard Tasks/Improvements navigation, a status summary strip, and a two-region task work area: the board/list and a persistent details inspector. At narrow widths the inspector becomes an in-flow section rather than a modal. Status groups are meaningful workflow phases, not arbitrary equal columns:

- Proposed
- Running
- Review
- Attention
- Completed

The board uses list density rather than large cards. Rows have one border, one state marker, a task title, project, priority, and the next required action.

On desktop, a keyboard-focusable vertical separator resizes the task list between 30% and 70% of the workspace. Sticky left/right controls remain centered in the viewport while long details scroll and provide reliable 8% adjustments in Canvas hosts that intercept continuous drag movement. Dragging remains supported where available; arrow keys adjust in 2% increments, Home/End select limits, and double-click restores the 58% default. The preference is durable and shared across Canvas instances. Below 820px, the layout stacks and the separator disappears.

The Improvements view is a single readable evidence stream rather than a card grid. Each proposal uses a full-width row with target/status, rationale, proposed change, evidence checklist, baseline and measured outcome, linked task, and explicit human actions. This keeps comparison linear and prevents advisory suggestions from visually competing with operational work.

## Components

- **Task row:** semantic button-like row with title, non-color state label, project, priority, estimate, and dependency/scope summary.
- **State badge:** restrained text badge with an icon or symbol; never color-only.
- **Inspector:** task details, criteria checklist, dependencies, sessions, review evidence, audit trail, and context-appropriate actions.
- **Forms:** native inputs, textareas, and selects with always-visible labels, inline validation, and optimistic-concurrency errors that preserve entered data.
- **Notice:** full-border informational or error surface with a concise recovery instruction.
- **Skeleton:** neutral loading rows matching final geometry.
- **Empty state:** explains how to refresh projects and draft the first task.
- **View tabs:** familiar top-bar navigation with `aria-current`, a compact pending-proposal count, and no decorative motion.
- **Improvement row:** a semantic article with concrete event evidence, target file, metric provenance, governed-task link, and accept/reject boundary.

## Interaction

All controls expose native keyboard behavior. Selection updates the inspector and moves focus only when the user explicitly opens or creates a task. Mutations disable their initiating control while pending and announce outcomes in a polite live region. Destructive or boundary actions use direct labels such as “Deny task,” “Approve for merge,” “Accept and draft task,” and “Reject proposal.” Improvement rejection requires an inline reason; acceptance remains in context and exposes the linked normal task.

SSE updates preserve current selection and form drafts. Version conflicts show the newer task version and require the user to reapply the change; the interface never silently overwrites.

## Motion

Transitions are limited to 150–200ms opacity and transform changes for the inspector and status feedback. No page-load choreography or decorative motion. Under `prefers-reduced-motion: reduce`, transitions and smooth scrolling are removed.

## Accessibility

Use semantic landmarks, headings, forms, lists, tables where appropriate, `aria-current` for selected task rows and active views, `aria-live` for asynchronous outcomes, and minimum 44px touch targets for primary actions on narrow layouts. Evidence checkmarks always accompany event IDs and event types; proposal and task states always have text labels. Focus rings use the host focus token and remain visible in every theme. The layout supports keyboard-only use, 200% zoom, high contrast, and reduced motion.
