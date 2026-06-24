# Compatibility Plan: Node 5

## Goal

Add review file ordering modes.

In review mode, `m` starts the ordering-mode chord:

- `m1`: smart order, the default.
- `m2`: alphabetical order.
- `m3`: AI-proposed review order.

The requested architecture is reasonable if ordering is treated as a separate
projection over the current review file set. It should not mutate file
discovery, quick-search results, quick-access pins, or diff loading. The main
design point is that AI ordering should reuse a general structured-agent core,
not live as one-off review UI code.

For v1, define smart order as: for every file in the current review diff, find
the oldest known commit timestamp for that file path in git history, then sort
oldest first. Files with no git history, such as newly added or untracked files,
stay included and sort after files with known history using alphabetical
tie-breaks. If implementation discovers that the intended meaning was
"least-recently touched" instead of "oldest first-seen in history", keep that
behind the same `review::ordering` boundary so the UI and child nodes do not
change.

## Current Context

- Node 2 introduces `Mode::Review`, review file discovery, selected-file state,
  side-by-side diff loading, ripgrep search, and a review chat panel backed by
  the existing agent abstraction.
- Node 3 adds held-space quick search. Search selects a file by stable identity
  and must not mutate the review ordering.
- Node 4 adds quick-access slots. Pins store stable file identity and must keep
  working after any ordering mode changes.
- Node 1 plans a typed shortcut/footer helper. Review ordering should add a
  `mode: m*` top-level hint and pending-mode child hints there if that helper
  has landed.
- `PRINCIPLES.md` says business logic should not live in the TUI, IO should stay
  at the edges, and agents should be swappable through the `Agent` trait.
- The current code already has `src/git.rs` for git process plumbing and
  `src/agent/` with `Agent::plan` for schema-constrained output where supported
  and `Agent::respond` for single-shot one-prompt CLI calls.

## Intended Approach

1. Keep review files and review order separate.
   - The review file set remains the authoritative list of files in the current
     diff.
   - Store ordering as `Vec<ReviewFileId>` or an equivalent ordered projection.
   - Store selection as a `ReviewFileId`, not as a raw list index.
   - Reordering changes only the ordered projection and the visible selected
     index derived from that projection.

2. Add explicit ordering modes.
   - Add `ReviewOrderMode::{Smart, Alphabetical, Ai}`.
   - Default review mode to `Smart` when files are loaded.
   - Pressing `m` in review diff/file focus starts a pending mode chord.
   - Pressing `1`, `2`, or `3` while that chord is pending applies the requested
     mode.
   - `Esc` cancels the pending mode chord.
   - Invalid mode chords should clear the pending command and show a descriptive
     status such as `invalid mode chord mX; use m1 smart, m2 alphabetical, m3 ai`.

3. Preserve node 4 digit jumps.
   - With `ReviewPendingCommand::Mode` active, `1`, `2`, and `3` choose an
     ordering mode.
   - With no pending command, bare digits continue to jump to quick-access
     slots.
   - Quick search, chat input, modals, and other text-entry states keep priority
     over both mode chords and digit jumps.

4. Implement smart order with git history metadata.
   - For each `ReviewFile`, ask git for the oldest known commit timestamp for
     the best history path.
   - For modified files, use the current path.
   - For deleted files, use the old/current diff path that still exists in git
     history.
   - For renames, prefer the old path with history-following behavior where git
     supports it, while keeping the stable review id unchanged.
   - Treat "no history" as data, not an error.
   - Treat git command failures as visible ordering errors with file path,
     command, cwd, status, stderr/stdout detail, and current review scope.

5. Implement alphabetical order deterministically.
   - Sort by display path using repo-relative paths.
   - Use stable tie-breaks such as old path and review file id.
   - Deleted, renamed, binary, and untracked files remain included.

6. Implement AI order as an async one-shot structured request.
   - `m3` should start a read-only one-prompt agent request against the current
     review scope.
   - Use the review/default selected `AgentKind`, but do not reuse the review
     chat conversation. Ordering is a standalone structured request.
   - Send the agent every review file id, path, old path when present, status,
     and concise diff metadata where available.
   - Ask for a structured response containing exactly one ordered list of every
     review file id.
   - Do not accept partial lists, duplicate ids, unknown ids, or extra invented
     files.
   - Do not silently append missing files or fall back to smart order on failure;
     keep the previous order and show the validation/parsing failure.

