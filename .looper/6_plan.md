# Compatibility Plan: Node 6

## Goal

Perform the final review pass over everything nodes 1 through 5 built, plus the
way that work integrates with the existing looper architecture.

Node 6 is the terminal node of this tree. Its blocker chain (`6 -> 5 -> 4 -> 3
-> 2`) means it transitively depends on the entire review-tool effort:

- Node 1: a typed shortcut/footer helper with chorded hints.
- Node 2: `Mode::Review` with side-by-side diff, file discovery, ripgrep search,
  and an agent chat pane.
- Node 3: held-space quick search.
- Node 4: `p + number` quick-access slots and bare-digit jumps.
- Node 5: review ordering modes (`m1` smart, `m2` alphabetical, `m3` AI) plus a
  reusable structured-agent core.

The prompt "Review everything" is, deliberately, the capstone review described
in `PRINCIPLES.md` section 8: a workflow compiles to `plan -> task/review ->
... -> final review`, and node 6 is that final review. So node 6's future work
is a verification-and-hardening pass, **not** a new feature. It should reconcile
what actually shipped against the parent plans, exercise the high-risk seams
between features end to end, confirm errors are visible and diagnostic, confirm
conformance to `PRINCIPLES.md`, run the full test/format gate, and produce a
prioritized findings report. Any fixes it applies must be minimal and stay
inside the module boundaries the parent plans established. Discovering that a
larger change is needed is a finding to surface, not license to refactor.

## Current Context

- The live repository today contains `src/tui/{app,editor,render,graph,mod}.rs`,
  `src/git.rs`, and `src/agent/` (`mod.rs`, `claude.rs`, `codex.rs`,
  `cursor.rs`, `process.rs`, `streamjson.rs`, `compact.rs`). There is **no**
  `src/review/`, no `src/tui/review/`, no `src/tui/shortcuts.rs`, and no
  `src/agent/structured.rs` yet. Those are the modules nodes 1 through 5 are
  expected to add; node 6 reviews them once they exist.
- `src/agent/mod.rs` already exposes the `Agent` trait with `engage`, `plan`
  (gated by `supports_plan`, default `Err(AgentError::Unsupported)`), and
  `respond` (single-shot read-only). It also exposes `AgentKind`, `AgentRequest`,
  `ResponseRequest`, `PlanRequest`, `Conversation`, `AgentEvent`, `AgentOutcome`,
  and `build_agent`. The structured-agent core from node 5 is expected to sit on
  top of `plan`/`respond`, not extend this trait.
- `src/git.rs` centralizes git subprocess execution through `GitOut { ok,
  stdout, stderr }` and `detail()`. Node 2's diff/discovery and node 5's history
  lookups are expected to reuse this rather than spawning git ad hoc.
- `PRINCIPLES.md` is the source of truth. The clauses node 6 must police:
  section 1 (elegance over cleverness), section 5 (pure core, impure edges,
  "business logic should not live in the TUI"), section 6 (agents are swappable
  through one trait), section 9 (small, documented footer keybindings that agree
  with what is rendered), and section 12 (verify behavior, not just compilation).
- Every parent plan ends with a "Handoff Notes For Child Nodes" section that
  names node 6 explicitly and a "Verification For Future Implementation"
  checklist. Together these are the authoritative input to this review; node 6
  should treat them as its checklist rather than inventing fresh criteria.

## Intended Approach

1. Scope the review against what actually landed, not against the plans.
   - For each of nodes 1 through 5, reconcile the shipped implementation with its
     plan's intended approach and file/API boundaries.
   - Where the implementation diverged, decide whether the divergence is one the
     plan explicitly permitted (several plans allow alternative return types,
     module splits, or "if node 1 has landed" branches) or a genuine regression.
   - If a parent feature did not land or only partially landed, record that as a
     finding. Node 6 does not back-fill missing parent features; it reports the
     gap so it can become its own workflow node.

