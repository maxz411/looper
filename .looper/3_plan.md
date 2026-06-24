# Compatibility Plan: Node 3

## Goal

Add held-space quick search for file selection inside review mode's diff pane.

The product idea is good as a transient, keyboard-native search mode: press and
hold Space to open a centered search popup, type a query, use arrow keys if
needed, and release Space to select the highlighted result. The compatibility
risk is that terminal key release events are not universally available. The
implementation should support the requested release behavior where crossterm can
report it, while keeping a clear fallback such as Enter to accept and Esc to
cancel. Do not build this as a blocking prompt or a global keybinding.

## Current Context

- Node 2 adds `Mode::Review`, a side-by-side diff pane, changed-file discovery,
  file selection, and ripgrep-backed file search.
- Current TUI input in `src/tui/mod.rs` only forwards `KeyEventKind::Press`.
  Held-space release behavior will require review-aware handling of release
  events and possibly keyboard enhancement flags where the terminal supports
  them.
- Current TUI routing is centralized through `App::on_key`, with mode-specific
  dispatch. Node 3 should preserve that shape and keep review input inside the
  review TUI module.
- `src/git.rs` already models subprocess output with explicit stdout/stderr
  context. The review search subprocess should follow that pattern for `rg`
  errors.
- `PRINCIPLES.md` says business logic should not live in the TUI. Search result
  parsing/ranking belongs in `src/review/`; popup state and key handling belong
  in `src/tui/review/`.

## Intended Approach

1. Treat held Space as a transient quick-search mode within review diff focus.
   - Only start quick search when review mode is active and the diff/file pane
     is focused.
   - Do not start it while review chat input is focused, while a modal is open,
     or in editor/runner modes.
   - Ignore auto-repeat Space press events while the overlay is already open.

2. Model quick search explicitly.
   - Add a `QuickSearchState` under review TUI state.
   - Track query text, highlighted result index, result load state, a request
     token, and whether the session was opened by a held Space press.
   - Keep selection pending while the popup is open; do not change the diff
     pane until accept/release.

3. Use the existing review search core from node 2.
   - Search only within the current review file set, not the whole repository.
   - Run ripgrep with typed argv, never shell-concatenated strings.
   - Parse `rg --json` into typed matches in `src/review/search.rs`.
   - Map matches back to `ReviewFile` identity by path/file id.
   - Deduplicate results by file while preserving useful ranking from ripgrep
     matches and current file order as a tie-breaker.

4. Make search responsive without blocking the TUI.
   - Start a new async search as query text changes, preferably with a short
     debounce if node 2 did not already add one.
   - Include a monotonically increasing request token so stale search results
     are ignored.
   - Abort or supersede older in-flight searches when the query changes.
   - Treat `rg` exit code 1 as an empty result set. Treat spawn failures,
     invalid JSON, and other non-zero exits as descriptive errors.

5. Define predictable accept/cancel behavior.
   - Space press opens the popup.
   - Typed printable characters append to the query.
   - Backspace edits the query.
   - Up/Down moves the highlighted result.
   - Enter selects the highlighted result immediately.
   - Esc cancels and leaves the current file unchanged.
   - Space release selects the highlighted result if there is a non-empty query
     and at least one result. If the query is empty or there are no results,
     release should close the popup without changing files and set a clear
     status message.

6. Render the popup as an overlay, not a layout mutation.
   - Center it over the diff pane or the full main review pane.
   - Use `Clear` before rendering the popup so old diff text does not bleed
     through.
   - Show query, loading/error/empty state, and a compact list of file results.
   - Highlight the currently selected result and show enough path/match context
     to debug why a result appeared.

7. Keep errors visible and logged.
   - UI errors should include the query, cwd, command shape, exit status, and
     stderr when present.
   - Parsing errors should include the offending JSON line in truncated form.
   - Do not silently fall back to another search tool if `rg` is missing or
     broken.

## Expected File And API Boundaries

- `src/review/search.rs`
  - Owns ripgrep execution, JSON parsing, and search result ranking.
  - Suggested types:
    - `ReviewSearchQuery { text: String }`
    - `ReviewSearchResult { file_id/path, line, column, preview, score }`
    - `ReviewSearchError { command, cwd, query, kind }`
  - Suggested API:
    - `search_review_files(cwd: &Path, files: &[ReviewFile], query: &str) -> Result<Vec<ReviewSearchResult>>`
    - If node 2 already has `search_files`, extend it rather than adding a
      parallel search path.

