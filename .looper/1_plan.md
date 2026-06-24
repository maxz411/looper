# Compatibility Plan: Node 1

## Goal

Make the bottom shortcut bar context-aware for chorded shortcuts.

In normal editor mode, it should show top-level chord families first, for example `add: a*`, `variables: v*`, `delete: d*`, and `run: r*`, alongside non-chord actions. After the user presses a chord prefix such as `a`, the footer should switch to the child commands for that chord, for example `child: aa/ac`, `sibling: as`, `parent: ap`, and `cancel: Esc`.

This is a good direction, but it should not be implemented as another set of hard-coded footer strings. The cleaner architecture is a small typed shortcut/help model that is shared by key dispatch and rendering enough to keep the footer accurate as later review-mode shortcuts are added.

## Current Context

- `src/tui/app.rs` owns editor state, including `EditorState.pending: Option<PendingCommand>`.
- `src/tui/editor.rs` maps key events to actions and currently starts chord state with `PendingCommand::{Add, Delete, Run, Variable}`.
- `src/tui/render.rs` currently renders the bottom footer with hand-written strings in `draw_footer`.
- `PRINCIPLES.md` says the TUI is the primary authoring surface, keybindings should stay small and memorable, and editor actions should call pure tree operations.

## Intended Approach

1. Keep the existing chord state machine.
   - Pressing `a`, `d`, `r`, or `v` should continue to set `app.editor.pending`.
   - The first key in a chord should not mutate the tree.
   - Invalid second keys should keep producing visible, descriptive status messages.

2. Add a TUI-local shortcut description boundary.
   - Prefer a new feature-colocated module such as `src/tui/shortcuts.rs`.
   - It should expose a small function that derives footer hints from `&App`, for example `footer_hints(app: &App) -> Vec<ShortcutHint>` or `footer_line(app: &App) -> Line<'static>`.
   - The model should represent both top-level actions and chord children, rather than storing one opaque string per mode.

3. Make `draw_footer` render the derived hints.
   - `src/tui/render.rs` should stay rendering-only.
   - It should not decide which shortcuts are active beyond asking the shortcut helper for the current app context.

4. Use the active context to choose the footer:
   - Editor normal, no pending chord: show top-level actions and chord prefixes, for example `add: a*`, `variables: v*`, `delete: d*`, `run: r*`, plus direct actions such as move, edit, save, select, quit.
   - Editor normal, `PendingCommand::Add`: show add children, for example `child: aa/ac`, `sibling: as`, `parent: ap`, `goto: ag`, `if: ai`, `switch: aw`, `cancel: Esc`.
   - Editor normal, `PendingCommand::Delete`: show delete children.
   - Editor normal, `PendingCommand::Run`: show run children.
   - Editor normal, `PendingCommand::Variable`: show variable children.
   - Editor insert, picker, select, steer, restore modal, and runner contexts should keep their existing semantics, but their strings can move into the same helper if that keeps the boundary simple.

5. Keep status text and footer text consistent.
   - The footer is passive help.
   - `app.status` should remain the place for action results and invalid chord diagnostics.
   - If the implementation keeps status messages in `editor.rs`, avoid drifting labels by sharing constants or compact helper functions for chord child labels.

## Expected File And API Boundaries

- `src/tui/app.rs`
  - Owns state only.
  - `PendingCommand` may remain here unless the shortcut helper needs a more general public enum later.
  - Avoid adding rendering text here.

- `src/tui/editor.rs`
  - Owns key dispatch and calls tree/app operations.
  - May share shortcut metadata for chord labels, but should not render the footer.
  - Keep invalid chord messages descriptive, including the attempted full chord and accepted choices.

- `src/tui/render.rs`
  - Owns drawing only.
  - Replace hard-coded normal/pending footer strings with the shortcut helper result.

- `src/tui/shortcuts.rs` (planned)
  - Owns footer hint metadata and formatting.
  - Should be mode-aware and pending-command-aware.
  - Should be easy to extend with new review contexts without editing unrelated renderer logic.

Suggested lightweight types:

```rust
pub struct ShortcutHint {
    pub label: &'static str,
    pub keys: &'static str,
    pub chord: bool,
}

pub fn footer_hints(app: &App) -> Vec<ShortcutHint>;
```

The exact API can change during implementation if a `Line` or `Text` return type produces cleaner rendering, but keep the boundary typed and TUI-local.

## Dependencies On Parent Plans

None. This node has no blockers and should not depend on review-mode work.

It should, however, preserve the established looper architecture: TUI state and input handling stay separate from tree mutation logic, and TOML/workflow execution should not be touched.

## Handoff Notes For Child Nodes

- Node 2 introduces review mode and wants `r` as the review shortcut. Do not make node 1 treat `r:run` as a permanent product decision. Centralizing shortcut metadata is the main compatibility point, because node 2 can then change the top-level `r` entry in one place.
- Node 3 adds a held-space quick search popup in review mode. The shortcut helper should be able to represent transient active contexts beyond `PendingCommand`, such as a search overlay.
- Node 4 adds `p + number` quick access. The shortcut model should allow pattern-style hints such as `pin: p1..p9` or `jump: 1..9` without requiring a separate hand-written footer branch for every digit.
- Node 5 adds review ordering modes on `m1`, `m2`, and `m3`. This should fit the same chord family shape as `mode: m*` followed by child hints.
- Node 6 is broad review work. By then, footer hints should be tested enough that new review workflows do not silently drift from actual key handling.

## Risks And Open Questions

- `r` currently starts the run chord, while node 2 wants `r` for review. Node 1 should not choose a new run shortcut. It should only make the shortcut metadata easy to update when review mode lands.
- The footer is one line today. Showing top-level chord families first may overflow on narrow terminals. Prefer deterministic truncation or priority ordering over wrapping the footer into layout-breaking text.
- The prompt says "when they click a"; in this terminal UI, interpret that as pressing `a` unless later work adds mouse-clickable footer commands.
- Existing status messages duplicate footer content. If node 1 only changes the footer, drift can continue. If it introduces shared chord label metadata, keep it small and avoid turning key dispatch into a generic command framework.
- Rendering tests may need to inspect generated footer text without running the full TUI. A pure shortcut helper makes that straightforward.

## Verification For Future Implementation

- Add focused unit tests for the shortcut helper:
  - normal editor mode shows top-level chord prefixes such as `add: a*`;
  - pending add shows child hints such as `child: aa/ac` and no top-level-only add label;
  - pending delete/run/variable contexts show their child hints;
  - insert and picker contexts preserve existing help.
- Keep existing chord behavior tests passing, especially that prefix keys do not mutate the tree.
- Run the relevant Rust test target after implementation, at minimum `cargo test`.
