# Compatibility Plan: Node 2

## Goal

Add a first-class review mode for inspecting repository diffs and discussing the codebase with an agent.

The requested product shape is sound: review deserves its own full-screen mode instead of being squeezed into the current graph editor or runner transcript. The main compatibility issue is the shortcut: `r` currently starts the run chord in editor mode, but this node wants `r` to enter review. That should be handled as an intentional breaking keybinding change, not as a hidden overloaded meaning.

The cleaner v1 is:

- `r` enters review mode from the editor.
- The review screen uses a large left/main pane for one selected file's side-by-side diff.
- The review screen uses a smaller right pane for an agent chat session backed by the existing Codex/Cursor/Claude agent abstraction.
- File navigation, ripgrep search, and diff loading live in typed review modules, not in renderer branches.
- The old editor run chord moves to a different top-level key, preferably uppercase `R*`, in the same implementation change so normal editor mode has one meaning for `r`.

## Current Context

- `src/tui/app.rs` has `Mode::{Editor, Runner}` and routes input to either `editor::on_key` or runner key handling.
- `src/tui/editor.rs` currently uses `r` as `PendingCommand::Run`, with children `rr`, `rn`, and `rh`.
- `src/tui/render.rs` renders the editor/runner layout and currently hard-codes footer shortcut strings.
- `.looper/1_plan.md` plans a typed shortcut/footer helper. Review mode should plug into that helper instead of adding another pile of hard-coded footer text.
- `src/agent/mod.rs` already exposes a backend-neutral `Agent` trait, `AgentKind`, `AgentRequest`, `Conversation`, and normalized `AgentEvent`s for Codex, Cursor, and Claude.
- `src/git.rs` already centralizes git subprocess execution and descriptive git error details.
- `PRINCIPLES.md` requires pure core logic, impure edges, a small TUI surface, and behavior-focused verification.

## Intended Approach

1. Add a review mode, not a second app.
   - Extend the TUI mode model with `Mode::Review`.
   - Keep `Mode::Runner` for workflow execution and `Mode::Editor` for tree authoring.
   - `Esc` or `e` can return from review to editor; avoid quitting the whole app from a single accidental key.

2. Make the `r` keybinding explicit.
   - In editor normal mode, `r` should enter review mode.
   - Move the existing run chord to a new key in the same change, with tests updated. `R*` is the least disruptive candidate because it preserves the run mnemonic and does not conflict with review in editor mode.
   - If node 1's shortcut helper has already landed, update the shortcut metadata first and let rendering follow it.

3. Keep review feature code grouped by feature.
   - Put non-UI review domain and IO code under `src/review/`.
   - Put review-specific TUI input/render/state under `src/tui/review/`.
   - Avoid scattering review diff/search/chat logic across `app.rs`, `render.rs`, and `editor.rs`; those files should only route to the review feature boundary.

4. Use a typed review state.
   - Track the changed file list, selected file index, current diff load state, search state, chat state, scroll offsets, and layout.
   - Include a `ReviewLayout::SideBySide` enum even if it is the only implemented layout for now, so future layout work does not require rewriting the state shape.
   - Prefer explicit `LoadState<T>`/`Result` style states over empty placeholders. Failed git, rg, or agent calls should render clear messages with command/path context.

5. Load changed files through git plumbing.
   - V1 should review the working tree diff against `HEAD`, including staged and unstaged tracked changes. If untracked files are included, represent them explicitly as added files.
   - Use typed file records such as `ReviewFile { path, old_path, status }`.
   - Surface the review scope in the UI, for example `HEAD -> working tree`, so users are not guessing what is being reviewed.

6. Render side-by-side diffs from a typed diff model.
   - Do not render raw unified diff text directly in the main pane.
   - Parse or construct a typed model such as `FileDiff`, `DiffHunk`, `DiffLine`, and `SideBySideRow`.
   - The renderer should receive rows/cells and handle clipping, scrolling, line numbers, and styles.
   - Binary files, deleted files, renames, and parse failures should show explicit states instead of blank panes.

7. Use ripgrep JSON for file search.
   - Implement search with `rg --json`, parsed into typed `RgMatch` values.
   - Search should select files, not mutate the review file list.
   - Searching should be async or otherwise non-blocking enough that the TUI can show "searching" and then a descriptive error/result state.

8. Build the right-side chat as an agent conversation, not a terminal emulator.
   - Reuse `agent::build_agent` and the existing `Agent` trait.
   - Default to the app's `default_agent`, with a visible agent selector/status.
   - Start with `SandboxMode::ReadOnly` for review chat. If write-capable chat is added later, make it an explicit visible mode.
   - Maintain a review chat conversation/session where the backend supports resume. If a backend cannot resume, include recent chat context explicitly in the next prompt.
   - Include the selected file path and current review scope in chat prompts so the agent can orient itself, while still letting the CLI inspect the codebase from `cwd`.

