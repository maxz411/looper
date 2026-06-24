# Compatibility Plan: Node 4

## Goal

Add quick-access slots for files in review mode.

The requested interaction is a good fit for a keyboard-native review workflow:
press `p` followed by a number to pin the currently selected review file, then
press that number later to jump back to the file immediately. The important
architecture choice is that slots must store stable review file identity, not
the file's current position in the list. Node 5 will reorder files, and node 3's
quick search can select files without changing the canonical order, so index
based pins would break quickly.

For v1, use slots `1..9`. Do not add `0` unless a future task asks for it; `0`
has enough common terminal/navigation meanings that it should not be claimed
casually.

## Current Context

- Node 2 introduces `Mode::Review`, review file discovery, selected-file state,
  side-by-side diff loading, and a shared file-selection path.
- Node 3 adds a held-space quick search overlay. While that overlay is active,
  digits are query characters or result-navigation input, not quick-access
  jumps.
- Node 1 plans a typed shortcut/footer helper. Quick access should plug into
  that helper as `pin: p*` and `jump: 1..9`, not hard-code footer text in the
  renderer.
- Node 5 adds review ordering modes on `m1`, `m2`, and `m3`. Quick-access slots
  must keep pointing at the same files after any ordering change.
- `PRINCIPLES.md` says business logic should not live in the TUI. Slot mutation
  and resolution should be pure review state logic; key handling and rendering
  stay in the review TUI module.

## Intended Approach

1. Treat quick access as review-mode state only.
   - Only enable `p + number` and bare digit jumps while review mode is active
     and the diff/file-review surface has focus.
   - Do not intercept digits in the agent chat input, editor insert mode,
     quick-search popup, restore modal, runner steering input, or any other text
     entry surface.
   - Interpret "clicking on that number" as pressing the number key in this
     terminal UI. If mouse-clickable footer slots are added later, they should
     call the same jump API.

2. Add a review-local chord for pinning.
   - Pressing `p` in review diff focus starts a `Pin` pending command.
   - Pressing `1` through `9` while `Pin` is pending assigns the currently
     selected file to that slot.
   - `Esc` cancels the pending pin command.
   - Any other key clears the pending command and shows a descriptive status
     message such as `invalid pin chord pX; use p1..p9 or Esc`.

3. Make bare digits jump to pinned slots.
   - Pressing `1` through `9` with no active overlay or pending review chord
     resolves that slot and selects its file immediately.
   - Jumping must call the same selection function used by normal next/previous
     navigation and search-result acceptance, so diff loading, scroll reset,
     chat context, and status text stay consistent.
   - Jumping should not mutate file ordering and should not change the contents
     of any quick-access slot.

4. Store stable file identity, never list indexes.
   - Slots should store the same `ReviewFileId` or path-based identity used by
     review selection and search results.
   - A jump resolves the stored identity against the current review file set at
     the moment of the jump.
   - Reordering files, changing sort modes, or accepting a quick-search result
     must not invalidate pins.

5. Keep slot assignment predictable.
   - Assigning a slot overwrites the previous value for that slot.
   - Prefer removing the selected file from any other slot when it is assigned
     to a new slot, so each pinned file has one visible number. This avoids
     confusing duplicate jump badges without adding much code.
   - If there is no selected file, `p + number` should fail visibly with a
     message including the slot and review scope.

6. Keep stale and empty slots visible.
   - Jumping to an empty slot should show `quick access slot N is empty`.
   - If a slot points at a file that no longer exists in the current review
     scope, keep the slot value but show a descriptive stale-slot error with the
     slot number and stored path/id. Do not silently clear it.
   - Deleted files that are still part of the diff are not stale; they should be
     selectable and pinnable like any other `ReviewFile`.

7. Render pins as navigation aids, not a new layout.
   - Show slot badges next to pinned files in the review file list if node 2 has
     a file list.
   - Also show the selected file's slot badge in the diff header if it is
     pinned.
   - The footer should advertise `pin: p*` and `jump: 1..9`; while `p` is
     pending, it should show child hints such as `assign: p1..p9` and
     `cancel: Esc`.

8. Log and surface errors clearly.
   - User-facing status should include the slot and file identity whenever a
     pin or jump fails.
   - Stale-slot and invalid-chord cases should be logged with review scope,
     selected file id, and current file count, because those failures are
     debugging signals for internal users.

## Expected File And API Boundaries

- `src/review/files.rs`
  - Owns the stable file identity used by review selection, search results, and
    quick access.
  - If node 2's type is still just `ReviewFile { path, old_path, status }`, add
    or expose a stable id accessor there rather than inventing a pin-only id.
  - The id should be repo-relative and explicit enough to distinguish renames
    and deleted files from ordinary modified files.