7. Put structured agent calls in reusable core code.
   - Add a general helper outside `src/review/`, preferably
     `src/agent/structured.rs`.
   - It should run one-shot CLI prompts through the existing `Agent` abstraction:
     use schema-constrained `Agent::plan` when available, otherwise use
     `Agent::respond` and parse JSON from the single response.
   - It should accept a JSON schema, a prompt, a typed validator/decoder, and a
     bounded retry policy.
   - On parse or validation failure, the retry prompt should include the exact
     parsing error and tell the agent to try again with valid structured output
     only.
   - After the bounded attempts fail, return a structured error that includes
     agent name, cwd, schema name, attempt count, raw output excerpt, and the
     exact parse/validation message.

8. Make AI ordering state explicit in the UI.
   - While AI ordering is running, render a visible `ordering: ai loading`
     state and keep the previous file order usable.
   - On success, set `ReviewOrderMode::Ai`, replace only the ordered projection,
     and keep the selected file selected if it still exists.
   - On failure, keep the previous mode/order and show a clear message such as
     `AI ordering failed: duplicate file id src/foo.rs in structured response; press m3 to try again`.
   - Log the full diagnostic through the app's existing error/status path rather
     than reducing it to a generic failure.

9. Keep ordering cache invalidation simple.
   - Recompute smart/alphabetical order when the review file set changes.
   - Invalidate an AI order when the review file set changes, because the prior
     structured response may no longer contain every file.
   - If a file is pinned by quick access, leave the pin untouched; resolving the
     pin against the current file set remains node 4's responsibility.

## Expected File And API Boundaries

- `src/review/files.rs`
  - Owns `ReviewFile`, `ReviewFileId`, display paths, status, and current review
    scope.
  - Exposes enough identity/path information for ordering without adding an
    ordering-specific id.

- `src/review/ordering.rs`
  - Owns pure ordering logic and validation.
  - Suggested types:
    - `ReviewOrderMode`
    - `ReviewOrder { mode, file_ids }`
    - `GitFileAge { file_id, path, oldest_commit_unix: Option<i64> }`
    - `AiReviewOrder { file_ids: Vec<ReviewFileId> }`
    - `ReviewOrderingError::{GitFailed, MissingFile, DuplicateFile, UnknownFile, IncompleteOrder}`
  - Suggested APIs:
    - `alphabetical_order(files: &[ReviewFile]) -> Vec<ReviewFileId>`
    - `smart_order(cwd: &Path, scope: &ReviewScope, files: &[ReviewFile]) -> Result<Vec<ReviewFileId>>`
    - `validate_ai_order(files: &[ReviewFile], proposed: &[ReviewFileId]) -> Result<Vec<ReviewFileId>, ReviewOrderingError>`
  - This module should not know about key events, rendering, or chat state.

- `src/review/history.rs` if `ordering.rs` gets too broad
  - Owns git-history lookup for review files.
  - Uses `src/git.rs` process helpers rather than spawning git ad hoc.
  - Keeps command construction typed and includes detailed git failure context.

- `src/review/ai_order.rs`
  - Owns prompt construction for AI review ordering and maps structured-agent
    results into `ReviewOrder`.
  - Reuses `agent::structured` and `review::ordering::validate_ai_order`.
  - Does not parse raw CLI output directly.

- `src/agent/structured.rs`
  - Owns reusable one-shot structured responses for Codex, Cursor, Claude, or
    future agents.
  - Suggested types:
    - `StructuredRequest { cwd, agent_kind, sandbox, schema_name, schema, prompt, max_attempts }`
    - `StructuredAttempt { raw_output, error }`
    - `StructuredError::{AgentFailed, EmptyOutput, InvalidJson, ValidationFailed, Unsupported}`
  - Suggested API:
    - `run_structured(agent: Arc<dyn Agent>, req: StructuredRequest) -> Result<serde_json::Value, StructuredError>`
  - Keep it domain-neutral: no review file types in this module.

- `src/agent/mod.rs`
  - Exports the structured helper module.
  - Avoid bloating the `Agent` trait unless the helper cannot stay clean with
    the existing `plan` and `respond` methods.

- `src/tui/review/mod.rs`
  - Owns review input priority and async ordering requests.
  - Adds `ReviewPendingCommand::Mode` alongside `Pin` from node 4.
  - Routes `m1`, `m2`, and `m3` through review ordering APIs.
  - Applies a successful order through a shared `set_order`/`select_file_by_id`
    path so diff loading, scroll reset, quick access, and status text stay
    consistent.

