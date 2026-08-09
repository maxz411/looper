---
name: looper-trees
description: Author, validate, and run Looper tree definition files (looper.toml) — the TOML format that wires coding-agent prompt nodes into dependency graphs with control flow, variables, and whole-tree loops. Use when creating or editing a Looper tree/loop, or when asked to drive Looper.
---

# Looper tree definition files

Looper runs a graph of prompts. Each **node** is one engagement of a coding agent
(codex, cursor, or claude) executed in the repository; **blockers** wire nodes into a
DAG that expresses sequences, parallel fan-out, and joins. Control blocks (`goto`,
`if`, `switch`) re-run parts of the graph, and agent-evaluated **variables** feed
their decisions. A tree is stored as TOML (conventionally `looper.toml`).

Check your work with `looper validate <path>` — it reports every validation error
and previews the execution schedule. `looper validate <path> --json` emits the same
information machine-readably. `looper syntax` prints this reference.

## Minimal file

```toml
[[nodes]]
id = "1"
prompt = "Fix the failing tests in this repository."
```

## Complete example

```toml
title = "add feature with tests"
sandbox = "workspace-write"        # workspace-write (default) | read-only | danger-full-access
agent = "codex"                    # default backend: codex (default) | cursor | claude
worktrees = true                   # default: each node runs in its own git worktree
context_window = 200000            # tokens; drives the auto engagement threshold
inject_budget = 8000               # max chars of upstream output injected per node
max_goto_iterations = 10           # safety cap per control node

[agents.codex]
model = "gpt-5.2-codex"
effort = "high"

[agents.claude]
model = "opus"
effort = "high"
fallback_models = ["sonnet"]

[agents.cursor]
model = "composer-1"

[[variables]]
name = "tests_pass"
type = "boolean"
prompt = "Do all tests referenced by the completed work pass? Inspect the repo and decide."

[[nodes]]
id = "1"
title = "design"
prompt = "Design the feature; write DESIGN.md with the API contract."

[[nodes]]
id = "2"
title = "implement"
prompt = "Implement the feature per DESIGN.md."
blockers = ["1"]

[[nodes]]
id = "3"
title = "write tests"
prompt = "Write thorough tests per DESIGN.md."
blockers = ["1"]                   # runs in parallel with node 2

[[nodes]]
id = "4"
title = "integrate"
prompt = "Merge the implementation and tests; make the suite green."
blockers = ["2", "3"]              # a join: waits for both
engagement = "new"
review = { max_retries = 2, instructions = "Verify the suite is green and the feature matches DESIGN.md." }

[[nodes]]
id = "5"
type = "if"
condition = "%tests_pass"
else_target = "4"                  # loop back to node 4 until tests pass
blockers = ["4"]
```

## Top-level settings

| Key | Type / values | Default | Meaning |
|---|---|---|---|
| `title` | string | none | Display name. |
| `cwd` | path | `"."` | Repository the agents work in. The CLI's `-C` overrides it at launch, so it is usually omitted. |
| `sandbox` | `"workspace-write"`, `"read-only"`, `"danger-full-access"` | `workspace-write` | Passed to the agent CLI for every node. |
| `agent` | `"codex"`, `"cursor"`, `"claude"` | `codex` | Default backend for nodes without their own `agent`. |
| `worktrees` | bool | `true` | Run each node in its own git worktree (needs a clean repo and a writable sandbox); branches are merged back as nodes settle. `false` shares `cwd`. |
| `context_window` | integer | `200000` | Model context size, used for `{ auto = N }` engagement percentage. |
| `inject_budget` | integer | `8000` | Max characters of upstream output injected into a node's prompt; longer context is compacted by the agent first. |
| `max_goto_iterations` | integer | `10` | Each control node may jump at most this many times per run before failing loudly. |
| `[agents.codex]` | `model`, `effort` | none | Backend model/effort overrides for the whole tree. |
| `[agents.cursor]` | `model` | none | Cursor has no effort setting. |
| `[agents.claude]` | `model`, `effort`, `fallback_models` (array) | none | Claude Code overrides. |

## Nodes

Every entry in `[[nodes]]` has:

- `id` (required, string): short and unique — `"1"`, `"2"`, ... by convention. Other
  nodes reference it in `blockers` and jump targets. References may also use a node's
  exact `title`; they are rewritten to ids on load.
- `type`: `"prompt"` (default), `"goto"`, `"if"`, or `"switch"`.
- `blockers` (array): the node runs once every listed node has completed. Omitted or
  empty = a root that starts immediately. The special value `"all"` means "every node
  that is not downstream of this one" — useful for a final checkpoint node.
  The blocker graph must be a DAG (loops are built with control blocks, never with
  blockers).

### Prompt nodes (`type = "prompt"`, the default)

- `prompt` (string): the task. Multi-line TOML strings (`"""..."""`) are fine.
  `%name` references to declared variables are allowed inside prompts.
- `title` (optional): display label, also usable as a reference key.
- `engagement`: how the node relates to its blockers' conversations:
  - `"share"` (default): resume the single blocker's conversation; with several
    blockers (a join) it falls back to a fresh conversation with their outputs injected.
  - `"new"`: always a fresh conversation with blocker outputs injected.
  - `{ auto = 75 }`: share until the blocker conversation reaches 75% of
    `context_window`, then start fresh with injection.
