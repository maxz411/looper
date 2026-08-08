# looper

Build and run agent loops in your terminal. A tree of prompt nodes (wired together
by `blockers`) is scheduled over coding-agent CLIs (codex, claude, cursor-agent),
with per-node git worktrees, engagement strategies (share/new/auto conversations),
workflow variables, and control blocks (`goto` / `if` / `switch`).

Looper is implemented with **Bun + TypeScript + Ink**. The project layout
follows the [pi](https://github.com/earendil-works/pi) monorepo conventions so
that pi's agent runtime can be integrated next:

- `@earendil-works/pi-agent-core` and `@earendil-works/pi-ai` are already
  installed as dependencies of `packages/looper`.
- The seam is `packages/looper/src/agent/types.ts` — the `Agent` interface the
  engine and TUI depend on. Adding a pi-backed in-process backend means one new
  adapter implementing `Agent` plus a new `AgentKind`; nothing in the engine
  (`run.ts`) or the TUI changes.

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

bun run looper                      # open the editor on an empty tree
bun run looper edit examples/tree.toml
bun run looper run examples/tree.toml
bun run looper run examples/tree.toml --headless
bun run looper loop examples/loop.toml
bun run looper plan "build a CLI that ..." -o plan.toml

bun run check                       # tsc --noEmit
bun test
```

Global flags: `-C/--cwd`, `--agent codex|cursor|claude`, `--model`, `--effort`,
`--codex-model`, `--codex-effort`, `--cursor-model`, `--claude-model`,
`--claude-effort`, `--claude-fallback-model`, `--headless`.

## Implementation notes

- Tree TOML files and `.run.json` sidecars retain the established wire format
  (snake_case on disk, camelCase in memory).
- Engine concurrency uses Promises plus a small `Channel` utility. Cancellation
  is threaded through `AgentRequest` with `AbortSignal`.
- Ink has no mouse events or key-release events, so the TUI is keyboard-only;
  select mode renders borderless text so native terminal selection remains
  available.