- `src/tui/review/render.rs` if review rendering is split
  - Renders current ordering mode, AI loading/error state, and any per-file
    ordering badges or labels.
  - Does not compute order.

- `src/tui/shortcuts.rs` if node 1 has landed
  - Review footer shows top-level `mode: m*`.
  - Pending mode footer shows `smart: m1`, `alphabetical: m2`, `ai: m3`, and
    `cancel: Esc`.
  - Keeps `jump: 1..9` visible only when no pending mode chord is active.

- `src/tui/app.rs`
  - Keeps only coarse review state storage and event routing.
  - Should not shell out to git, parse structured JSON, or validate AI file
    lists directly.

## Dependencies On Parent Plans

- Node 2 must provide review mode, review file discovery, stable review file
  records, selected-file state, and a shared file-selection function.
- Node 2's review chat should not become the structured-output runner by
  accident. AI ordering uses a reusable one-shot structured core and does not
  share chat conversation state.
- Node 3 quick search must keep selecting by stable file identity. Accepting a
  search result selects a file but does not change the active ordering mode or
  ordered projection.
- Node 4 quick-access slots must store file identity, not ordered positions.
  Reordering files must not mutate `QuickAccessSlots`.
- Node 4 input priority matters: pending `m` consumes digits for mode selection;
  otherwise bare digits are quick-access jumps.
- Node 1 shortcut metadata should be used if present. If it is not present yet,
  keep mode hint strings isolated in review TUI code for later centralization.

## Handoff Notes For Child Nodes

- Node 6 should verify that every ordering mode includes every current review
  file exactly once.
- Node 6 should review the structured-agent core as reusable infrastructure, not
  as a review-only shortcut.
- Node 6 should check that AI ordering failures are visible and diagnostic:
  malformed JSON, missing ids, duplicate ids, unknown ids, CLI failure, and
  timeout/cancellation should all be distinguishable.
- Node 6 should confirm quick access and quick search still operate on stable
  file identities after changing modes.
- Node 6 should confirm the default order on entering review mode is smart and
  that `m1` can restore it after alphabetical or AI order.

## Risks And Open Questions

- "Oldest in git history" could mean file birth date or least-recently touched
  date. This plan chooses oldest known commit for the file path, sorted oldest
  first, because that matches the literal wording. Keep the git-history lookup
  behind a small API so the definition can change without touching TUI code.
- Per-file `git log` calls can be slow for very large diffs. Start simple, then
  cache history metadata per review scope if needed.
- Rename history is git-dependent and can be imperfect. Include both old and new
  paths in diagnostics so failures are debuggable.
- New/untracked files have no git history. They must remain in the order and
  should sort deterministically after files with known history.
- AI ordering can be non-deterministic. Validation must be deterministic and
  strict; never silently repair missing, duplicate, or unknown ids.
- Cursor and Claude structured output support may be weaker than Codex
  `--output-schema`. The reusable core should still use their one-prompt CLI
  mode and validate the returned JSON, with clear errors when it fails.
- Long file lists may exceed practical prompt size. If needed, include compact
  file metadata first and avoid stuffing full diffs into the ordering prompt.
- Async AI responses can race with review scope changes. Tag each request with a
  review-scope fingerprint and ignore stale responses with a visible status.
- Do not persist ordering mode in the workflow TOML unless a future task asks
  for it. Review ordering is session UI state for now.

## Verification For Future Implementation

- Unit test alphabetical ordering with modified, deleted, renamed, and untracked
  file records.
- Unit test smart ordering with fixture git-history metadata, including files
  with no history and deterministic tie-breaks.
- Unit test git-history error shaping includes cwd, command, path, scope, and
  stderr/stdout detail.
- Unit test AI order validation accepts exactly complete orders and rejects
  missing, duplicate, unknown, and extra file ids.
- Unit test structured-agent parsing for valid JSON, invalid JSON, empty output,
  schema/validation failure, retry prompt construction, and final diagnostics.
- Unit test review input routing:
  - `m1` selects smart order;
  - `m2` selects alphabetical order;
  - `m3` starts AI ordering;
  - bare `1` still jumps to quick-access slot 1 when no pending mode chord is
    active;
  - digits inside quick search and chat input are not interpreted as mode keys.
- Unit test successful reordering keeps the same selected `ReviewFileId` when it
  is still present.
- Run `cargo fmt` and `cargo test` after implementation.
