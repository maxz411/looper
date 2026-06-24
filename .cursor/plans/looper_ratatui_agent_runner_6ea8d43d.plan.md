---
name: Looper Ratatui Agent Runner
overview: Scaffold a Rust ratatui TUI app in the empty /Users/max/code/looper workspace that runs coding agents in loops. A vim-like modal editor (the primary authoring path) builds graphs of prompt nodes stored as TOML; each node has a short public id, an optional hidden title, and a list of `blockers`. A single global reconcile starts every node whose blockers have all completed. One async runner drives a swappable Agent trait (codex, cursor-agent, claude) with a per-node engagement strategy (new / shared / auto-by-context-%).
todos:
  - id: scaffold
    content: Init cargo binary crate `looper` with Cargo.toml deps (ratatui 0.30, tokio, serde, toml, serde_json, clap, anyhow, thiserror, async-trait) and a runnable ratatui app shell with terminal setup/teardown guard.
    status: completed
  - id: tree-model
    content: "Build pure tree.rs: short public NodeId (smallest free number as a string) + Node (blockers: Vec<NodeId>, optional title) + Tree; helpers get/blocked_by/ready/next_id and an is_acyclic guard over blockers (a DAG)."
    status: completed
  - id: edit-ops
    content: "Implement pure edit ops in tree.rs: add_child (blockers=[selected]), add_parent (insert upstream: N.blockers = selected.blockers; selected.blockers=[N]), add_blocker/remove_blocker (joins; resolvable by id or title), delete_node (drop target from others' blockers); all cycle-guarded."
    status: completed
  - id: engagement
    content: "Implement engagement.rs: EngagementStrategy (New/Share/Auto{threshold_pct}), Upstream (from a node's blockers: combined labeled injection + primary-blocker lineage/context%), Engagement, pure decide_engagement() gated by Agent::supports_resume(); tests for the auto threshold + zero-blocker degrade."
    status: completed
  - id: agent-layer
    content: Define the swappable Agent trait (async-trait OOP interface) + normalized AgentRequest/Conversation/AgentEvent/AgentOutcome/TokenUsage. Implement CodexAgent fully (exec --json / resume / --output-last-message + JSONL parse + activity summaries + usage). Implement CursorAgent (cursor-agent) and ClaudeAgent (claude -p stream-json) behind the same trait.
    status: completed
  - id: planner
    content: Agent-agnostic structured planner (Agent::plan via codex --output-schema; default Unsupported for agents without schema output) for tree generation and per-task context-aware planning; port PLANNER_SCHEMA + normalize/validate.
    status: completed
  - id: workflow-gen
    content: "Implement workflow.rs: self-improving generator emitting a linear blocker chain plan -> (exec+review)* -> final-review with ShareConversation default and ReviewPolicy."
    status: completed
  - id: runner
    content: "Implement run.rs: global reconcile scheduler — ready() = pending nodes whose blockers are all completed; start them, await completions on a channel, re-run ready() each time (React-style diff). Parallel by default; inline review/retry; RunState + RunEvent/Command channels."
    status: completed
  - id: store-cli
    content: Implement TOML load/save in tree.rs (serde Tree) + WorkflowSpec, and cli.rs (new/edit/run/loop/plan, --agent codex|cursor|claude, --headless) wiring.
    status: completed
  - id: tui-editor
    content: "Build the vim-like modal editor: hidden-by-default optional titles (toggle), short ids on nodes, left->right layered layout (each node right of its rightmost blocker); Normal-mode blocker navigation + structural ops (a add child, A add parent, o sibling, dd delete, b add-blocker via id/title fuzzy autocomplete, e engagement, g agent) and Insert-mode field editing; which-key footer."
    status: completed
  - id: tui-runner
    content: "Build the runner/monitor screen and shared app shell hosting editor + runner: input thread -> mpsc, select over input/engine/tick, node tree + node detail + live transcript + colored statuses; r run, x cancel, R retry, q quit."
    status: completed
  - id: persist
    content: Add a small run-state sidecar save/load in run.rs (serde_json next to the tree TOML) with interrupted-run reset (running -> pending). Secondary priority, no separate module.
    status: completed
  - id: verify
    content: cargo build + clippy; build a graph with a join via blockers (added by id and by title autocomplete), save/reload TOML; run it and confirm ready-reconcile order + parallel start, blocker-output injection, shared-session resume on a linear chain, review retry, Auto threshold switch, and --agent codex/cursor/claude swap.
    status: completed