2. Verify the cross-feature seams, which are where compatibility actually breaks.
   - **Shortcut/dispatch agreement (node 1 x all).** The footer hints derived by
     `src/tui/shortcuts.rs` must match real key handling for every review chord:
     `review: r`, the relocated run chord, `pin: p*`, `jump: 1..9`, `mode: m*`,
     and held-space search. Confirm no footer string advertises a key that
     dispatch ignores, and no active key is missing from the footer.
   - **`r` keybinding migration (node 2).** Confirm `r` enters review from the
     editor, the old run chord moved to its new top-level key, and the editor
     dispatch tests were updated rather than left asserting the old binding.
   - **Stable file identity (nodes 2/3/4/5).** Quick search results, quick-access
     slots, and all three ordering modes must resolve against the same
     `ReviewFileId`/path-based identity, never a `usize` list index. Verify a
     reorder or an accepted search result does not invalidate a pin or move
     selection off the intended file.
   - **Input priority chain (nodes 3/4/5).** In review diff focus the order must
     be: active quick-search overlay, then chat/text input, then pending review
     chord (`Pin` or `Mode`), then bare navigation/digit jumps. Confirm `m1`
     wins over a bare `1` slot jump while `Mode` is pending; confirm digits typed
     inside quick search or chat input stay text and never trigger pins, jumps,
     or mode changes.
   - **Ordering invariants (node 5).** Every ordering mode must contain every
     current review file exactly once (no dropped, duplicated, or invented
     files). Selection by `ReviewFileId` must survive a reorder when the file
     still exists. Entering review must default to smart order, and `m1` must
     restore it after `m2`/`m3`.
   - **Structured core reuse (node 5).** Confirm `src/agent/structured.rs` is
     domain-neutral (no review types), is built on `Agent::plan`/`respond`, and
     is the path AI ordering uses. Confirm node 2's review chat did not
     accidentally become the structured-output runner and does not share
     conversation state with ordering requests.

3. Verify error visibility and diagnosability end to end.
   - Git failures (discovery, diff, history) carry command, cwd, path, scope, and
     stderr/stdout detail via `git::detail`, not a generic message.
   - Ripgrep failures distinguish exit-1 "no matches" (an empty state) from spawn
     failures, non-zero exits, and invalid JSON; the latter carry query, cwd,
     command shape, and stderr.
   - Structured-agent failures are distinguishable: malformed JSON, missing ids,
     duplicate ids, unknown ids, incomplete order, empty output, unsupported
     backend, CLI failure, and timeout/cancellation must each be tellable apart,
     and AI ordering must keep the previous order on failure rather than silently
     repairing or falling back to smart.
   - Quick-access stale-slot and empty-slot errors carry the slot number and
     stored identity; invalid chords (`pX`, `mX`) produce descriptive status.
   - No blank panes for binary/deleted/renamed/untracked files or empty diffs.

4. Run an end-to-end acceptance pass by dogfooding the review tool.
   - Drive the actual loop on a real working-tree diff: enter review with `r`,
     confirm discovery and the `HEAD -> working tree` scope label, walk files,
     hold-space search, pin and jump, switch ordering modes, and exchange a chat
     turn. This doubles as the second reasonable reading of "review everything":
     using the finished tool to review the codebase confirms it works in the
     hands of a user, not just in unit tests.

5. Confirm architectural conformance to `PRINCIPLES.md`.
   - No git/rg/JSON/diff parsing or AI-list validation inside `src/tui/`;
     `app.rs` only routes and stores coarse state.
   - Review domain logic lives under `src/review/`; review input/render lives
     under `src/tui/review/`.
   - Agents reached only through the `Agent` trait; no new per-backend process
     wrappers and no trait bloat unless genuinely unavoidable.
   - Modules stayed small and single-responsibility; nothing grew a hidden second
     scheduler or duplicated git/rg plumbing.