- `agent`, `model`, `effort` (optional): per-node backend overrides.
- `review` (optional table): after the node runs, a reviewer agent judges the output;
  a `revise` verdict re-runs the node with feedback.
  - `max_retries` (default 2), `instructions` (optional reviewer guidance).

### Goto (`type = "goto"`)

- `goto_target` (required): node id to jump to, unconditionally.

A jump resets the target node **and every node downstream of it** to pending, so that
whole region re-runs; workflow variables are re-evaluated afterward. A forward or
sideways jump marks the goto node completed; a backward jump whose target region
contains the goto re-arms it too. Every control node may fire at most
`max_goto_iterations` times per run.

### If (`type = "if"`)

Exactly one of the two forms — never both:

- **Deterministic**: `condition = "%var"` or `"%var OP JSON_LITERAL"`.
  Operators: `==`, `!=`, `<`, `<=`, `>`, `>=`, `contains`, `starts-with`, `ends-with`.
  A bare `%var` requires a boolean variable. Ordered operators need text/integer/number;
  the text operators need text. Text literals must be quoted JSON: `%status == "ready"`.
- **Agent-evaluated**: `prompt = "Is the migration complete?"` and **no** `condition`.
  A read-only agent session answers true/false with a reason. Agent-evaluated ifs
  cannot set `engagement` or `review`.

Branches: `then_target` and/or `else_target` (at least one required). A taken branch
jumps (with the same reset semantics as goto); a missing branch means "continue past
this node". `title` is allowed.

### Switch (`type = "switch"`)

- `switch = "%variable"` (required).
- `switch_cases`: array of `{ value = <JSON-typed literal>, target = "id" }`; values
  must match the variable's declared type and be unique.
- `default_target`: taken when no case matches; with no default and no match the run
  simply continues. At least one case or a default is required.

Goto and switch nodes are pure control: they must not carry `title`, `prompt`,
`agent`, `model`, `effort`, `engagement`, or `review`.

## Variables

```toml
[[variables]]
name = "failures"          # letters, digits, `_`; starts with a letter or `_`; unique
type = "integer"           # text | integer | number | boolean | json
prompt = "How many tests fail on the current tree? Answer from the repo state."
```

After the graph settles (and after every jump), each variable is re-derived by a
read-only agent engagement that sees the settled node outputs and the repository, and
must produce a value of the declared type. Control blocks wait for the variables they
reference. Reference variables as `%name` in conditions, `switch`, and prompts.

## Execution model

- Scheduling: a node runs as soon as all its blockers are complete; independent nodes
  run in parallel. `looper validate` shows the resulting waves.
- Prompts are automatically prefixed with a tree outline and the upstream nodes'
  outputs (bounded by `inject_budget`), so each agent sees the whole plan.
- With `worktrees = true` each node works on its own branch of a clean repo; completed
  branches are merged back (an agent resolves conflicts when needed).
- A whole-tree run may loop: `--iterations N` repeats fresh iterations;
  `--spec[=PATH]` reconciles a SPEC.md checklist after each iteration and stops when
  complete; `--until "condition"` stops when an agent judges the plain-language
  condition satisfied against the repository. These are CLI/TUI settings, not part of
  the tree file.

## Task-loop workflow files (`looper loop <path>`)

A simpler alternative format that compiles into a linear tree
(`plan -> task+review ... -> final review`, one shared conversation):

```toml
title = "cleanup"
sandbox = "workspace-write"
agent = "codex"
engagement = "share"
max_review_retries = 2
tasks = [
  "First task ...",
  "Second task ...",
]
```

## Validation rules (what `looper validate` rejects)

- Blockers referencing missing nodes; cycles in the blocker graph.
- Duplicate or malformed variable names.
- `if` with both `condition` and `prompt`, or neither; empty conditions/prompts.
- Conditions referencing undeclared variables, or operators incompatible with the
  variable's declared type (e.g. `contains` on an integer).
- `switch` without `switch`, without cases and default, with duplicate case values,
  or with case values that don't match the variable type.
- Jump targets (`goto_target`, `then_target`, `else_target`, `default_target`, case
  targets) that are missing or self-referential.
- Control nodes carrying prompt-node fields, or any node carrying control fields that
  belong to a different block type.

## Running

```
looper validate looper.toml          # validate + preview (add --json for tooling)
looper edit [path]                   # open the TUI editor
looper run <path>                    # run in the TUI runner
looper run <path> --headless         # run with plain log output
looper run <path> --until "all tests pass" --iterations 8
looper run <path> --spec=SPEC.md
looper loop <path>                   # run a task-loop workflow file
looper plan "<prompt>" -o tree.toml  # generate a tree from a prompt (codex only)
```

Global flags: `-C <dir>` working directory, `--agent codex|cursor|claude`,
`--model`/`--effort` for the selected backend, plus per-backend
`--codex-model`, `--codex-effort`, `--cursor-model`, `--claude-model`,
`--claude-effort`, `--claude-fallback-model`.