isProject: false
---

# Looper: a ratatui TUI for building and running agent loops

## Goal

A Rust binary crate `looper` (in the currently empty `/Users/max/code/looper`) that:

- Lets you **build prompt graphs in a vim-like modal TUI editor** (the primary authoring path) and stores them as **TOML**.
- Runs **prompt graphs**: each node has a prompt and a list of **`blockers`**; a node runs once all its blockers complete, and its blockers' outputs are injected (and referenceable by id/title in the prompt). Blockers give sequences, parallel fan-out, and joins.
- Runs a **self-improving task loop**: a set of tasks -> one context-aware planning pass -> sequential execute+review per task -> final review, all in one shared conversation (compaction handles context growth), with bounded review-driven retry loops.
- Drives a **swappable Agent** in the background, streaming events into a live TUI. Three agents present locally and targeted: `codex 0.128.0`, `cursor-agent 2026.01.23`, `claude 2.1.178`.

Both workflows are the **same** graph run by one tiny global reconcile over a `dyn Agent`; the only differences are how the graph is built, the default engagement strategy, and which agent is selected.

## Guiding principle: elegance and simplicity

Elegance is the top priority, above feature-completeness or cleverness. Concretely:

- Execution is one global reconcile, like React diffing: whenever a node finishes, recompute which `Pending` nodes now have all their `blockers` completed, and start them. That single `ready()`-then-start step is the entire engine. No recursion, no per-node scheduler.
- A node runs when every node in its `blockers` has completed. Zero blockers => starts immediately. Multiple blockers => a join. One field expresses sequences, parallel fan-out, and joins.
- Every node has a short public id (`1`, `2`, ... then `10`+): it's how blockers are referenced and how a prompt can point at another node's output. Titles are optional and hidden by default.
- Parallelism falls out for free: a reconcile may start several ready nodes at once; a linear blocker chain (the self-improving loop) serializes naturally.
- Keep the module count low; pure logic (tree, ready-set, ids, layout, engagement) stays free of IO so it reads top-to-bottom.

## Architecture

```mermaid
flowchart TD
  cli["cli.rs (clap)"] --> tree["tree.rs (Node/Tree + edit ops + TOML)"]
  cli --> tuiApp["tui/ (editor + runner screens)"]
  tuiApp -->|edit ops| tree
  tree --> run["run.rs (global reconcile + RunState)"]
  workflow["workflow.rs (tasks -> Tree)"] --> tree
  run -->|"dyn Agent"| agent["agent/ (Agent trait)"]
  agent --> codex["CodexAgent"]
  agent --> cursor["CursorAgent"]
  agent --> claude["ClaudeAgent"]
  agent -->|AgentEvent| run
  run -->|RunEvent| tuiApp
```

Files (kept few on purpose): `main.rs`, `cli.rs`, `tree.rs` (data model + edit ops + layout + TOML load/save), `engagement.rs`, `workflow.rs` (self-improving generator), `run.rs` (global reconcile + run state + events), `agent/` (`mod.rs` trait + `process.rs` + `codex.rs`/`cursor.rs`/`claude.rs`), `tui/` (`app.rs`, `editor.rs`, `runner.rs`, `render.rs`).