6. Run the full verification gate and aggregate the per-node checklists.
   - `cargo fmt --check`, `cargo clippy` if the project uses it, and `cargo
     test`. Re-run each parent plan's "Verification For Future Implementation"
     list and note any check that has no corresponding test.

7. Produce a prioritized findings report and bound any fixes.
   - Output a structured report (correctness bug / missing test / boundary
     violation / divergence-from-plan, each with file:line and severity).
   - Apply only minimal, in-boundary fixes for clear defects; route each fix
     through its owning module (an ordering bug to `src/review/ordering.rs`, a
     dispatch bug to `src/tui/review/mod.rs`, never a patch wedged into `app.rs`).
   - Anything larger than a contained fix becomes a recommended follow-up node,
     not an in-place rewrite during the review.

## Expected File And API Boundaries

Node 6 is primarily read-and-verify. It should not create new feature modules,
new top-level abstractions, or a second review surface. Its write surface is
limited to (a) tests that close coverage gaps, placed next to the code under
test, and (b) minimal fixes inside existing module boundaries.

Surfaces to review, grouped by owning node:

- Node 1 — `src/tui/shortcuts.rs`, and the footer call sites in
  `src/tui/render.rs`. Confirm the helper is the single source of footer truth
  and is pure enough to unit-test without a terminal.
- Node 2 — `src/review/{mod,files,diff,search,chat}.rs` and
  `src/tui/review/{mod,render}.rs`, plus `Mode::Review` wiring in
  `src/tui/app.rs` and the `r`/run-chord change in `src/tui/editor.rs`. Confirm
  `ReviewScope`, `ReviewFile { path, old_path, status }`, the typed diff model,
  and `rg --json` parsing are typed and tested.
- Node 3 — `src/tui/review/quick_search.rs` and the search core in
  `src/review/search.rs`, plus any `KeyEventKind`/keyboard-enhancement changes in
  `src/tui/mod.rs`. Confirm release handling has an Enter/Esc fallback and stale
  results are rejected by request token.
- Node 4 — `src/review/quick_access.rs` and its identity accessor in
  `src/review/files.rs`, plus the `Pin` pending command in `src/tui/review/`.
- Node 5 — `src/review/{ordering,history,ai_order}.rs`, the reusable
  `src/agent/structured.rs`, and the `Mode` chord in `src/tui/review/`. Confirm
  `validate_ai_order` is strict and deterministic and that history lookups go
  through `src/git.rs`.

API/behavioral constraints node 6 enforces (and must not itself violate):

- Do not extend the `Agent` trait, add a parallel agent process wrapper, or move
  structured parsing into the chat path.
- Do not add an ordering-specific or search-specific file id; there is one
  `ReviewFileId`.
- Do not move business logic into `src/tui/app.rs` while fixing.
- Do not persist review session state (ordering mode, pins) into the workflow
  TOML; those remain session UI state unless a future node asks otherwise.

## Dependencies On Parent Plans

- Node 6 depends on **all** of nodes 1 through 5 having landed. It consumes each
  parent's "Handoff Notes For Child Nodes" and "Verification For Future
  Implementation" sections as its working checklist.
- From node 1: footer hints must be tested enough that new review workflows do
  not drift from actual key handling; node 6 verifies that property holds.
- From node 2: clear error states and focused tests must exist for discovery,
  diff parsing, and `rg` parsing so this larger pass has real behavior to
  inspect.
- From node 3: quick-search errors and terminal/ripgrep edge cases must be
  visible and diagnosable.
- From node 4: quick access must be verifiable through pure slot
  mutation/resolution tests and input-routing tests.
- From node 5: every ordering mode covers every file exactly once; the
  structured-agent core is reusable infrastructure; AI-ordering failures are
  visible and distinguishable; quick access and quick search still operate on
  stable identity after a mode change; default order is smart and `m1` restores
  it.
- If any of the above is missing or partial, node 6 reports it as a gap rather
  than implementing the missing parent feature itself.

