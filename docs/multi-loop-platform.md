# Multi-loop platform contract

Status: implementation contract for the production-line dashboard. Shared TypeScript
symbols live in `packages/looper/src/multi-loop/contracts.ts`.

## Scope and ownership

The tree TOML remains the authored artifact, `run.ts` remains the execution edge, and
the existing `Engine.drive()` global `ready() -> start()` reconcile remains the only
node scheduler. A dashboard refresh loop observes state; it never starts ready nodes.
Running several loops means several isolated engine instances, each using that same
reconcile algorithm. It does not introduce a dashboard scheduler, per-node scheduler,
or persistent ready queue.

The platform layer owns registry discovery, durable loop/message state, status
projection, and answer routing. The TUI owns only ephemeral view state and delegates
all reads and mutations through `LoopWorkspaceSource` and backend commands. Render
components must not parse TOML/JSON, watch files, derive statuses, or resume agents.

This phase does not implement the dashboard or multi-loop runner. It freezes their
shared vocabulary and invariants.

## Registry, discovery, and identity

The workspace root is the resolved `-C/--cwd` (the process cwd by default). Registry
data lives at `<root>/.looper/registry.json`; per-loop platform state lives at
`<root>/.looper/loops/<loop-id>.json`. Existing `.looper/run-N/` plan directories and
adjacent `<tree-basename>.run.json` sidecars keep their current meanings.

Registry v1 is JSON with snake_case keys:

```json
{
  "schema_version": 1,
  "revision": 4,
  "loops": [
    {
      "id": "4af27a80-64fd-4bbb-a803-b43a99f23f50",
      "tree_path": "looper.toml",
      "registered_at": "2026-08-08T20:00:00.000Z",
      "updated_at": "2026-08-08T20:00:00.000Z"
    }
  ]
}
```

- A new id is a lowercase UUID v4. It is opaque and stable; titles and paths are not
  identities. Id uniqueness is scoped to one workspace registry.
- `tree_path` is relative with `/` separators when the tree is beneath the workspace
  root and absolute otherwise. Snapshots expose an absolute `treePath`.
- Existing paths are deduplicated by platform `realpath` without lowercasing. Missing
  paths use normalized lexical resolution. The earliest registered entry wins.
- An app-mediated move updates `tree_path` without changing the id. An unobserved
  external delete/move leaves a stale card; a newly discovered destination receives a
  new id. Do not guess identity from inode, contents, title, or basename.
- Display name is nonblank tree `title`, otherwise the tree filename without its final
  extension. Duplicate names are allowed; cards always retain path/id context.
- Discovery reads explicit registry entries first, then only immediate-root legacy
  names `looper.toml` and `looper-<positive-integer>.toml`, in lexical order. It does
  not recursively scan or treat arbitrary TOML as a loop. Temporary/hidden files are
  ignored. A successfully opened explicit `edit`, `new`, or `run` tree may be added
  idempotently; registry failure must not break that legacy command.

When no registry exists, discovery returns legacy candidates and persists their new
ids on the first registry mutation. It never rewrites their TOML. A new per-loop state
document may be seeded from the existing adjacent `.run.json` sidecar:

- any failed node -> `failed`;
- a nonempty tree with every node completed -> `completed`;
- any legacy `running` node without a live owner -> `interrupted` (the explicit
  single-loop loader may continue its historical reset-to-pending behavior);
- otherwise -> `idle` with the surviving node counts.

Unknown/missing legacy fields retain existing defaults. Session/output/branch data
continues to live in the run sidecar. Migration is lazy, idempotent, and never deletes
or changes a legacy file. Unsupported future schema versions are reported and left
untouched.

Explicit `edit`, `new`, `run`, `loop`, `plan`, and `--headless` behavior remains
available. In particular, an explicit path still opens/runs that one loop and
`statePathFor()` stays unchanged. The dashboard may become the no-command launch
route without routing explicit commands through dashboard state.

## Durable loop state and status

The v1 per-loop document is the snake_case wire form of `LoopStateDocument`:

```json
{
  "schema_version": 1,
  "loop_id": "4af27a80-64fd-4bbb-a803-b43a99f23f50",
  "revision": 7,
  "runtime": {
    "phase": "waiting",
    "run_id": "run-12",
    "tree_revision": "<sha256 of normalized TOML>",
    "progress": {
      "total": 4,
      "pending": 2,
      "running": 0,
      "waiting": 1,
      "completed": 1,
      "failed": 0
    },
    "updated_at": "2026-08-08T20:03:00.000Z"
  },
  "messages": []
}
```