- `src/tui/review/quick_search.rs`
  - Owns pure quick-search state transitions.
  - Suggested API:
    - `QuickSearchState::new(request_id)`
    - `insert_char`, `backspace`, `move_selection`, `apply_results`,
      `accept`, and `cancel`
    - Unit tests should live here for query editing, stale result rejection,
      arrow movement, empty-release behavior, and accept behavior.

- `src/tui/review/mod.rs`
  - Routes review key events to the quick-search state when active.
  - Starts async searches and receives `ReviewEvent::SearchFinished`.
  - Applies accepted results through the same file-selection function used by
    normal review navigation.
  - Does not parse ripgrep output directly.

- `src/tui/review/render.rs` if review rendering is split
  - Draws the centered popup and delegates row formatting to small helpers.
  - Keeps overlay rendering separate from side-by-side diff row rendering.

- `src/tui/app.rs`
  - Keeps only coarse mode routing and review event plumbing.
  - Should not contain quick-search matching, ranking, or popup drawing logic.

- `src/tui/mod.rs`
  - Stops globally filtering out every non-press key if review quick search
    needs release events.
  - Prefer forwarding full `KeyEvent`s to `App` and letting mode handlers ignore
    irrelevant `Press`, `Repeat`, and `Release` events.
  - If crossterm keyboard enhancement flags are used to request event types,
    enable and restore them alongside the existing mouse and paste setup.

- `src/tui/shortcuts.rs` if node 1 has landed
  - Review diff pane footer should advertise `hold Space search`.
  - Quick-search popup hints should show `type query`, `Up/Down result`,
    `release Space select`, `Enter select`, and `Esc cancel`.

## Dependencies On Parent Plans

- This node depends on node 2's review mode existing. Do not implement a second
  review screen or a standalone search UI.
- Use node 2's review file identity, selected-file state, diff loading path, and
  ripgrep search module. If any of those are missing, add the smallest missing
  boundary in the node 2 shape before adding held-space behavior.
- If node 1's shortcut metadata/helper has already landed, add quick-search hints
  there. If it has not landed, keep any new hint strings isolated in review TUI
  code so node 1 can centralize them later.
- Preserve node 2's chat/diff focus boundary. Space is a quick-search trigger
  only for the diff/file-selection surface; it remains normal text in chat
  input.

## Handoff Notes For Child Nodes

- Node 4 adds `p + number` quick access and digit jumps. Quick search should
  select files through stable file identity, not current list indexes, so pinned
  slots keep working across search and ordering changes.
- Node 5 adds file ordering modes. Quick search result ranking must be separate
  from the canonical review file order; accepting a result should select a file
  without mutating the order.
- Node 5's AI ordering should be able to reuse the same `ReviewFile` identity
  type. Do not introduce a separate search-only file id.
- Node 6 will review everything. Keep quick-search errors and edge cases visible
  enough for that review pass to diagnose terminal or ripgrep failures quickly.

## Risks And Open Questions

- Terminal release events are the main risk. Some terminals only emit press or
  repeat events, even though crossterm can represent releases. The implementation
  should detect/support release where available and provide Enter/Esc fallback
  without pretending release support exists everywhere.
- Holding Space may produce repeat Space events. These should not add spaces to
  the query or repeatedly restart search.
- Searching only changed files can require passing many paths to `rg`. For very
  large diffs, use stdin/path list support or chunking if argv length becomes a
  real issue.
- Deleted files and binary files may not be searchable by content. They should
  either be searchable by path or shown as explicitly unavailable, never silently
  omitted if that would make file selection confusing.
- `rg --json` reports no matches with exit code 1. That is an empty state, not
  an error.
- Out-of-order async results can select stale files if request tokens are not
  enforced.
- The popup should not steal global quit/edit keys outside its active state. Esc
  cancels the popup first; after cancellation, normal review keys resume.

## Verification For Future Implementation

- Unit test `rg --json` parsing and error shaping, including no-match exit code
  1, invalid JSON, and stderr-bearing failures.
- Unit test quick-search state transitions without a terminal: open, type,
  backspace, move selection, accept, cancel, empty release, and stale result
  rejection.
- Unit test review input routing so Space opens search only in review diff focus
  and not in chat/editor/runner states.
- Unit test that accepting a result calls the shared file-selection path and
  does not reorder the review file list.
- Run `cargo fmt` and `cargo test` after implementation.
- Manually smoke-test in at least one terminal that emits key release events and
  one that does not, confirming the Enter fallback remains clear.