## Handoff Notes For Child Nodes

- Node 6 is the terminal node; it has no downstream blockers, so there are no
  child nodes to keep compatible.
- The output of node 6 (the findings report and any tests/fixes) is consumed by
  the human operator and recorded in the run state, not by another node.
- Follow-up work that the review surfaces — larger refactors, missing parent
  features, new product behavior — should be filed as **new workflow nodes**,
  not absorbed silently into node 6. Keeping node 6 a pure review keeps
  `PRINCIPLES.md` section 8's `... -> final review` shape honest and avoids a
  capstone node that quietly becomes a second implementation pass.

## Risks And Open Questions

- "Review everything" is underspecified. Two readings are plausible: (a) a final
  QA/verification pass over the node 1-5 implementation, and (b) dogfooding the
  newly built review tool to review the whole repository diff. This plan treats
  (a) as primary, because node 6 is the capstone review node and every parent
  calls it "the larger review pass," and folds (b) in as the end-to-end
  acceptance step. If the operator intended only (b), the same approach still
  applies — just stop before applying fixes.
- Scope creep is the dominant risk. A review node that starts refactoring becomes
  an unbounded implementation node. Fixes must stay minimal and in-boundary;
  anything larger is a follow-up node.
- Node 6 cannot review what did not ship. Partial implementations of nodes 1-5
  must be reported, not back-filled, or node 6 silently takes on the parents'
  work and the tree's structure stops reflecting reality.
- AI ordering and review chat involve non-deterministic agents. Node 6's own
  checks must stay deterministic: validate structure, error shaping, and
  invariants (every file once, selection preserved), never assert a specific
  agent-produced order.
- Node 6 is itself a `prompt` node and will likely run through an agent. That
  agent should operate read-only while assessing; if it applies fixes, those
  must be explicit, minimal, and re-verified with `cargo fmt`/`cargo test`, not
  smuggled in alongside the review summary.
- The footer-vs-dispatch agreement is easy to assert by eye and easy to get
  wrong as features stacked up. Prefer a test that derives footer hints and a
  test that exercises dispatch over a manual read, since drift is exactly the
  failure node 1's plan worried about.
- Reviewing only the diff is not enough if a parent changed shared edges
  (`src/tui/mod.rs` key forwarding, `src/agent/mod.rs`, `src/git.rs`). Node 6
  should confirm those shared edges still serve the non-review code paths
  (editor, runner, workflow execution) and did not regress.

## Verification For Future Implementation

- Aggregate and re-run every parent plan's verification checklist; flag each
  listed behavior that lacks a corresponding test.
- Confirm shortcut-helper tests cover top-level chord prefixes and each pending
  chord's child hints, and that they agree with editor/review dispatch tests.
- Confirm review dispatch tests cover the full input-priority chain: quick-search
  overlay > chat/text > pending chord (`Pin`/`Mode`) > bare digit jump, including
  `m1` beating bare `1` and digits-as-text inside chat/search.
- Confirm ordering tests assert the every-file-exactly-once invariant and
  selection-preservation-by-id for smart, alphabetical, and AI modes, and that
  smart is the default with `m1` restoring it.
- Confirm error-shaping tests exist for git failures, `rg` exit-1 vs. real
  failures, and each structured-agent failure variant, and that AI-ordering
  failure keeps the previous order.
- Confirm quick-access tests cover pin/overwrite/move-without-duplicate-badge,
  jump-after-reorder, and empty/stale slot messages with slot + identity.
- Run the end-to-end dogfood smoke against a real working-tree diff and confirm
  the discover -> order -> navigate -> search -> pin -> chat loop works with
  visible scope and error states.
- Run `cargo fmt`, `cargo clippy` (if used), and `cargo test`; the review is not
  complete while any of these fail.
- Deliver a prioritized findings report (severity, category, file:line) and list
  recommended follow-up nodes for anything beyond a minimal in-boundary fix.