- `src/review/quick_access.rs`
  - Owns pure quick-access slot state and resolution.
  - Suggested types:
    - `QuickAccessSlot` for validated slots `1..9`.
    - `QuickAccessSlots` for the slot map.
    - `QuickAccessError::{NoSelectedFile, EmptySlot, MissingFile}` with slot
      and file-id/path context.
  - Suggested API:
    - `QuickAccessSlot::from_digit(char) -> Option<Self>`
    - `QuickAccessSlots::pin(slot, file_id)`
    - `QuickAccessSlots::slot_for(file_id) -> Option<QuickAccessSlot>`
    - `QuickAccessSlots::resolve(slot, files) -> Result<ReviewFileId, QuickAccessError>`
  - This module should not know about key events, rendering, or async diff
    loading.

- `src/review/mod.rs`
  - Exports quick-access types alongside the rest of the review domain.

- `src/tui/review/mod.rs`
  - Owns review input priority:
    1. active quick-search popup from node 3;
    2. active chat/text input;
    3. pending review chord such as `Pin` or node 5's future `Mode`;
    4. bare review navigation keys, including digit jumps.
  - Adds a review pending-command enum if one does not exist yet, for example
    `ReviewPendingCommand::Pin`.
  - Calls pure quick-access APIs and the shared `select_file_by_id` path.
  - Does not store or resolve pins as `usize` indexes.

- `src/tui/review/render.rs` if review rendering is split
  - Renders slot badges in the file list and diff header.
  - Uses helper functions such as `slot_badge_for_file(file_id)` instead of
    manually scanning slots in several renderer branches.

- `src/tui/shortcuts.rs` if node 1 has landed
  - Adds review footer hints for top-level `pin: p*` and `jump: 1..9`.
  - Adds pending-pin footer hints.
  - Leaves node 5's future `mode: m*` chord independent from bare digit jumps.

- `src/tui/app.rs`
  - Keeps only coarse mode routing and review state storage.
  - Should not contain pin resolution, slot mutation, or badge formatting logic.

## Dependencies On Parent Plans

- Node 2 must provide review mode, stable review file records, and a shared file
  selection function. If those are missing, add the smallest missing boundary in
  node 2's intended shape before adding quick access.
- Node 3's quick-search overlay has priority over digit jumps. Digits typed
  while quick search is active should continue to edit the quick-search query or
  interact with that overlay.
- Node 3 should accept search results through stable file identity. Node 4
  should reuse that same identity type and selection path.
- Node 1's shortcut helper should be used if it exists. If it does not exist
  yet, keep any new quick-access hint strings isolated in review TUI code so the
  shortcut helper can centralize them later.

## Handoff Notes For Child Nodes

- Node 5's ordering modes must reorder the review file list without touching
  `QuickAccessSlots`.
- Node 5's `m1`, `m2`, and `m3` chords mean review input must distinguish
  pending `m` from bare digit jumps. With `ReviewPendingCommand::Mode` active,
  `1` changes ordering mode; with no pending command, `1` jumps to quick-access
  slot 1.
- Node 5's AI ordering should not need to know about pinned slots. It should
  return an ordering over every review file id; quick access remains a separate
  navigation layer.
- Node 6 should be able to verify quick access by reading focused pure tests for
  slot mutation/resolution and focused review input-routing tests for key
  priority.

## Risks And Open Questions

- The prompt says "clicking on that number." This terminal app should implement
  number key presses first. Mouse-clickable footer numbers can be a later
  enhancement if the review UI grows clickable controls.
- Digit keys are valuable for other review commands. The current tree reserves
  `m1..m3` for ordering modes, so input priority must be explicit and tested.
- Storing paths as identities can be tricky for renames. Prefer the review
  file identity type from node 2; if it is not strong enough, improve that type
  once instead of adding a quick-access-only workaround.
- Review scope changes can make pins stale. Stale slots should remain visible
  and replaceable rather than disappearing without explanation.
- Very narrow terminals may not have room to show every pinned slot in the
  footer. Prioritize the generic hints `pin: p*` and `jump: 1..9`; render
  detailed slot contents in the file list/header where possible.
- Persisting quick-access slots is not requested. Keep slots in review session
  state for now. If persistence is added later, use a review-session sidecar,
  not the workflow TOML artifact.

## Verification For Future Implementation

- Unit test `QuickAccessSlot::from_digit` accepts `1..9` and rejects other
  characters.
- Unit test pinning a selected file, overwriting a slot, and moving a file from
  one slot to another without duplicate badges.
- Unit test jumping to a pinned file after the file list has been reordered.
- Unit test empty-slot and stale-slot errors include the slot number and stored
  file identity.
- Unit test review input routing so:
  - `p1` pins only in review diff focus;
  - bare `1` jumps only when no overlay or pending chord is active;
  - digits inside quick search are query input;
  - digits inside chat input are text;
  - future `m1` mode handling wins over bare slot `1`.
- Unit test rendering helpers for pinned slot badges if the review file list or
  header is rendered through pure functions.
- Run `cargo fmt` and `cargo test` after implementation.
