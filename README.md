# looper

Build and run agent loops in your terminal. A tree of prompt nodes (wired together
by `blockers`) is scheduled over coding-agent CLIs (codex, claude, cursor-agent),
with per-node git worktrees, engagement strategies (share/new/auto conversations),
workflow variables, and control blocks (`goto` / `if` / `switch`).

Looper is implemented with **Bun + TypeScript + Ink**. A Pi SDK assistant lives
in a dedicated panel at the far right of the editor and runner. Click its
composer (or press `A`) and ask it to plan, edit, run, or monitor the open loop. It writes the
active tree TOML through revision-checked tools; successful writes and external
file edits hot reload into the graph. Read-only project tools let it list files,
read selected line ranges, and search source text beneath the loop cwd without
exposing dependency/build directories or common secret files. Before every
assistant write, a loop linter validates the graph and verifies explicit Codex
model, effort, and Fast settings against `codex debug models`.

If the current loop has no filename, the assistant's first read saves it as
`looper.toml` (or the next unused `looper-N.toml`) in the loop cwd and starts
editing that file. The assistant automatically reuses a local Codex login when
available, or an Anthropic, OpenAI, or Google API key. Set
`LOOPER_ASSISTANT_PROVIDER` and `LOOPER_ASSISTANT_MODEL` together to override
the automatic model choice.

## Layout

```
packages/looper/
  src/
    index.tsx        CLI entry (bin: looper)
    cli.ts           argument parsing and command surface
    tree.ts          the data model: nodes, blockers, validation, TOML round-trip
    workflow.ts      "loop" specs compiled into trees
    engagement.ts    share/new/auto conversation strategies
    run.ts           the engine: ready() -> start, one global reconcile
    planner.ts       structured tree planning from a prompt
    checkpoint.ts    git stash checkpoint before runs
    git.ts           git plumbing
    worktree.ts      per-node worktrees, merging, integration
    agent/           the swappable agent layer (codex/claude/cursor adapters)
    review/          diff review logic (files, diffs, search, ordering, AI order)
    tui/             Ink TUI (editor, runner, review screens)
  test/              Bun test suite
examples/            example tree/loop TOML files
```

## Usage

```sh
bun install

bun run looper                      # open the multi-loop dashboard for this cwd
bun run looper edit examples/tree.toml
bun run looper run examples/tree.toml
bun run looper run examples/tree.toml --headless
bun run looper loop examples/loop.toml
bun run looper plan "build a CLI that ..." -o plan.toml

bun run check                       # tsc --noEmit
bun test
```

Global flags: `-C/--cwd`, `--agent codex|cursor|claude`, `--model`, `--effort`,
`--fast`/`--no-fast`, `--codex-model`, `--codex-effort`,
`--codex-fast`/`--no-codex-fast`, `--cursor-model`, `--claude-model`,
`--claude-effort`, `--claude-fallback-model`, `--headless`.

Codex Fast mode can also be persisted in a tree:

```toml
[agents.codex]
fast = true
```

In the editor or runner, press `F` to toggle Codex Fast mode. A live run applies
the new setting to future turns; press `s` in the editor to persist it.

## Multi-loop dashboard

Launching without a command opens the production dashboard rooted at `-C/--cwd`.
It discovers immediate `looper.toml` and `looper-N.toml` files plus explicit
entries in `.looper/registry.json`. Each card keeps a stable registry identity
and shows its path, progress, and one of five durable statuses:

- `draft`: new or safely resumable, with no active work
- `running`: an engine has a live lease and at least one active node
- `done`: every node completed
- `needs-user-input`: one or more nodes are waiting for an answer
- `error`: failed work, invalid or missing files/state, stale ownership, or a
  failed answer continuation

Status labels and borders remain meaningful with `NO_COLOR`, ASCII-only, and
narrow terminals. Dashboard refresh observes registry, tree, and per-loop state;
it never schedules nodes. Opening a card uses the existing editor/runner and its
single global reconcile loop.

Dashboard controls:

- arrows or `hjkl`: move within the focused Grid or Messages pane
- Enter or double-click: open a loop; in Messages, compose or retry an answer
- Tab: cycle Grid → Messages → Split → Grid
- Shift+Tab: enter Split with the current focus, then toggle pane focus
- mouse wheel/trackpad: scroll cards, the message queue, or message details
- `r`: refresh, or explicitly retry the selected saved answer after resume failure
- Escape: leave the focused input, then collapse to Grid, then clear selection
- `q` or Ctrl-C: quit

The Messages workspace is a global oldest-first queue of unresolved agent
questions. Enter opens the selected request; use Up/Down to highlight a choice,
Space to select it, type when free-form input is allowed, Tab/Shift+Tab to move
among up to three questions, and Enter to submit the complete answer. Escape
closes the composer without losing its draft. Answers are written with a
revision check before the owning `(loop, run, node)` is resumed. If that exact
runtime is unavailable, the answer remains durable as `resume-failed` and can
only be retried explicitly; it is never routed to another loop.

Per-loop platform facts live in `.looper/loops/<loop-id>.json`. Existing tree
TOML and adjacent `.run.json` sidecars remain compatible and are not rewritten
during discovery. Deleted or malformed loop files stay visible as recoverable
error cards so operational context is not silently lost.

## Implementation notes

- Tree TOML files and `.run.json` sidecars retain the established wire format
  (snake_case on disk, camelCase in memory).
- Engine concurrency uses Promises plus a small `Channel` utility. Cancellation
  is threaded through `AgentRequest` with `AbortSignal`.
- The TUI decodes terminal SGR mouse input because Ink has no native mouse-event
  hook. Right-click a node card or its inspector for node actions, or blank graph
  space to add a root; menus support the pointer, wheel, and keyboard. Mouse
  reporting switches off in select mode so native terminal selection remains
  available. In the runner, click the output pane (or press `c`) to open a
  transcript-only selection view.