Layering rule (per the user's clean-separation preference): `tree.rs` / `engagement.rs` / `workflow.rs` are pure (no IO), `agent/` owns process IO behind one trait, `run.rs` reconciles ready nodes, `tui/` only renders snapshots, applies the pure edit ops, and sends commands. Business logic never lives in the TUI.

## The key seam: engagement strategy

This is the abstraction the user explicitly asked for. A node chooses how it engages the agent relative to its blockers:

```rust
// engagement.rs  (pure)
pub enum EngagementStrategy {
    NewConversation,            // fresh session; inject blocker outputs into the prompt
    ShareConversation,          // resume the primary blocker's conversation
    Auto { threshold_pct: u8 }, // share until context% >= threshold, then new+inject
}

// Built by run.rs from the node's completed blockers.
pub struct Upstream<'a> {
    pub lineage_session: Option<&'a SessionId>, // primary (first) blocker's session, for resume
    pub injection: String,                      // every blocker's output, labeled by id (+ title if set)
    pub context_pct: Option<u8>,                // primary blocker's context usage
}

pub enum Engagement {
    New { inject: Option<String> },
    Resume { session_id: SessionId },
}

// `resume_supported` comes from Agent::supports_resume(); when false (or no blockers),
// Share/Auto transparently degrade to New { inject: upstream.injection }.
pub fn decide_engagement(
    s: EngagementStrategy,
    upstream: Option<Upstream>,
    resume_supported: bool,
) -> Engagement
```

`run.rs` calls `decide_engagement(...)` then maps `Engagement` -> `AgentRequest`. The injection always carries every blocker's labeled output, so a prompt that says "build on node 3" has node 3's result available regardless of strategy. Adding a new policy = one enum variant + one match arm; adding a new agent never touches this code.

## Data model: a flat graph of nodes + blockers

One flat list of nodes. Each node has a short public id and a list of `blockers` (other node ids). That single field expresses the whole topology.

```rust
// tree.rs
pub struct NodeId(pub String);        // short + public: "1", "2", ... "10"; smallest free number

pub struct Node {
    pub id: NodeId,
    pub blockers: Vec<NodeId>,         // runs once all are Completed; [] => runs at start; many => a join
    pub title: Option<String>,         // optional; hidden by default in the UI
    pub prompt: String,                // may reference blockers by id or title, e.g. "build on node 3"
    pub engagement: EngagementStrategy,
    pub agent: Option<AgentKind>,      // per-node override of the global agent
    pub review: Option<ReviewPolicy>,  // Some => after running, review and maybe re-run (the "loop")
}

pub struct Tree {
    pub nodes: Vec<Node>,              // flat; stable insertion order
    pub cwd: PathBuf,
    pub sandbox: SandboxMode,
    pub context_window: u32,
    pub agent: AgentKind,             // global default
}

impl Tree {
    pub fn get(&self, id: &NodeId) -> Option<&Node>;
    pub fn blocked_by(&self, id: &NodeId) -> impl Iterator<Item = &Node>; // nodes listing `id`
    pub fn next_id(&self) -> NodeId;          // smallest unused positive integer as a string
    pub fn resolve(&self, key: &str) -> Option<&NodeId>; // by id, else by exact title (autocomplete uses this)
    pub fn is_acyclic(&self) -> bool;         // blockers must form a DAG; guards every edit
}
```

Blockers form a DAG; `is_acyclic` (the one ported cycle check) guards every structural edit. The runner's `ready()` (below) is the entire scheduler — the Electron app's `entry`-node / `ready_nodes` machinery is dropped.

The **self-improving loop** is just a generator in `workflow.rs` that builds a linear blocker chain (each node blocked by the previous):

```mermaid
flowchart LR
  plan["plan (all tasks)"] --> e1["exec T1 (+review)"] --> e2["exec T2 (+review)"] --> e3["exec T3 (+review)"] --> fr["final review"]
```

Every node defaults to `ShareConversation` (so the whole loop is one conversation; compaction handles growth). Each exec node carries a `ReviewPolicy`; after it runs, the runner asks the agent for a structured `{verdict: pass|revise, notes}` and, on `revise`, re-runs the node with `notes` injected up to `max_retries`. That review-and-retry is a plain loop inside the node's run step — no separate scheduler.

## Agent layer (pluggable / swappable)

The agent is the one place the user wants an OOP interface so the backend can be swapped between codex, cursor-agent, and claude. A single `async_trait` defines the contract; the engine only ever sees `dyn Agent`.

```rust
// agent/mod.rs
#[async_trait::async_trait]
pub trait Agent: Send + Sync {
    fn name(&self) -> &'static str;
    fn supports_resume(&self) -> bool;     // gates Share/Auto in decide_engagement
    fn supports_plan(&self) -> bool;       // structured output schema available?

    /// Engage the agent with a prompt, streaming normalized events; resolves to an outcome.
    async fn engage(&self, req: AgentRequest, tx: mpsc::Sender<AgentEvent>) -> Result<AgentOutcome>;

    /// Structured planning (default: Err(Unsupported)); used by the tree/loop planner.
    async fn plan(&self, _req: PlanRequest) -> Result<serde_json::Value> { Err(AgentError::Unsupported.into()) }
}

pub struct AgentRequest { pub cwd: PathBuf, pub sandbox: SandboxMode, pub conversation: Conversation, pub prompt: String }
pub enum Conversation { New, Resume(SessionId) }
pub enum AgentEvent { SessionStarted(SessionId), Assistant(String), Activity(String), Todos(Vec<TodoItem>), SystemMsg(String), Error(String) }
pub struct AgentOutcome { pub session_id: Option<SessionId>, pub final_message: String, pub usage: Option<TokenUsage>, pub failed: bool }
```

Common machinery (spawn `tokio::process::Command`, pipe stdout -> `BufReader.lines()`, forward `AgentEvent`s on the mpsc channel, resolve `AgentOutcome` on exit) lives in `agent/process.rs`; each impl only supplies its argv builder + line->event parser.

- `agent/codex.rs` (fully implemented, mirrors `[main/codex/session.ts](/Users/max/code/meteon-code/apps/electron-desktop/src/main/codex/session.ts)` + `[main/codex/planner.ts](/Users/max/code/meteon-code/apps/electron-desktop/src/main/codex/planner.ts)`): `codex exec --json -c approval_policy=never --sandbox <mode> --skip-git-repo-check --output-last-message <tmp> -C <cwd> <prompt>`; resume appends `resume --json <session_id> <prompt>`; `<tmp>` gives the clean final output. `supports_resume=true`, `supports_plan=true` via `--ephemeral --output-schema <schema>`. Port `handleJsonEvent` + `summarize*` activity mapping; token usage from `turn.completed` for context% (defensive: unknown usage => 0% so `Auto` keeps sharing; window configurable per tree — verify exact field names against codex 0.128 output during build).
- `agent/claude.rs`: `claude -p <prompt> --output-format stream-json --verbose` (+ resume via `--resume <session_id>` / `--continue`; session id from the JSON `init`/`result` events). `supports_resume=true`. `supports_plan` likely false initially (use prompt-coerced JSON fallback).
- `agent/cursor.rs`: `cursor-agent -p <prompt> --output-format stream-json` (resume/`--resume` per its CLI). Map its stream-json events to `AgentEvent`.

Each non-codex parser is wired against its real `--output-format stream-json` schema and flagged for a quick verification pass during the build (their event shapes differ from codex). The `Agent` boundary keeps those differences out of the engine entirely.

## Runner (the whole engine: one global reconcile)

`run.rs` is intentionally tiny. The only logic is "which pending nodes have all blockers completed?" recomputed every time something finishes — exactly the React-diff idea.

```rust
// run.rs  (shape, not final code)
fn ready(tree: &Tree, state: &RunState) -> Vec<NodeId> {
    tree.nodes.iter()
        .filter(|n| state.status(&n.id) == Pending
            && n.blockers.iter().all(|b| state.status(b) == Completed))
        .map(|n| n.id.clone())
        .collect()
}

async fn run(tree: &Tree, agent: Arc<dyn Agent>, tx: Sender<RunEvent>) {
    let mut state = RunState::new(tree);
    let (done_tx, mut done_rx) = mpsc::unbounded_channel();

    for id in ready(tree, &state) { start(tree, &agent, &mut state, id, &done_tx, &tx); }

    while state.any_running() {
        let (id, outcome) = done_rx.recv().await.unwrap();
        state.complete(id, outcome, &tx);                 // record output/session, set Completed/Failed
        for id in ready(tree, &state) {                   // the global re-check, every time
            start(tree, &agent, &mut state, id, &done_tx, &tx);
        }
    }
}
```

`start` marks the node `Running`, builds the `Upstream` from its completed blockers (labeled outputs + primary lineage), calls `decide_engagement` -> `AgentRequest`, and spawns a task that runs `agent.engage(..)`, forwards each `AgentEvent` as a `RunEvent::Transcript`, applies the inline review/retry loop, then sends `(id, outcome)` on `done_tx`. Multiple ready nodes start at once (parallel for free); a linear blocker chain serializes itself. The TUI subscribes to `RunEvent`s and can send `Cancel`/`Retry`. That's the whole engine — no ready-set bookkeeping beyond `ready()`, no graph walker.

## TUI shell

ratatui 0.30 + crossterm. Input read on a dedicated thread -> mpsc (avoids the crossterm event-stream feature/version coupling). `tui/app.rs` `select!`s over input events, `RunEvent`s, and a redraw tick. Terminal setup/teardown via `ratatui::crossterm` (alternate screen + raw mode, restored on panic via a Drop guard). The app hosts two screens that share the node-tree widget: the **Editor** (build/edit a tree) and the **Runner** (execute/monitor). `r` from the editor runs the current tree and switches to the Runner; `Esc`/`q` returns to the Editor.

## Tree editor (vim-like, primary authoring path)

A modal editor in `tui/editor.rs` is the main way to build graphs. The TUI only manipulates an in-memory `Tree` via the pure edit ops in `tree.rs` (no logic in the view), then serializes to TOML. Every op is a couple of field writes plus the `is_acyclic` guard.

Layout: a **left-to-right layered graph**. Each node's column = `0` if it has no blockers, else `1 + max(column of its blockers)` — so every node sits to the right of its rightmost blocker; rows are assigned greedily per column to avoid overlap, and blocker edges are drawn between columns. Each node card shows its short id and a one-line prompt preview; the optional title is hidden by default (`t` toggles titles on the cards; the title always shows in the detail pane).

Modes: `Normal` (navigate + structure) and `Insert` (edit the focused field). Statuses colored.

Normal-mode keys:
- `j` / `k`: move selection within a column; `h` / `l`: move between columns (toward blockers / toward dependents)
- `a`: add a node blocked by the selected one (a downstream node), then Insert on its prompt
- `A`: add an upstream node — see semantics below — then Insert on the new node
- `o`: add a node with the same blockers as the selected (a sibling)
- `b`: add a blocker to the selected node via a fuzzy **autocomplete** over id and title; `B`: remove a blocker
- `dd`: delete selected node (it is dropped from every other node's blockers)
- `e`: cycle engagement strategy (new -> share -> auto{75} -> new)
- `g`: cycle this node's agent override (inherit -> codex -> cursor -> claude)
- `t`: toggle title visibility on cards; `Tab`: cycle focused field (prompt / title); `i` or `Enter`: Insert; `Esc`: Normal
- `:w` (or `s`): save TOML; `:q`: quit; `r`: run

Insert mode: a small multi-line text input edits the focused field; `Esc` commits back to the `Tree`. The blocker picker (`b`) is an inline fuzzy list: type to filter nodes by id or title, `Enter` to add.

### `add_parent` semantics (the user's specific request)

"Add parent pops the selected node to a new parent at the same level as the old parent." In blocker terms, insert N upstream:

```rust
// tree.rs  (pure)
/// New node N inserted between `selected` and its current blockers:
///   N.blockers        = selected.blockers   (N takes the old blockers => "same level as old parent")
///   selected.blockers = [N]                 (selected now blocked only by N)
/// If selected had no blockers, N has none (a new root) and selected.blockers = [N].
pub fn add_parent(tree: &mut Tree, selected: &NodeId) -> NodeId;        // returns N
pub fn add_child(tree: &mut Tree, selected: &NodeId) -> NodeId;         // blockers = [selected]
pub fn add_blocker(tree: &mut Tree, node: &NodeId, blocker: &NodeId);   // join; rejected if it cycles
pub fn remove_blocker(tree: &mut Tree, node: &NodeId, blocker: &NodeId);
pub fn delete_node(tree: &mut Tree, target: &NodeId);                   // remove + drop from others' blockers
```

Every structural op runs `is_acyclic` and is rejected (no-op + status-line flash) if it would create a cycle.

## Runner screen

Layout: left = the same left-to-right layered graph with run statuses; right-top = selected node detail (title, prompt, blockers, engagement, agent, status, context%); right-bottom = live transcript (assistant/activity/todos/errors from `AgentEvent`); footer = `r` run, `x` cancel, `R` retry node, `e` open in editor, `q` quit.

## CLI surface & TOML store

Trees are authored in the editor and persisted as TOML; the CLI opens the editor or runs stored trees:

- `looper` / `looper edit [tree.toml]` — open the vim-like editor (new empty tree if no path)
- `looper new <tree.toml>` — create + open a new tree file
- `looper run <tree.toml>` — load a tree and open the Runner
- `looper loop <loop.toml>` — run the self-improving task loop
- `looper plan "<prompt>" -C <dir> [-o tree.toml]` — generate a tree via the agent's structured planner
- `--agent codex|cursor|claude` (default `codex`) selects the backend; `--headless` runs without the TUI (plain streaming logs)

A per-node `agent` field can override the global `--agent` for that node. `title` is optional. `blockers` entries may be ids or exact titles (resolved to ids on load; the editor saves ids).

```toml
# tree.toml
title = "Refactor api layer"   # graph title (optional)
cwd = "."
sandbox = "workspace-write"
context_window = 200000
agent = "codex"                # global default; per-node `agent` overrides

[[nodes]]
id = "1"
title = "Extract contracts"    # optional; hidden by default in the UI
prompt = "Extract shared types..."
engagement = "new"             # no blockers => runs at start

[[nodes]]
id = "2"
prompt = "Implement A using node 1..."
blockers = ["1"]
engagement = { auto = 75 }
agent = "claude"               # optional per-node override

[[nodes]]
id = "3"
prompt = "Implement B using node 1..."
blockers = ["1"]               # 2 and 3 fan out and run in parallel

[[nodes]]
id = "4"
prompt = "Integrate node 2 and node 3..."
blockers = ["2", "3"]          # a join: runs after both complete
```

```toml
# loop.toml
cwd = "."
sandbox = "workspace-write"
engagement = "share"
max_review_retries = 2
tasks = ["Task 1 ...", "Task 2 ...", "Task 3 ..."]
```

## Dependencies (Cargo.toml)

`ratatui = "0.30"`, `tokio = { version = "1", features = ["full"] }`, `async-trait = "0.1"` (for the `Agent` trait), `serde = { version = "1", features = ["derive"] }`, `toml = "0.8"`, `serde_json = "1"`, `clap = { version = "4", features = ["derive"] }`, `anyhow = "1"`, `thiserror = "1"`. (Optional: `tui-tree-widget` for the node pane; default to a custom widget to keep full control of the vim keymap.)

## Persistence

The tree itself is the durable artifact (its TOML file). Run state (per-node status, session id, output) is kept in memory during a run and optionally written next to the tree as a small sidecar JSON via serde (one `save`/`load` pair in `run.rs`) so an interrupted run can resume; `running` resets to `pending` on load. Secondary priority, no separate module.

## Verification

`cargo build` + `cargo clippy`. In the editor, build a fan-out + join graph using `a`/`A`/`o` and `b` (add a blocker by id and by title autocomplete), toggle titles with `t`, save to TOML, reload, and confirm the layered layout places each node right of its rightmost blocker. Run it (`r`) and confirm the global reconcile starts the two parallel branches together and the join only after both finish, plus blocker-output injection, shared-session resume on a linear chain, review/retry, and live transcript. Run a 1-2 task `looper loop loop.toml` against a throwaway git repo. Confirm `Auto` switches strategy once token usage crosses the threshold, and that `--agent codex|cursor|claude` all stream into the TUI through the same `Agent` trait.