All progress counts are nonnegative safe integers and sum to `total`. Waiting is a
node lifecycle state, not completion or failure, so its blockers remain unsatisfied.
The overall phase is `running` while any task/process is active (even if another node
waits), and `waiting` only when no task is active and an open question remains.
`tree_revision` detects a state/tree mismatch. A `running` document carries a lease
(`owner_id`, `acquired_at`, `heartbeat_at`); `waiting` is durable across process exit
and needs no live lease. The implementation must define and test one lease timeout,
and refresh must classify an expired active lease as `interrupted` rather than
displaying a permanent spinner.

`LoopStatus` is a projection, not a separately writable fact. Every reader and writer
uses `deriveLoopStatus()` with this exact precedence:

| Priority | Status | Conditions |
| --- | --- | --- |
| 1 | `error` | Missing/invalid tree; malformed/unsupported state; tree revision conflict that cannot be reconciled; invalid progress/lifecycle invariant; failed node/runtime; interrupted/stale active lease; stale question; or resume failure. |
| 2 | `needs-user-input` | At least one node is waiting with an `open` question; the runtime may also have concurrent live work. |
| 3 | `running` | Runtime has a live owner, or a submitted answer is being dispatched by that live owner. |
| 4 | `done` | Nonempty current tree is fully completed, or a consistent `completed` terminal record says so. |
| 5 | `draft` | Empty/new tree, no run state, or a consistent partially completed resumable state with no active work. |

Error wins over an outstanding question, a question wins over concurrent work, and
running wins over terminal-looking progress. Terminal fallback when no trustworthy
phase exists is: failed count -> `error`; nonempty all-completed -> `done`; stale
running/waiting counts -> `error`; otherwise `draft`. An empty tree is never `done`.
An `idle` partial legacy run is a resumable `draft`, not an error.

Visual meaning is also fixed: white/plain draft, dashed green running, solid green
done, amber needs-user-input, and red error. `NO_COLOR`, limited-Unicode, and narrow
terminals must still show the literal status label and an ASCII-safe border; meaning
must never depend on color, animation, or one glyph.

## Durable messages and question lifecycle

`messages` is an audit log of `LoopQuestionMessage`. Wire keys are snake_case. One
message belongs to exactly one `(loop_id, run_id, node_id)` and contains one normalized
agent request with one to three questions. Each question has an id, prompt, choices,
multi-select flag, and free-form policy. A response names its question id, selected
option ids, and free text. The message also stores agent kind, optional session id,
timestamps, a per-message revision, the idempotent submission id, and resume-attempt
metadata.

The unique dedupe key is `(loop_id, run_id, node_id, request_id)`. When an adapter has
no stable request id, the runtime derives one from the run/node, request ordinal, and
canonical request payload before the first durable write. Repeated identical events
return the existing message. A repeated key with different content is an
`invalid-state` error, never a replacement.

Lifecycle:

```text
open --submit/CAS--> dispatching --continuation accepted--> answered
                              `--launch/resume rejected--> resume-failed
