# Looper Principles

Looper is a small Bun and TypeScript TUI for building and running agent
workflows. These principles are the source of truth for future changes.

## 1. Elegance Over Cleverness

Prefer code that reads directly over code that is overly abstract or feature
dense. A good implementation should make the core idea obvious from the shape of
the functions.

Keep modules small and responsibilities clear. Avoid adding machinery unless it
removes real complexity from the existing system.

## 2. One Scheduler: Global Reconcile

Execution is one global reconcile loop:

1. Find every pending node whose blockers are satisfied.
2. Start all of them.
3. When any node finishes, recompute readiness from scratch.

This React-style diff is the whole scheduler. Do not add recursive node runners,
per-node schedulers, persistent ready queues, or hidden graph state unless there
is a compelling reason.

## 3. A Flat Graph Is the Model

The workflow model is a flat list of nodes connected by blockers. One field
expresses sequences, parallel fan-out, joins, and checkpoints.

Every node has a short public id (`1`, `2`, `3`, ...). Users reference these ids
in blockers, prompts, logs, and the UI. Preserve that property.

Titles are optional metadata. They may help humans navigate, but they should not
replace ids or prompts.

## 4. Blockers Define Readiness

A node runs when all of its effective blockers are completed. Zero blockers means
it can start immediately. Multiple blockers mean a join.

The `all` blocker is a checkpoint sentinel, not a fake node. It defers a node
until every non-downstream node has completed, without waiting for nodes that
depend on the checkpoint.

Every structural edit must preserve an acyclic graph.

## 5. Pure Core, Impure Edges

Keep graph logic pure:

- `tree.ts`: data model, edit operations, validation, layout, TOML
- `engagement.ts`: conversation strategy decisions
- `workflow.ts`: task-loop-to-tree generation

Keep IO at the edges:

- `agent/`: process execution and CLI parsing
- `run.ts`: async orchestration and run-state persistence
- `tui/`: input, rendering, and calls into pure edit operations

Business logic should not live in the TUI.

## 6. Agents Are Swappable

The runner talks to agents only through the `Agent` interface. Codex, Cursor, and
Claude differences belong behind that interface.

Adding a new agent should not require changes to the graph model, scheduler, TUI
editor, or engagement policy.

Normalize agent output into common events and outcomes before it reaches the
runner or UI.

## 7. Engagement Is a Policy

Conversation handling is per node:

- `new`: fresh conversation with upstream output injected
- `share`: resume the primary upstream conversation when supported
- `auto`: share until context usage crosses the configured threshold, then start
  fresh with injection

If an agent cannot resume, shared strategies degrade to fresh conversations with
upstream context injected.

## 8. Workflows Compile to Trees

The self-improving loop is not a second engine. It compiles to a normal tree:

`plan -> task/review -> task/review -> ... -> final review`

Review and retry happen inside a node run. They should not introduce a separate
scheduler.

## 9. The TUI Is the Primary Authoring Surface

The modal editor is the main way to build trees. TOML is the durable storage
format, but hand-editing TOML is secondary.

Editor actions should call pure tree operations. Keybindings should remain small,
memorable, and documented in the footer.

The graph visualization should communicate dependency structure clearly:

- left-to-right layers
- compact spacing
- connector lines between real node blockers
- prompts always visible on cards
- titles optional and hidden by default
- truncation uses `...` while preserving a little tail context

Keyboard navigation should agree with what is rendered.

## 10. TOML Is the Artifact

Trees and task loops are stored as readable TOML. The editor should save stable,
understandable TOML using public node ids.

On load, user-friendly references such as exact titles may be resolved to ids.
The saved form should remain explicit.

Run state may be persisted as a small sidecar JSON file, but the tree TOML is the
primary artifact.

## 11. Parallelism Falls Out of the Graph

Nodes with satisfied blockers can run together. Linear chains serialize
naturally. Joins wait naturally.

Do not add explicit parallel/serial flags when blocker structure already
expresses the behavior.

## 12. Verify Behavior, Not Just Compilation

Changes should pass formatting, type checking, and tests. Behavior that defines
the model should have focused tests:

- id allocation
- cycle rejection
- blocker deletion
- layout ordering
- `all` checkpoint readiness
- engagement strategy decisions
- connector rendering behavior
- workflow generation

For agent-facing changes, verify against a small throwaway graph before trusting
the UI.