## Expected File And API Boundaries

- `src/review/mod.rs`
  - Exports the review domain modules and shared types.

- `src/review/files.rs`
  - Owns review scope and changed-file discovery.
  - Suggested API: `load_changed_files(cwd: &Path, scope: ReviewScope) -> Result<Vec<ReviewFile>>`.

- `src/review/diff.rs`
  - Owns diff loading/parsing and side-by-side row construction.
  - Suggested API: `load_file_diff(cwd: &Path, scope: ReviewScope, file: &ReviewFile) -> Result<FileDiff>`.

- `src/review/search.rs`
  - Owns ripgrep execution and `rg --json` parsing.
  - Suggested API: `search_files(cwd: &Path, query: &str) -> Result<Vec<RgMatch>>`.

- `src/review/chat.rs`
  - Owns review chat request shaping and conversation/session behavior.
  - Should reuse `Agent`, `AgentKind`, `AgentRequest`, `Conversation`, and `AgentEvent` rather than creating new Codex/Claude/Cursor process wrappers.

- `src/tui/review/mod.rs`
  - Owns `ReviewState`, review input dispatch, and review rendering entry points.
  - Exposes small functions to `app.rs`/`render.rs`, for example `review::on_key(app, key)` and `review::draw(frame, app, area)`.

- `src/tui/app.rs`
  - Adds `Mode::Review` and a `review: ReviewState` field.
  - Routes events and keys into the review module.
  - Does not parse git diffs, rg output, or agent streams directly.

- `src/tui/render.rs`
  - Delegates review rendering to the review TUI module.
  - Keeps generic status/footer rendering only if node 1's shortcut helper centralizes it.

- `src/tui/shortcuts.rs` if node 1 has landed
  - Adds review-mode footer hints.
  - Shows `review: r` in editor normal mode and the relocated run chord as its new top-level hint.

## Dependencies On Parent Plans

This node has no parent blockers.

It should remain compatible with node 1's planned shortcut helper. If node 1 is implemented first, use its typed shortcut metadata for `review: r`, review-mode hints, and the relocated run chord. If node 2 is implemented first, keep shortcut strings isolated enough that node 1 can centralize them later without touching review domain logic.

## Handoff Notes For Child Nodes

- Node 3 needs held-space quick search in review mode. Review search state should already support transient query text, selected result index, and "select this result's file" behavior. Do not bake search as only a blocking command prompt.
- Node 4 needs `p + number` quick access and digit jumps. Keep file identity path-based and stable across reordering, so quick slots can store paths or file ids instead of fragile list indexes.
- Node 5 needs file ordering modes `m1`, `m2`, and `m3`. Keep file ordering separate from file discovery. A future `review::ordering` module should be able to reorder the same `Vec<ReviewFile>` without changing diff loading, search, or quick access.
- Node 5 also needs reusable structured agent responses. The review chat code should not become that core by accident; structured file ordering should use a reusable agent planning/structured-output helper around `Agent::plan` or a deliberately added equivalent.
- Node 6 will review everything. Preserve clear error states and focused tests so the larger review pass has real behavior to inspect.

## Risks And Open Questions

- Review scope is underspecified. Use `HEAD -> working tree` for v1, render that label, and leave branch-base selection for later.
- `r` conflicts with the existing run chord. The implementation should break and update the shortcut deliberately, with tests changed from `r` run-prefix to `R` run-prefix or the chosen replacement.
- Large diffs can overwhelm terminal rendering. Cache parsed rows per selected file and render only the visible window when practical.
- Ripgrep may be missing or may return invalid JSON due to environment issues. Show `failed to run rg --json ...` with stderr/path context; do not silently fall back to a different search tool.
- Agent chat can be mistaken for an editor if it has write permissions. Start read-only and make any future write mode explicit.
- A real embedded terminal for Codex/Claude/Cursor would be substantially more complex than needed. The v1 portal should be a typed chat surface over the existing agent layer.
- Binary files, deleted files, renames, and untracked files need explicit display states. Blank diff panes are debugging-hostile.
- Crossterm key hold/release behavior matters for node 3. Node 2 should not consume space globally in a way that prevents a held-space search overlay later.

## Verification For Future Implementation

- Unit test changed-file discovery and diff parsing with small fixture outputs, including add/delete/modify/rename where practical.
- Unit test `rg --json` parsing separately from process execution.
- Unit test editor key dispatch so `r` enters review and the relocated run chord still starts the right pending command.
- Unit test review state selection: next/previous file, search result selection, deleted file handling, and empty diff state.
- Add focused rendering tests only around pure layout/row helpers where possible; do not require a full terminal session for every case.
- Run `cargo fmt` and `cargo test` after implementation.