open/dispatching --owner tree/run/node disappears--------> stale
resume-failed --explicit retry, same stored answer-------> dispatching
```

- Persist the full `open` message and set the owning node to waiting in the same
  per-loop document before publishing an input event to observers. Overall runtime
  remains `running` if another task is active and becomes `waiting` otherwise.
- Submission requires loop id, message id, expected message revision, and a
  caller-generated `submissionId`. It validates every question/option and atomically
  stores the answer plus `dispatching` attempt before any external resume side effect.
- `questionAnswerError()` is the shared validator: there is exactly one response per
  question; ids and selected options are unique and known; single-select permits at
  most one option; free-form text obeys `allowFreeform`; and every response has a
  selected option or nonblank permitted text.
- Repeating a `submissionId` is an idempotent read of its prior result. A different
  answer after dispatch/answer is a conflict. `resume-failed` retries the stored
  answer; it does not accept a silent replacement.
- `answered` means the continuation was admitted to the owning engine/agent
  engagement. A later agent failure is a normal loop error, not a reopened question.
  If a process dies while `dispatching`, do not auto-resume: the external side effect
  is ambiguous. With no live lease it projects as `error`; an explicit retry records a
  new attempt id and keeps the original answer.
- `stale` records remain visible with their reason but are not answerable. Answered
  records may be pruned only by an explicit bounded retention policy; unresolved
  records are never silently pruned.
- The global message list includes every unresolved record (`open`, `dispatching`,
  `resume-failed`, `stale`) and sorts by `compareQuestions`: creation time, loop id,
  then message id. Only `open` accepts a new answer.

## Agent normalization and answer/resume

Adapters normalize vendor-specific input tools into `AgentInputRequestEvent` and
terminate that turn with the matching `AgentTurnOutcome` kind
`waiting-for-input`. They split/validate native payloads into one request containing
one to three stable question ids. Vendor payloads never escape the adapter. Native
structured input wins if both a structured event and text marker represent the same
request. Known input-required process exits are waiting, while an explicit agent error
before a complete request remains failed.

Text-only adapters use one conservative fallback: the final nonempty output line must
start with `TEXT_QUESTION_PREFIX` and contain exactly the JSON accepted by
`parseTextQuestionFallback()`, for example:

```text
LOOPER_QUESTION_JSON: {"request_id":"setup","questions":[{"id":"db","prompt":"Which database?","options":[{"id":"pg","label":"Postgres"}],"multiple":false,"allow_freeform":true}]}
```

Ordinary prose ending in `?`, malformed markers, unknown fields, duplicate ids, and
markers outside the final nonempty line do not pause a loop. They remain transcript
text. A valid marker is not rendered as user-facing prose; its preceding text remains
available as agent context.

An answer is routed only to the engine owning the message's loop/run/node. While that
engine is live, it consumes an `answer` command in its existing central inbox. After
restart, the backend resumes the stored session when the adapter supports it. If no
resumable session is available, the existing engagement policy applies: start a fresh
turn for the same node with its original prompt, prior final/question context, and the
answer injected. This continuation is not `retry`: it does not clear output/session,
change run id, satisfy blockers, or create another scheduler. The node moves
waiting -> running -> completed/failed through the normal engine path. A failed
resume retains the run and answer as `resume-failed`; retry is explicit and scoped.

## Refresh and subscription boundary

`LoopWorkspaceSource` is the complete TUI boundary:

- `getSnapshot()` is synchronous and returns one immutable, internally consistent
  snapshot. Object identity remains stable until the source invalidates it.
- `subscribe()` callbacks carry no data. A callback means “read the snapshot again”;
  unsubscribe must stop all callbacks for that listener.
- `refresh()` reads registry, referenced trees, per-loop documents, and legacy
  sidecars. Initial/manual/filesystem/runtime-event/answer reasons are observational
  hints, not scheduling commands.
- One model-level refresh coordinator coalesces filesystem events and may use a poll
  fallback. Runtime events update that same model. TUI components create no watchers
  or timers. The existing active-tree hot reload may feed the coordinator through an
  adapter until consolidated; it must not compete to apply the same file revision.
- Persist a lifecycle/message transition before publishing it. High-frequency
  transcript/spinner frames are transient and do not require durable writes. Async
  refreshes use a generation/revision guard so an older scan cannot overwrite newer
  runtime or answer state.

A bad loop produces one error card/issue without blocking healthy loops. A registry
parse/version error keeps the last good snapshot and exposes a workspace issue. A
missing tree remains registered as an error card so messages do not lose their owner.
Malformed tree/state files are never auto-overwritten; keep last good data in memory,
mark it stale/error, and recover on a later valid refresh. Ignore incomplete temp
files. When an id disappears from a successful snapshot, selection reconciles by id
to the next item at the old index, then the previous item, then undefined.

## Workspace state and keys

`AppRoute` separates the dashboard from an opened loop's existing
editor/runner/review screens. Dashboard state (`DashboardViewState`) is ephemeral:
workspace, focused pane, selected loop id, selected message id, scroll, and answer
drafts. Refresh preserves selections by id and clamps geometry/scroll; it never stores
array indexes as identity.

When no text input or existing mode consumes the key:

- Grid: arrows or `hjkl` move by rendered geometry; Enter/double-click opens selected
  loop. Mouse click selects. Edge moves are no-ops; an uneven final row chooses the
  nearest valid column deterministically.
- Messages: Up/Down or `jk` select; Enter begins/opens answer; mouse selects.
- Split: `h`/Left focuses grid, `l`/Right focuses messages when the active pane cannot
  move further; ordinary navigation stays in the focused pane.
- Tab uses `tabWorkspace()`: Grid -> Messages -> Half-and-Half -> Grid.
- Shift+Tab uses `shiftTabWorkspace()`: Grid or Messages enters Half-and-Half while
  retaining that pane's focus; once split, it toggles grid/message focus.
- Focused text inputs own printable keys, Enter, Tab, Shift+Tab, and Escape. Existing
  editor, assistant, review, steering, and modal keymaps keep priority while active.

Escape consumes exactly one layer per press via `escapeAction()`:

1. blur/cancel the focused text input (preserve an answer draft unless submitted);
2. close the top overlay/menu/picker/modal;
3. clear a transient selection/grab/native-select mode;
4. leave review for its loop graph, otherwise return an opened editor/runner graph to
   dashboard Grid with that loop selected;
5. collapse Messages or Half-and-Half to Grid;
6. clear Grid selection;
7. no-op on an unselected Grid (Escape never quits).

Ctrl-C and `q` retain their existing quit/confirmation semantics and are not aliases
for Escape.

## Atomicity and concurrency

- Write JSON/TOML as a same-directory temp file, flush it, rename atomically, and
  best-effort flush the parent directory. Never truncate the destination in place.
- Serialize writes per destination and await them in revision order. The current
  fire-and-forget sidecar pattern must not allow an older snapshot to land after a
  newer one. A failed write is surfaced and never swallowed for durable transitions.
- Every registry/state document has a monotonically increasing revision. Mutations
  are compare-and-swap operations. Cross-process mutation uses an exclusive,
  recoverable lock (exclusive-create lockfile/directory is sufficient), then
  read-modify-write under the lock. Stale lock recovery must verify owner/timestamp.
- Registry updates merge against the latest document so registering loop A cannot
  drop loop B. Do not hold the registry lock while parsing trees or starting agents.
- Independent loops write distinct state documents and may run concurrently. A live
  lease permits one runtime owner per loop; a second owner fails visibly rather than
  stealing it. Question submissions use the same loop lock/revision and cannot cross
  loop ids. Worktree/run ids remain scoped by their existing managers.
- Cross-file crashes are reconciled conservatively from tree, sidecar, loop state,
  fingerprint, and lease. Never infer success. Preserve recoverable artifacts and
  surface `error`/`stale` for operator action.

## Acceptance criteria

1. A fresh workspace, legacy `looper*.toml` files, explicit arbitrary tree paths,
   renamed/deleted paths, duplicates, and unsupported/corrupt registry/state files
   obey the discovery and identity rules without modifying source TOML.
2. Backend and UI fixtures use the exported contracts directly. No status derivation,
   queue ordering, Tab/Shift+Tab transition, or Escape precedence is reimplemented in
   a renderer.
3. Every valid durable fact combination maps to one of the five statuses with the
   published precedence and terminal fallbacks; stale active work cannot remain
   `running` indefinitely.
4. Native and explicit text-fallback questions persist before notification, dedupe
   across repeated events/restart, keep blockers closed, and survive process exit.
5. Answer submission is CAS/idempotent, validates all responses, routes by
   loop/run/node, resumes at most once per live attempt, retains answers on failure,
   and never resets or completes the wrong node.
6. One bad/stale loop cannot block discovery, refresh, display, or execution of other
   loops. Late refreshes cannot replace newer runtime/answer snapshots.
7. Multiple independent loops can update concurrently without lost registry entries,
   torn JSON, reordered state writes, shared channels, or a second scheduling model.
8. Explicit single-loop CLI/editor/runner/review/headless paths and existing TOML/run
   sidecars remain compatible. Full typecheck and focused tests pass.

## Test matrix

| Area | Required cases |
| --- | --- |
| Registry/migration | Empty registry; legacy names/order; explicit arbitrary path; relative/absolute and symlink dedupe; stable app move; external missing/move; duplicate title/path; corrupt/future registry; legacy sidecar absent/partial/all-done/failed/stale-running. |
| Status | Every individual status; every pairwise precedence conflict; empty tree; all complete without terminal marker; partial idle; failed count; invalid count sum; active live/stale/no lease; waiting without question; open question without waiting node; dispatch without owner; completed plus unresolved question. |
| Messages | Native 1-3 questions; valid marker; ordinary question prose; malformed/unknown marker; duplicate ids/events; conflicting duplicate payload; queue tie ordering; answered retention; stale owner. |
| Answer/resume | Invalid option/free text; stale revision; duplicate submission; competing submitters; live routing; restart/session resume; no-resume fresh fallback; launch failure; crash during dispatch; explicit retry; repeated question; wrong loop/run/node rejection; blockers remain closed until completion. |
| Refresh/errors | Initial/loading/empty; create/change/delete; malformed then repaired tree/state; ignored temp file; last-good snapshot; coalesced burst; unsubscribe; late scan generation; selection/scroll reconciliation. |
| Workspace | Tab cycle; Shift+Tab entry/focus toggle; arrow/hjkl edges and uneven rows; mouse select/open; empty/error cards; narrow/NO_COLOR/ASCII rendering; input shortcut capture. |
| Escape | Focused input + overlay + transient mode; overlay + selection; review -> graph -> Grid; editor/runner -> Grid; Messages/Split -> Grid; selected Grid -> clear; empty Grid -> no-op; quit confirmation unchanged. |
| Concurrency/compatibility | Parallel writes to two loop documents; concurrent registry adds; same-loop lease/CAS conflict; interrupted write; write-order race; independent engine channels; explicit edit/run/loop/plan/headless and existing editor/review tests. |
