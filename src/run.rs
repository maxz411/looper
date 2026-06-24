//! The engine: one global reconcile. Whenever a node finishes, recompute which
//! pending nodes now have all their blockers completed and start them. That is the
//! entire scheduler — `ready()` then `start`.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::mpsc::{self, UnboundedReceiver, UnboundedSender};
use tokio::task::JoinHandle;

use crate::agent::compact::{CompactRequest, compact};
use crate::agent::process::truncate_chars;
use crate::agent::{
    Agent, AgentEvent, AgentOutcome, AgentRequest, Conversation, PlanRequest, ResponseRequest,
    SessionId, TokenUsage, build_agent,
};
use crate::engagement::{Engagement, Upstream, decide_engagement};
use crate::tree::{
    AgentKind, BlockType, Node, NodeId, ReviewPolicy, SandboxMode, Tree, Variable, VariableType,
    variable_ref_name,
};
use crate::worktree::{MergeReport, Worktree, WorktreeInit, WorktreeManager};

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct RunId(String);

impl RunId {
    fn from_number(number: u64) -> RunId {
        RunId(format!("run-{number}"))
    }

    fn as_str(&self) -> &str {
        &self.0
    }
}

impl std::fmt::Display for RunId {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct NodePlan {
    text: String,
    relative_path: String,
}

/// Lifecycle of a single node within a run.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum NodeStatus {
    Pending,
    Running,
    Completed,
    Failed,
}

impl NodeStatus {
    fn label(self) -> &'static str {
        match self {
            NodeStatus::Pending => "pending",
            NodeStatus::Running => "running",
            NodeStatus::Completed => "completed",
            NodeStatus::Failed => "failed",
        }
    }
}

/// Lifecycle of a computed workflow variable.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum VariableStatus {
    #[default]
    Pending,
    Evaluating,
    Ready,
    Failed,
}

/// Last known value for a workflow variable.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct VariableEvaluation {
    #[serde(default)]
    pub status: VariableStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_fingerprint: Option<String>,
}

impl VariableEvaluation {
    pub fn pending() -> Self {
        VariableEvaluation {
            status: VariableStatus::Pending,
            value: None,
            error: None,
            input_fingerprint: None,
        }
    }

    /// A fresh `name -> pending` map for a tree's declared variables. The single
    /// home for "seed variable evaluations from scratch", shared by the runner and
    /// the TUI's run view.
    pub fn pending_map(tree: &Tree) -> HashMap<String, VariableEvaluation> {
        tree.variables
            .iter()
            .map(|variable| (variable.name.clone(), VariableEvaluation::pending()))
            .collect()
    }

    pub fn evaluating() -> Self {
        VariableEvaluation {
            status: VariableStatus::Evaluating,
            value: None,
            error: None,
            input_fingerprint: None,
        }
    }

    fn ready(value: Value) -> Self {
        VariableEvaluation {
            status: VariableStatus::Ready,
            value: Some(value),
            error: None,
            input_fingerprint: None,
        }
    }

    fn failed(error: impl Into<String>) -> Self {
        VariableEvaluation {
            status: VariableStatus::Failed,
            value: None,
            error: Some(error.into()),
            input_fingerprint: None,
        }
    }

    fn with_input_fingerprint(mut self, fingerprint: String) -> Self {
        self.input_fingerprint = Some(fingerprint);
        self
    }

    fn is_ready_for(&self, fingerprint: &str) -> bool {
        self.status == VariableStatus::Ready
            && self.input_fingerprint.as_deref() == Some(fingerprint)
    }
}

/// Transient node phase metadata for richer visualization.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NodePhase {
    Planning,
    Planned,
    PlanFailed,
    Preparing,
    Merging,
    Running,
    Committing,
}

impl NodePhase {
    pub fn label(self) -> &'static str {
        match self {
            NodePhase::Planning => "plan",
            NodePhase::Planned => "planned",
            NodePhase::PlanFailed => "plan failed",
            NodePhase::Preparing => "prep",
            NodePhase::Merging => "merge",
            NodePhase::Running => "run",
            NodePhase::Committing => "commit",
        }
    }
}

/// Mutable run state, kept separate from the immutable `Tree` so a run can resume.
#[derive(Default, Serialize, Deserialize)]
pub struct RunState {
    pub status: HashMap<NodeId, NodeStatus>,
    pub output: HashMap<NodeId, String>,
    pub session: HashMap<NodeId, SessionId>,
    pub branch: HashMap<NodeId, String>,
    #[serde(default)]
    pub goto_visits: HashMap<NodeId, u32>,
    #[serde(default)]
    pub variables: HashMap<String, VariableEvaluation>,
    #[serde(skip)]
    pub usage: HashMap<NodeId, TokenUsage>,
}

impl RunState {
    pub fn new(tree: &Tree) -> Self {
        let mut state = RunState::default();
        for node in &tree.nodes {
            state.status.insert(node.id.clone(), NodeStatus::Pending);
        }
        reset_variable_state(tree, &mut state);
        state
    }

    pub fn status(&self, id: &NodeId) -> NodeStatus {
        self.status.get(id).copied().unwrap_or(NodeStatus::Pending)
    }

    pub fn any_running(&self) -> bool {
        self.status.values().any(|s| *s == NodeStatus::Running)
    }

    fn reset_node_for_rerun(&mut self, id: &NodeId) {
        self.status.insert(id.clone(), NodeStatus::Pending);
        self.output.remove(id);
        self.session.remove(id);
        self.branch.remove(id);
        self.usage.remove(id);
    }

    fn record(&mut self, id: &NodeId, result: NodeResult) {
        let NodeResult { outcome, branch } = result;
        self.status.insert(
            id.clone(),
            if outcome.failed {
                NodeStatus::Failed
            } else {
                NodeStatus::Completed
            },
        );
        self.output.insert(id.clone(), outcome.final_message);
        if let Some(session) = outcome.session_id {
            self.session.insert(id.clone(), session);
        }
        if let Some(usage) = outcome.usage {
            self.usage.insert(id.clone(), usage);
        }
        if let Some(branch) = branch {
            self.branch.insert(id.clone(), branch);
        }
    }

    /// On resume, treat anything left `Running` as `Pending` so it restarts.
    pub fn reset_running(&mut self) {
        for status in self.status.values_mut() {
            if *status == NodeStatus::Running {
                *status = NodeStatus::Pending;
            }
        }
        for variable in self.variables.values_mut() {
            if variable.status == VariableStatus::Evaluating {
                *variable = VariableEvaluation::pending();
            }
        }
    }

    pub fn save(&self, path: &Path) -> Result<()> {
        std::fs::write(path, serde_json::to_vec_pretty(self)?)?;
        Ok(())
    }

    pub fn load(path: &Path) -> Result<RunState> {
        let mut state: RunState = serde_json::from_slice(&std::fs::read(path)?)?;
        state.reset_running();
        Ok(state)
    }
}

/// The sidecar path for a tree file's run state.
pub fn state_path_for(tree_path: &Path) -> PathBuf {
    tree_path.with_extension("run.json")
}

/// Events streamed to the TUI / headless logger.
#[derive(Debug, Clone)]
pub enum RunEvent {
    PlanStarted(NodeId),
    PlanFinished(NodeId),
    PlanFailed(NodeId),
    Started(NodeId),
    Reset(NodeId),
    Phase(NodeId, NodePhase),
    Worktree(NodeId, String),
    Merge(NodeId, MergeReport),
    Transcript(NodeId, AgentEvent),
    Finished(NodeId, NodeStatus),
    VariableStarted(String),
    VariableFinished(String, VariableEvaluation),
    Notice(String),
    /// The run was interrupted and partial work was committed; awaiting restore/keep.
    Paused,
    Idle,
}

/// Commands from the TUI into a live run.
#[derive(Debug, Clone)]
pub enum Command {
    Retry(NodeId),
    /// Operator guidance for a running node, applied as a follow-up turn.
    Steer(NodeId, String),
    /// Replace the scheduler's graph with the current editor tree.
    UpdateTree(Tree),
    /// Stop scheduling, commit partial work, and wait for restore/keep.
    Pause,
    /// Merge completed run branches back into the base branch after the user keeps changes.
    Integrate,
    Quit,
}

/// Plan every node sequentially, then run to completion without a TUI.
pub async fn run_headless_planned(
    tree: Arc<Tree>,
    default_agent: AgentKind,
    state: RunState,
    sidecar: Option<PathBuf>,
) {
    let (events, mut event_rx) = mpsc::unbounded_channel::<RunEvent>();
    let (_commands, command_rx) = mpsc::unbounded_channel::<Command>();

    let printer = tokio::spawn(async move {
        while let Some(event) = event_rx.recv().await {
            print_event(event);
        }
    });

    run_planned(
        tree,
        default_agent,
        state,
        events,
        command_rx,
        true,
        sidecar,
    )
    .await;
    let _ = printer.await;
}

fn print_event(event: RunEvent) {
    match event {
        RunEvent::PlanStarted(id) => println!("[{id}] planning"),
        RunEvent::PlanFinished(id) => println!("[{id}] plan written"),
        RunEvent::PlanFailed(id) => eprintln!("[{id}] plan failed"),
        RunEvent::Started(id) => println!("[{id}] started"),
        RunEvent::Reset(id) => println!("[{id}] reset"),
        RunEvent::Phase(id, phase) => println!("[{id}] {}", phase.label()),
        RunEvent::Worktree(id, branch) => println!("[{id}] ⎇ {branch}"),
        RunEvent::Merge(id, report) => {
            if report.clean {
                println!("[{id}] merged {} (clean)", report.branch);
            } else {
                println!(
                    "[{id}] merged {} ({} conflicts, resolving)",
                    report.branch,
                    report.conflicts.len()
                );
            }
        }
        RunEvent::Transcript(id, agent_event) => match agent_event {
            AgentEvent::Assistant(text) => println!("[{id}] {text}"),
            AgentEvent::Activity(text) => println!("[{id}] · {text}"),
            AgentEvent::Error(text) => eprintln!("[{id}] error: {text}"),
            AgentEvent::SessionStarted(session) => println!("[{id}] session {session}"),
            AgentEvent::SystemMsg(text) => println!("[{id}] {text}"),
            AgentEvent::Todos(items) => {
                let done = items.iter().filter(|t| t.completed).count();
                println!("[{id}] plan {done}/{} done", items.len());
            }
        },
        RunEvent::Finished(id, status) => println!("[{id}] {status:?}"),
        RunEvent::VariableStarted(name) => println!("[%{name}] evaluating"),
        RunEvent::VariableFinished(name, result) => match result.status {
            VariableStatus::Ready => {
                let value = result.value.unwrap_or(Value::Null);
                println!("[%{name}] = {}", compact_json(&value));
            }
            VariableStatus::Failed => eprintln!(
                "[%{name}] error: {}",
                result
                    .error
                    .unwrap_or_else(|| "variable evaluation failed".to_string())
            ),
            VariableStatus::Pending => println!("[%{name}] pending"),
            VariableStatus::Evaluating => println!("[%{name}] evaluating"),
        },
        RunEvent::Notice(text) => println!("-- {text} --"),
        RunEvent::Paused => println!("-- paused --"),
        RunEvent::Idle => println!("-- idle --"),
    }
}

/// Pending nodes whose every blocker has completed. The whole scheduler.
fn ready(tree: &Tree, state: &RunState) -> Vec<NodeId> {
    tree.nodes
        .iter()
        .filter(|node| {
            state.status(&node.id) == NodeStatus::Pending
                && tree
                    .effective_blockers(node)
                    .iter()
                    .all(|b| state.status(b) == NodeStatus::Completed)
        })
        .map(|node| node.id.clone())
        .collect()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ScheduleOutcome {
    StartedBatch,
    Waiting,
    Idle,
}

/// The running engine: the fixed run context plus the mutable run state. Every
/// scheduling decision is a method here, so the one global reconcile reads as a
/// single object instead of a web of hand-threaded arguments.
struct Engine {
    tree: Arc<Tree>,
    default_agent: AgentKind,
    manager: Option<Arc<WorktreeManager>>,
    plans: Arc<HashMap<NodeId, NodePlan>>,
    events: UnboundedSender<RunEvent>,
    done_tx: UnboundedSender<(NodeId, NodeResult)>,
    done_rx: Option<UnboundedReceiver<(NodeId, NodeResult)>>,
    sidecar: Option<PathBuf>,
    state: RunState,
    agents: HashMap<AgentKind, Arc<dyn Agent>>,
    handles: HashMap<NodeId, JoinHandle<()>>,
    /// Per-running-node channels carrying operator steering messages to the task.
    steer_txs: HashMap<NodeId, UnboundedSender<String>>,
    integrated: bool,
}

impl Engine {
    fn new(
        tree: Arc<Tree>,
        default_agent: AgentKind,
        manager: Option<Arc<WorktreeManager>>,
        plans: Arc<HashMap<NodeId, NodePlan>>,
        events: UnboundedSender<RunEvent>,
        mut state: RunState,
        sidecar: Option<PathBuf>,
    ) -> Engine {
        let (done_tx, done_rx) = mpsc::unbounded_channel();
        sync_variable_state(&tree, &mut state);
        Engine {
            tree,
            default_agent,
            manager,
            plans,
            events,
            done_tx,
            done_rx: Some(done_rx),
            sidecar,
            state,
            agents: HashMap::new(),
            handles: HashMap::new(),
            steer_txs: HashMap::new(),
            integrated: false,
        }
    }

    fn save(&self) {
        if let Some(path) = &self.sidecar {
            let _ = self.state.save(path);
        }
    }

    /// Drive the tree to completion. With `exit_when_idle` the loop returns once
    /// nothing is running (headless); otherwise it stays alive for retries until
    /// `Quit` arrives (the TUI).
    async fn drive(&mut self, mut commands: UnboundedReceiver<Command>, exit_when_idle: bool) {
        let mut done_rx = self
            .done_rx
            .take()
            .expect("Engine::drive called more than once");

        let outcome = self.reconcile(false).await;
        if self.report_scheduler_stop(outcome) && exit_when_idle {
            return;
        }

        loop {
            tokio::select! {
                Some((id, result)) = done_rx.recv() => {
                    self.handles.remove(&id);
                    self.steer_txs.remove(&id);
                    let failed = result.outcome.failed;
                    self.state.record(&id, result);
                    let _ = self.events.send(RunEvent::Finished(
                        id.clone(),
                        if failed { NodeStatus::Failed } else { NodeStatus::Completed },
                    ));
                    self.save();
                    if !self.state.any_running() {
                        let outcome = self.reconcile(true).await;
                        if self.report_scheduler_stop(outcome) && exit_when_idle {
                            return;
                        }
                    }
                }
                Some(command) = commands.recv() => match command {
                    Command::Quit => {
                        for (_, handle) in self.handles.drain() {
                            handle.abort();
                        }
                        return;
                    }
                    Command::Pause => {
                        self.pause().await;
                    }
                    Command::Integrate => {
                        self.integrate(true).await;
                    }
                    Command::Retry(id) => {
                        if matches!(self.state.status(&id), NodeStatus::Failed | NodeStatus::Completed) {
                            self.state.reset_node_for_rerun(&id);
                            self.state.goto_visits.remove(&id);
                            reset_variable_state(&self.tree, &mut self.state);
                            self.integrated = false;
                            // Retry never honors exit_when_idle: it only originates
                            // from the TUI, which keeps the loop alive.
                            let outcome = self.reconcile(false).await;
                            self.report_scheduler_stop(outcome);
                        }
                    }
                    Command::Steer(id, message) => self.steer(&id, message),
                    Command::UpdateTree(tree) => {
                        self.update_tree(tree).await;
                    }
                },
                else => return,
            }
        }
    }

    /// Adopt a validated editor tree while a run is alive. Existing node state is
    /// preserved by id; new nodes start pending, and removed nodes are dropped from
    /// runtime maps after any in-flight task is aborted.
    async fn update_tree(&mut self, tree: Tree) {
        if let Err(error) = tree.validate() {
            let _ = self.events.send(RunEvent::Notice(format!(
                "live tree update rejected: invalid graph: {error}"
            )));
            return;
        }

        let next_ids: HashSet<NodeId> = tree.nodes.iter().map(|node| node.id.clone()).collect();
        for removed in self
            .tree
            .nodes
            .iter()
            .map(|node| node.id.clone())
            .filter(|id| !next_ids.contains(id))
            .collect::<Vec<_>>()
        {
            if let Some(handle) = self.handles.remove(&removed) {
                handle.abort();
            }
            self.steer_txs.remove(&removed);
        }

        sync_state_to_tree(&tree, &mut self.state);
        self.tree = Arc::new(tree);
        self.integrated = false;
        self.save();
        let _ = self
            .events
            .send(RunEvent::Notice("live tree updated".to_string()));

        if !self.state.any_running() {
            let outcome = self.reconcile(false).await;
            self.report_scheduler_stop(outcome);
        }
    }

    /// One turn of the global reconcile. A finished batch always settles first
    /// (`force_settle`); the initial and retry passes only settle when the
    /// scheduler turns out to be blocked on a freshly-reset variable.
    async fn reconcile(&mut self, force_settle: bool) -> ScheduleOutcome {
        if force_settle {
            self.settle().await;
        }
        let mut outcome = self.schedule_next_batch();
        self.save();
        if !force_settle && outcome == ScheduleOutcome::Waiting {
            self.settle().await;
            outcome = self.schedule_next_batch();
            self.save();
        }
        outcome
    }

    /// Forward operator guidance to a running node's task, queued for its next
    /// turn. A node that is no longer running (channel gone or closed) is a no-op
    /// with a notice.
    fn steer(&self, id: &NodeId, message: String) {
        match self.steer_txs.get(id) {
            Some(tx) if tx.send(message.clone()).is_ok() => {
                let _ = self.events.send(RunEvent::Transcript(
                    id.clone(),
                    AgentEvent::SystemMsg(format!("steer queued: {message}")),
                ));
            }
            _ => {
                let _ = self.events.send(RunEvent::Notice(format!(
                    "node `{id}` is not running; steering ignored"
                )));
            }
        }
    }

    /// Announce why the scheduler stopped. Returns whether it is idle/blocked (so
    /// a headless run may exit); `StartedBatch` keeps the run going.
    fn report_scheduler_stop(&self, outcome: ScheduleOutcome) -> bool {
        match outcome {
            ScheduleOutcome::StartedBatch => false,
            ScheduleOutcome::Idle => {
                let _ = self.events.send(RunEvent::Idle);
                true
            }
            ScheduleOutcome::Waiting => {
                let _ = self.events.send(RunEvent::Notice(
                    "scheduler waiting for variable values after recompute".to_string(),
                ));
                let _ = self.events.send(RunEvent::Idle);
                true
            }
        }
    }

    /// Find every ready node and start it: advance control nodes until the graph
    /// stops changing, then start all ready prompt nodes. The whole scheduler.
    fn schedule_next_batch(&mut self) -> ScheduleOutcome {
        debug_assert!(!self.state.any_running());

        loop {
            if self.run_ready_control_nodes() {
                continue;
            }
            if self.start_ready_prompt_nodes() > 0 {
                return ScheduleOutcome::StartedBatch;
            }
            return if ready(&self.tree, &self.state).is_empty() {
                ScheduleOutcome::Idle
            } else {
                ScheduleOutcome::Waiting
            };
        }
    }

    /// Advance the first ready control node, returning whether one advanced so the
    /// caller recomputes readiness from scratch.
    fn run_ready_control_nodes(&mut self) -> bool {
        for id in ready(&self.tree, &self.state) {
            if self.state.status(&id) != NodeStatus::Pending {
                continue;
            }
            let Some(block_type) = self.tree.get(&id).map(|node| node.block_type) else {
                continue;
            };
            let step = match block_type {
                BlockType::Prompt => continue,
                BlockType::Goto => {
                    run_goto(
                        &self.tree,
                        &mut self.state,
                        &id,
                        &self.events,
                        &mut self.handles,
                    );
                    ControlStep::Advanced
                }
                BlockType::If => run_if(
                    &self.tree,
                    &mut self.state,
                    &id,
                    &self.events,
                    &mut self.handles,
                ),
                BlockType::Switch => run_switch(
                    &self.tree,
                    &mut self.state,
                    &id,
                    &self.events,
                    &mut self.handles,
                ),
            };
            if step == ControlStep::Advanced {
                return true;
            }
        }
        false
    }

    /// Start every ready prompt node concurrently. Returns how many started.
    fn start_ready_prompt_nodes(&mut self) -> usize {
        let mut started = 0;
        for id in ready(&self.tree, &self.state) {
            if self.state.status(&id) != NodeStatus::Pending {
                continue;
            }
            let is_prompt = self
                .tree
                .get(&id)
                .is_some_and(|node| node.block_type == BlockType::Prompt);
            if !is_prompt {
                continue;
            }
            self.start(&id);
            started += 1;
        }
        started
    }

    /// Mark a node running, decide its engagement from completed blockers, and spawn it.
    fn start(&mut self, id: &NodeId) {
        let tree = self.tree.clone();
        let Some(node) = tree.get(id) else { return };
        let kind = node.agent.unwrap_or(self.default_agent);
        let agent = self
            .agents
            .entry(kind)
            .or_insert_with(|| build_agent(kind, &tree.agent_configs))
            .clone();

        // The prompt head (node prompt + tree outline) is fixed; the upstream
        // injection is kept raw here and compacted later in the task, where the
        // agent and the resolved cwd are available.
        let conversation;
        let inject_blocks;
        let upstream_ids = tree.effective_blockers(node);
        let head = compose_head(node, &tree.prompt_outline(), self.plans.get(&node.id));
        {
            let upstream = build_upstream(&tree, &self.state, &upstream_ids, tree.context_window);
            match decide_engagement(node.engagement, upstream, agent.supports_resume()) {
                Engagement::New { inject: context } => {
                    conversation = Conversation::New;
                    inject_blocks = context
                        .filter(|context| !context.trim().is_empty())
                        .map(|_| build_injection_blocks(&tree, &self.state, &upstream_ids))
                        .unwrap_or_default();
                }
                Engagement::Resume { session_id } => {
                    conversation = Conversation::Resume(session_id);
                    inject_blocks = Vec::new();
                }
            }
        }

        // Worktrees are based off the completed blockers' branches.
        let base_branches: Vec<String> = upstream_ids
            .iter()
            .filter_map(|b| self.state.branch.get(b).cloned())
            .collect();

        self.state.status.insert(id.clone(), NodeStatus::Running);
        let _ = self.events.send(RunEvent::Started(id.clone()));

        let task = TaskInput {
            id: id.clone(),
            review: node.review.clone(),
            sandbox: tree.sandbox,
            fallback_cwd: tree.cwd.clone(),
            conversation,
            head,
            inject_blocks,
            inject_budget: tree.inject_budget,
            base_branches,
        };

        // A fresh steering channel for this run of the node; the sender stays here
        // so commands can reach the task, the receiver moves into it.
        let (steer_tx, steer_rx) = mpsc::unbounded_channel::<String>();
        self.steer_txs.insert(id.clone(), steer_tx);

        let manager = self.manager.clone();
        let events = self.events.clone();
        let done = self.done_tx.clone();
        let handle = tokio::spawn(async move {
            let node_id = task.id.clone();
            let result = run_node(agent, manager, task, steer_rx, events).await;
            let _ = done.send((node_id, result));
        });
        self.handles.insert(id.clone(), handle);
    }

    /// Recompute everything after a batch: merge finished branches, then re-derive
    /// the workflow variables from the settled run snapshot.
    async fn settle(&mut self) {
        self.integrate(false).await;
        self.evaluate_variables().await;
    }

    /// Merge completed sink branches back into the base branch once everything settles.
    async fn integrate(&mut self, partial: bool) {
        let Some(manager) = self.manager.clone() else {
            return;
        };
        if self.integrated {
            return;
        }
        if !partial {
            let all_done = self
                .tree
                .nodes
                .iter()
                .all(|n| self.state.status(&n.id) == NodeStatus::Completed);
            if !self.tree.nodes.is_empty() && !all_done {
                return; // leave branches alone if the run did not fully succeed
            }
        } else {
            if let Ok(committed) = manager.commit_dirty_worktrees().await {
                for (id, branch) in committed {
                    self.state.branch.insert(id, branch);
                }
                self.save();
            }
            if self.state.branch.is_empty() {
                let _ = self
                    .events
                    .send(RunEvent::Notice("nothing to integrate".to_string()));
                return;
            }
        }
        self.integrated = true;

        let tree = self.tree.clone();
        let branches = if partial {
            branch_merge_order(&tree, &self.state.branch)
        } else {
            sink_branch_merge_order(&tree, &self.state.branch)
        };
        for (node_id, branch) in branches {
            match manager.merge_to_base(&branch).await {
                Ok(report) => {
                    let _ = self.events.send(RunEvent::Notice(if report.clean {
                        format!(
                            "integrated {branch} ({node_id}) into {}",
                            manager.base_branch()
                        )
                    } else {
                        format!(
                            "{branch} ({node_id}): {} conflicts merging to base",
                            report.conflicts.len()
                        )
                    }));
                }
                Err(error) => {
                    let _ = self
                        .events
                        .send(RunEvent::Notice(format!("integrate failed: {error}")));
                }
            }
        }
        let _ = manager.remove_run_worktrees().await;
    }

    /// Interrupt the run: stop in-flight nodes and commit any dirty worktrees.
    async fn pause(&mut self) {
        for (_, handle) in self.handles.drain() {
            handle.abort();
        }
        self.steer_txs.clear();
        self.state.reset_running();
        if let Some(manager) = &self.manager {
            match manager.commit_dirty_worktrees().await {
                Ok(committed) => {
                    for (id, branch) in committed {
                        self.state.branch.insert(id, branch);
                    }
                }
                Err(error) => {
                    let _ = self
                        .events
                        .send(RunEvent::Notice(format!("partial commit failed: {error}")));
                }
            }
        }
        self.save();
        let _ = self.events.send(RunEvent::Paused);
    }

    /// Re-derive every workflow variable from the settled snapshot, skipping any
    /// whose inputs are unchanged (fingerprint match).
    async fn evaluate_variables(&mut self) {
        sync_variable_state(&self.tree, &mut self.state);

        let tree = self.tree.clone();
        let kind = self.default_agent;
        for variable in &tree.variables {
            let inputs = variable_inputs(&tree, &self.state, variable);
            if let Some(current) = self
                .state
                .variables
                .get(&variable.name)
                .filter(|evaluation| evaluation.is_ready_for(&inputs.fingerprint))
                .cloned()
            {
                let _ = self
                    .events
                    .send(RunEvent::VariableFinished(variable.name.clone(), current));
                continue;
            }

            self.state
                .variables
                .insert(variable.name.clone(), VariableEvaluation::evaluating());
            let _ = self
                .events
                .send(RunEvent::VariableStarted(variable.name.clone()));

            let agent = self
                .agents
                .entry(kind)
                .or_insert_with(|| build_agent(kind, &tree.agent_configs))
                .clone();
            let result = evaluate_variable(agent.as_ref(), &tree, variable, inputs).await;

            self.state
                .variables
                .insert(variable.name.clone(), result.clone());
            let _ = self
                .events
                .send(RunEvent::VariableFinished(variable.name.clone(), result));
        }
    }
}

fn run_goto(
    tree: &Tree,
    state: &mut RunState,
    id: &NodeId,
    events: &UnboundedSender<RunEvent>,
    handles: &mut HashMap<NodeId, JoinHandle<()>>,
) {
    let Some(node) = tree.get(id) else { return };
    let Some(target) = node.goto_target.clone() else {
        fail_control(
            state,
            id,
            events,
            format!("goto node `{id}` is missing goto_target"),
        );
        return;
    };
    jump_to_target(
        tree,
        state,
        id,
        target,
        format!("goto {id}"),
        events,
        handles,
    );
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ControlStep {
    Waiting,
    Advanced,
}

fn run_if(
    tree: &Tree,
    state: &mut RunState,
    id: &NodeId,
    events: &UnboundedSender<RunEvent>,
    handles: &mut HashMap<NodeId, JoinHandle<()>>,
) -> ControlStep {
    let Some(node) = tree.get(id) else {
        return ControlStep::Advanced;
    };
    let Some(condition) = node.condition.as_deref() else {
        fail_control(
            state,
            id,
            events,
            format!("if node `{id}` is missing condition"),
        );
        return ControlStep::Advanced;
    };
    let value = match read_control_variable(state, id, "condition", condition) {
        Ok(Some(value)) => value,
        Ok(None) => return ControlStep::Waiting,
        Err(error) => {
            fail_control(state, id, events, error);
            return ControlStep::Advanced;
        }
    };
    let Some(condition_value) = value.as_bool() else {
        fail_control(
            state,
            id,
            events,
            format!(
                "if node `{id}` condition `{}` expected boolean but got {}",
                condition.trim(),
                compact_json(value)
            ),
        );
        return ControlStep::Advanced;
    };

    let target = if condition_value {
        node.then_target.clone()
    } else {
        node.else_target.clone()
    };
    let branch = if condition_value { "true" } else { "false" };
    if let Some(target) = target {
        jump_to_target(
            tree,
            state,
            id,
            target,
            format!("if {id} {} = {branch}", condition.trim()),
            events,
            handles,
        );
    } else {
        complete_control(
            state,
            id,
            events,
            format!("if {id} {} = {branch}; continuing", condition.trim()),
        );
    }
    ControlStep::Advanced
}

fn run_switch(
    tree: &Tree,
    state: &mut RunState,
    id: &NodeId,
    events: &UnboundedSender<RunEvent>,
    handles: &mut HashMap<NodeId, JoinHandle<()>>,
) -> ControlStep {
    let Some(node) = tree.get(id) else {
        return ControlStep::Advanced;
    };
    let Some(switch_ref) = node.switch_ref.as_deref() else {
        fail_control(
            state,
            id,
            events,
            format!("switch node `{id}` is missing switch"),
        );
        return ControlStep::Advanced;
    };
    let value = match read_control_variable(state, id, "switch", switch_ref) {
        Ok(Some(value)) => value,
        Ok(None) => return ControlStep::Waiting,
        Err(error) => {
            fail_control(state, id, events, error);
            return ControlStep::Advanced;
        }
    };
    let target = node
        .switch_cases
        .iter()
        .find(|case| case.value == *value)
        .map(|case| case.target.clone())
        .or_else(|| node.default_target.clone());
    let value_text = compact_json(value);
    if let Some(target) = target {
        jump_to_target(
            tree,
            state,
            id,
            target,
            format!("switch {id} {} = {}", switch_ref.trim(), value_text),
            events,
            handles,
        );
    } else {
        complete_control(
            state,
            id,
            events,
            format!(
                "switch {id} {} = {}; no case matched, continuing",
                switch_ref.trim(),
                value_text
            ),
        );
    }
    ControlStep::Advanced
}

fn read_control_variable<'a>(
    state: &'a RunState,
    id: &NodeId,
    field: &str,
    reference: &str,
) -> std::result::Result<Option<&'a Value>, String> {
    let Some(name) = variable_ref_name(reference) else {
        return Err(format!(
            "node `{id}` {field} `{}` is invalid; expected `%var_name`",
            reference.trim()
        ));
    };
    let Some(result) = state.variables.get(name) else {
        return Err(format!(
            "node `{id}` {field} variable `%{name}` is missing from run state; expected a declared workflow variable"
        ));
    };
    match result.status {
        VariableStatus::Ready => {
            result.value.as_ref().map(Some).ok_or_else(|| {
                format!("variable `%{name}` is ready but has no value for node `{id}`")
            })
        }
        VariableStatus::Failed => Err(format!(
            "node `{id}` {field} variable `%{name}` failed: {}",
            result
                .error
                .as_deref()
                .unwrap_or("variable evaluation failed without an error")
        )),
        VariableStatus::Pending | VariableStatus::Evaluating => Ok(None),
    }
}

fn jump_to_target(
    tree: &Tree,
    state: &mut RunState,
    id: &NodeId,
    target: NodeId,
    description: String,
    events: &UnboundedSender<RunEvent>,
    handles: &mut HashMap<NodeId, JoinHandle<()>>,
) {
    if tree.get(&target).is_none() {
        fail_control(
            state,
            id,
            events,
            format!("control node `{id}` targets missing node `{target}`"),
        );
        return;
    }

    let visits = state.goto_visits.get(id).copied().unwrap_or(0) + 1;
    if visits > tree.max_goto_iterations {
        fail_control(
            state,
            id,
            events,
            format!(
                "control node `{id}` exceeded max_goto_iterations={} while targeting `{target}`",
                tree.max_goto_iterations
            ),
        );
        return;
    }
    state.goto_visits.insert(id.clone(), visits);

    let mut reset_ids: HashSet<NodeId> = tree.descendants_of(&target).into_iter().collect();
    reset_ids.insert(target.clone());
    reset_ids.insert(id.clone());
    let ordered: Vec<NodeId> = tree
        .nodes
        .iter()
        .filter(|node| reset_ids.contains(&node.id))
        .map(|node| node.id.clone())
        .collect();

    let message = format!(
        "{description} -> {target} ({visits}/{})",
        tree.max_goto_iterations
    );
    let _ = events.send(RunEvent::Notice(message.clone()));
    let _ = events.send(RunEvent::Transcript(
        id.clone(),
        AgentEvent::SystemMsg(message),
    ));

    for reset_id in ordered {
        if let Some(handle) = handles.remove(&reset_id) {
            handle.abort();
        }
        state.reset_node_for_rerun(&reset_id);
        let _ = events.send(RunEvent::Reset(reset_id));
    }
    reset_variable_state(tree, state);
}

fn complete_control(
    state: &mut RunState,
    id: &NodeId,
    events: &UnboundedSender<RunEvent>,
    message: String,
) {
    state.status.insert(id.clone(), NodeStatus::Completed);
    state.output.insert(id.clone(), message.clone());
    let _ = events.send(RunEvent::Transcript(
        id.clone(),
        AgentEvent::SystemMsg(message),
    ));
    let _ = events.send(RunEvent::Finished(id.clone(), NodeStatus::Completed));
}

fn fail_control(
    state: &mut RunState,
    id: &NodeId,
    events: &UnboundedSender<RunEvent>,
    error: String,
) {
    state.status.insert(id.clone(), NodeStatus::Failed);
    let _ = events.send(RunEvent::Transcript(id.clone(), AgentEvent::Error(error)));
    let _ = events.send(RunEvent::Finished(id.clone(), NodeStatus::Failed));
}

fn reset_variable_state(tree: &Tree, state: &mut RunState) {
    state.variables = VariableEvaluation::pending_map(tree);
}

fn sync_variable_state(tree: &Tree, state: &mut RunState) {
    state
        .variables
        .retain(|name, _| tree.variables.iter().any(|v| v.name == *name));
    for variable in &tree.variables {
        state
            .variables
            .entry(variable.name.clone())
            .or_insert_with(VariableEvaluation::pending);
    }
}

fn sync_state_to_tree(tree: &Tree, state: &mut RunState) {
    let ids: HashSet<NodeId> = tree.nodes.iter().map(|node| node.id.clone()).collect();
    state.status.retain(|id, _| ids.contains(id));
    state.output.retain(|id, _| ids.contains(id));
    state.session.retain(|id, _| ids.contains(id));
    state.branch.retain(|id, _| ids.contains(id));
    state.goto_visits.retain(|id, _| ids.contains(id));
    state.usage.retain(|id, _| ids.contains(id));
    for node in &tree.nodes {
        state
            .status
            .entry(node.id.clone())
            .or_insert(NodeStatus::Pending);
    }
    sync_variable_state(tree, state);
}

async fn create_run_directory(
    cwd: &Path,
    events: &UnboundedSender<RunEvent>,
) -> Option<RunDirectory> {
    match RunDirectory::create(cwd).await {
        Ok(run_dir) => {
            let _ = events.send(RunEvent::Notice(format!("run id {}", run_dir.id())));
            Some(run_dir)
        }
        Err(error) => {
            let _ = events.send(RunEvent::Notice(format!("run setup failed: {error}")));
            let _ = events.send(RunEvent::Idle);
            None
        }
    }
}

/// Drive `tree` to completion. With `exit_when_idle` the loop returns once nothing
/// is running (headless); otherwise it stays alive for retries until `Quit`.
pub async fn run(
    tree: Arc<Tree>,
    default_agent: AgentKind,
    state: RunState,
    events: UnboundedSender<RunEvent>,
    commands: UnboundedReceiver<Command>,
    exit_when_idle: bool,
    sidecar: Option<PathBuf>,
) {
    let Some(run_dir) = create_run_directory(&tree.cwd, &events).await else {
        return;
    };
    let manager = build_manager(&tree, run_dir.id(), &events).await;
    Engine::new(
        tree,
        default_agent,
        manager,
        Arc::new(HashMap::new()),
        events,
        state,
        sidecar,
    )
    .drive(commands, exit_when_idle)
    .await;
}

/// Write per-node compatibility plans first, then run the tree with each plan
/// attached to that node's prompt.
pub async fn run_planned(
    tree: Arc<Tree>,
    default_agent: AgentKind,
    mut state: RunState,
    events: UnboundedSender<RunEvent>,
    mut commands: UnboundedReceiver<Command>,
    exit_when_idle: bool,
    sidecar: Option<PathBuf>,
) {
    let Some(run_dir) = create_run_directory(&tree.cwd, &events).await else {
        return;
    };
    let manager = build_manager(&tree, run_dir.id(), &events).await;
    let mut live_tree = tree.clone();
    let plans = {
        let mut planning = Box::pin(write_run_plans(&tree, &run_dir, default_agent, &events));
        loop {
            tokio::select! {
                result = &mut planning => break result,
                Some(command) = commands.recv() => match command {
                    Command::Quit => {
                        let _ = events.send(RunEvent::Notice("planning interrupted".to_string()));
                        reset_planning_visuals(&tree, &events);
                        let _ = events.send(RunEvent::Idle);
                        return;
                    }
                    Command::Pause => {
                        let _ = events.send(RunEvent::Notice("planning interrupted".to_string()));
                        reset_planning_visuals(&tree, &events);
                        let _ = events.send(RunEvent::Paused);
                        return;
                    }
                    Command::Integrate => {
                        let _ = events.send(RunEvent::Notice("nothing to integrate".to_string()));
                    }
                    Command::Retry(id) | Command::Steer(id, _) => {
                        let _ = events.send(RunEvent::Notice(format!(
                            "ignored command for node `{id}` while planning"
                        )));
                    }
                    Command::UpdateTree(updated) => match updated.validate() {
                        Ok(()) => {
                            sync_state_to_tree(&updated, &mut state);
                            live_tree = Arc::new(updated);
                            let _ = events.send(RunEvent::Notice(
                                "live tree update will apply after planning".to_string(),
                            ));
                        }
                        Err(error) => {
                            let _ = events.send(RunEvent::Notice(format!(
                                "live tree update rejected: invalid graph: {error}"
                            )));
                        }
                    },
                },
            }
        }
    };

    let plans = match plans {
        Ok(plans) => Arc::new(plans),
        Err(error) => {
            let _ = events.send(RunEvent::Notice(format!("planning failed: {error}")));
            let _ = events.send(RunEvent::Idle);
            return;
        }
    };

    reset_planning_visuals(&tree, &events);

    Engine::new(
        live_tree,
        default_agent,
        manager,
        plans,
        events,
        state,
        sidecar,
    )
    .drive(commands, exit_when_idle)
    .await;
}

/// Clear every node's transient run visuals: after planning finishes (before the
/// run starts) and when planning is interrupted.
fn reset_planning_visuals(tree: &Tree, events: &UnboundedSender<RunEvent>) {
    for node in &tree.nodes {
        let _ = events.send(RunEvent::Reset(node.id.clone()));
    }
}

const PLAN_WRITE_ATTEMPTS: usize = 3;

async fn write_run_plans(
    tree: &Tree,
    run_dir: &RunDirectory,
    default_agent: AgentKind,
    events: &UnboundedSender<RunEvent>,
) -> Result<HashMap<NodeId, NodePlan>> {
    let _ = events.send(RunEvent::Notice(format!(
        "writing plans in {}",
        run_dir.relative
    )));

    let order = planning_order(tree)?;
    let outline = tree.prompt_outline();
    let mut agents: HashMap<AgentKind, Arc<dyn Agent>> = HashMap::new();
    let mut plans = HashMap::new();

    for id in order {
        let node = tree
            .get(&id)
            .with_context(|| format!("planning order referenced missing node `{id}`"))?;
        let kind = node.agent.unwrap_or(default_agent);
        let agent = agents
            .entry(kind)
            .or_insert_with(|| build_agent(kind, &tree.agent_configs))
            .clone();
        let plan_file = run_dir.plan_file(&id)?;

        let parent_plans = render_parent_plans(tree, node, &plans);
        let _ = events.send(RunEvent::PlanStarted(id.clone()));
        let _ = events.send(RunEvent::Transcript(
            id.clone(),
            AgentEvent::Activity(format!("Writing plan {}", plan_file.relative)),
        ));

        match write_node_plan(
            agent,
            tree,
            node,
            &plan_file,
            &outline,
            &parent_plans,
            events,
        )
        .await
        {
            Ok(plan) => {
                plans.insert(
                    id.clone(),
                    NodePlan {
                        text: plan,
                        relative_path: plan_file.relative.clone(),
                    },
                );
                let _ = events.send(RunEvent::Transcript(
                    id.clone(),
                    AgentEvent::SystemMsg(format!("wrote {}", plan_file.relative)),
                ));
                let _ = events.send(RunEvent::PlanFinished(id));
            }
            Err(error) => {
                let _ = events.send(RunEvent::Transcript(
                    id.clone(),
                    AgentEvent::Error(format!("plan failed: {error}")),
                ));
                let _ = events.send(RunEvent::PlanFailed(id.clone()));
                bail!(
                    "node `{id}` failed to write {}: {error}",
                    plan_file.relative
                );
            }
        }
    }

    Ok(plans)
}

async fn write_node_plan(
    agent: Arc<dyn Agent>,
    tree: &Tree,
    node: &Node,
    plan_file: &PlanFile,
    outline: &str,
    parent_plans: &str,
    events: &UnboundedSender<RunEvent>,
) -> Result<String> {
    let relative_path = plan_file.relative.as_str();
    let mut conversation = Conversation::New;

    for attempt in 0..PLAN_WRITE_ATTEMPTS {
        let prompt = if attempt == 0 {
            compose_plan_prompt(node, relative_path, outline, parent_plans)
        } else {
            compose_plan_retry_prompt(node, relative_path, outline, parent_plans)
        };
        let req = AgentRequest {
            cwd: tree.cwd.clone(),
            sandbox: tree.sandbox,
            conversation: conversation.clone(),
            prompt,
        };
        let outcome = engage(&agent, &node.id, req, events).await;
        if outcome.failed {
            bail!("{} exited unsuccessfully", agent.name());
        }
        if let Some(plan) = read_written_plan(&plan_file.path).await? {
            return Ok(plan);
        }

        let _ = events.send(RunEvent::Transcript(
            node.id.clone(),
            AgentEvent::Error(format!(
                "{relative_path} was not written; asking the same agent thread to write it"
            )),
        ));
        conversation = resume_or_new(agent.as_ref(), outcome.session_id.as_ref());
    }

    bail!(
        "{} did not create a non-empty {} after {} attempts",
        agent.name(),
        relative_path,
        PLAN_WRITE_ATTEMPTS
    )
}

fn compose_plan_prompt(
    node: &Node,
    relative_path: &str,
    outline: &str,
    parent_plans: &str,
) -> String {
    format!(
        "Write the compatibility plan for looper node `{}`.\n\
Save it as Markdown at exactly `{relative_path}`. Overwrite that file if it exists.\n\
Do not implement the task yet. Do not modify any file except `{relative_path}`.\n\n\
{}\n\n\
The plan should make this node's future work compatible with the rest of the tree. Include the intended approach, expected file/API boundaries, dependencies on parent plans, handoff notes for child nodes, and risks or open questions.",
        node.id,
        plan_context_block(node, outline, parent_plans)
    )
}

fn compose_plan_retry_prompt(
    node: &Node,
    relative_path: &str,
    outline: &str,
    parent_plans: &str,
) -> String {
    format!(
        "Your previous response did not create a non-empty `{relative_path}`.\n\
Please write this exact file now: `{relative_path}`.\n\
Do not modify any other files. It must be a Markdown compatibility plan for node `{}`.\n\n\
{}",
        node.id,
        plan_context_block(node, outline, parent_plans)
    )
}

/// The node/tree/parent-plans context shared by the first-attempt and retry prompts.
fn plan_context_block(node: &Node, outline: &str, parent_plans: &str) -> String {
    format!(
        "Current node:\n{}\n\nWorkflow tree:\n{outline}\n\nParent plans:\n{parent_plans}",
        node_plan_summary(node)
    )
}

fn node_plan_summary(node: &Node) -> String {
    format!(
        "id: {}\ntype: {}\ntitle: {}\nprompt:\n{}",
        node.id,
        node.block_type.label(),
        node.title.as_deref().unwrap_or(""),
        node.prompt.trim_end()
    )
}

fn render_parent_plans(tree: &Tree, node: &Node, plans: &HashMap<NodeId, NodePlan>) -> String {
    let blockers = tree.effective_blockers(node);
    if blockers.is_empty() {
        return "none".to_string();
    }

    let mut rendered = Vec::new();
    for blocker in blockers {
        let Some(plan) = plans.get(&blocker) else {
            rendered.push(format!(
                "<parent_plan node=\"{blocker}\">\nmissing: parent plan has not been written yet\n</parent_plan>"
            ));
            continue;
        };
        rendered.push(format!(
            "<parent_plan node=\"{blocker}\" path=\"{}\">\n{}\n</parent_plan>",
            plan.relative_path,
            plan.text.trim_end()
        ));
    }
    rendered.join("\n\n")
}

async fn read_written_plan(path: &Path) -> Result<Option<String>> {
    match tokio::fs::read_to_string(path).await {
        Ok(text) if !text.trim().is_empty() => Ok(Some(text)),
        Ok(_) => Ok(None),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error).with_context(|| format!("failed to read {}", path.display())),
    }
}

/// The per-run directory under `.looper`. Planned runs store compatibility
/// plans here; plain runs still claim a directory so local run ids stay
/// incremental across process restarts.
struct RunDirectory {
    id: RunId,
    path: PathBuf,
    relative: String,
}

impl RunDirectory {
    async fn create(cwd: &Path) -> Result<RunDirectory> {
        let root = cwd.join(".looper");
        tokio::fs::create_dir_all(&root).await.with_context(|| {
            format!("failed to create looper state directory {}", root.display())
        })?;

        let mut number = next_run_number(&root).await?;
        loop {
            let id = RunId::from_number(number);
            let relative = format!(".looper/{id}");
            let path = root.join(id.as_str());
            match tokio::fs::create_dir(&path).await {
                Ok(()) => return Ok(RunDirectory { id, path, relative }),
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                    number += 1;
                }
                Err(error) => {
                    return Err(error).with_context(|| {
                        format!("failed to create run directory {}", path.display())
                    });
                }
            }
        }
    }

    fn id(&self) -> &RunId {
        &self.id
    }

    fn plan_file(&self, id: &NodeId) -> Result<PlanFile> {
        let filename = plan_filename(id)?;
        Ok(PlanFile {
            path: self.path.join(&filename),
            relative: format!("{}/{}", self.relative, filename),
        })
    }
}

async fn next_run_number(root: &Path) -> Result<u64> {
    let mut entries = tokio::fs::read_dir(root)
        .await
        .with_context(|| format!("failed to read looper state directory {}", root.display()))?;
    let mut max_seen = 0;

    while let Some(entry) = entries.next_entry().await? {
        if !entry.file_type().await?.is_dir() {
            continue;
        }
        let name = entry.file_name();
        let Some(name) = name.to_str() else {
            continue;
        };
        let Some(number) = name.strip_prefix("run-") else {
            continue;
        };
        if let Ok(number) = number.parse::<u64>() {
            max_seen = max_seen.max(number);
        }
    }

    Ok(max_seen + 1)
}

/// Where a node's compatibility plan lives: the absolute path it is saved to and
/// the `.looper/<run_id>/<id>_plan.md` form shown to the agent in prompts.
struct PlanFile {
    path: PathBuf,
    relative: String,
}

fn plan_filename(id: &NodeId) -> Result<String> {
    let raw = id.as_str();
    if raw.trim().is_empty() {
        bail!("node id is empty and cannot be used as a plan filename");
    }
    if raw == "." || raw == ".." || raw.contains('/') || raw.contains('\\') {
        bail!("node id `{raw}` cannot be used as a plan filename");
    }
    Ok(format!("{raw}_plan.md"))
}

fn planning_order(tree: &Tree) -> Result<Vec<NodeId>> {
    let mut completed = HashSet::new();
    let mut order = Vec::with_capacity(tree.nodes.len());

    while order.len() < tree.nodes.len() {
        let mut advanced = false;
        for node in &tree.nodes {
            if completed.contains(&node.id) {
                continue;
            }
            let ready = tree
                .effective_blockers(node)
                .iter()
                .all(|blocker| completed.contains(blocker));
            if ready {
                completed.insert(node.id.clone());
                order.push(node.id.clone());
                advanced = true;
            }
        }

        if !advanced {
            let blocked = tree
                .nodes
                .iter()
                .filter(|node| !completed.contains(&node.id))
                .map(|node| node.id.to_string())
                .collect::<Vec<_>>()
                .join(", ");
            bail!("could not derive a sequential planning order; blocked nodes: {blocked}");
        }
    }

    Ok(order)
}

fn sink_branch_merge_order(
    tree: &Tree,
    branches: &HashMap<NodeId, String>,
) -> Vec<(NodeId, String)> {
    tree.nodes
        .iter()
        .filter(|node| {
            branches.contains_key(&node.id)
                && !tree.nodes.iter().any(|other| {
                    other
                        .blockers
                        .iter()
                        .any(|blocker| blocker.node() == Some(&node.id))
                })
        })
        .map(|node| (node.id.clone(), branches[&node.id].clone()))
        .collect()
}

fn branch_merge_order(tree: &Tree, branches: &HashMap<NodeId, String>) -> Vec<(NodeId, String)> {
    use std::collections::{HashMap, HashSet, VecDeque};

    let ids: HashSet<NodeId> = branches.keys().cloned().collect();
    let mut indegree: HashMap<NodeId, usize> = ids.iter().map(|id| (id.clone(), 0)).collect();
    let mut dependents: HashMap<NodeId, Vec<NodeId>> = HashMap::new();

    for node in &tree.nodes {
        if !ids.contains(&node.id) {
            continue;
        }
        for blocker in tree.effective_blockers(node) {
            if ids.contains(&blocker) {
                *indegree.get_mut(&node.id).unwrap() += 1;
                dependents.entry(blocker).or_default().push(node.id.clone());
            }
        }
    }

    let mut ready: VecDeque<NodeId> = indegree
        .iter()
        .filter(|(_, degree)| **degree == 0)
        .map(|(id, _)| id.clone())
        .collect();
    ready
        .make_contiguous()
        .sort_by(|a, b| node_index(tree, a).cmp(&node_index(tree, b)));

    let mut ordered = Vec::with_capacity(branches.len());
    while let Some(id) = ready.pop_front() {
        if let Some(branch) = branches.get(&id) {
            ordered.push((id.clone(), branch.clone()));
        }
        if let Some(deps) = dependents.get(&id) {
            for dep in deps {
                let degree = indegree.get_mut(dep).expect("dependent node in branch set");
                *degree -= 1;
                if *degree == 0 {
                    ready.push_back(dep.clone());
                }
            }
        }
    }
    ordered
}

fn node_index(tree: &Tree, id: &NodeId) -> usize {
    tree.nodes
        .iter()
        .position(|node| &node.id == id)
        .unwrap_or(usize::MAX)
}

/// Build a worktree manager when the tree opts in and the cwd supports it.
async fn build_manager(
    tree: &Tree,
    run_id: &RunId,
    events: &UnboundedSender<RunEvent>,
) -> Option<Arc<WorktreeManager>> {
    if !tree.worktrees || tree.sandbox == SandboxMode::ReadOnly {
        return None;
    }
    match WorktreeManager::try_new_with_run_id(&tree.cwd, run_id.as_str()).await {
        Ok(WorktreeInit::Ready(manager)) => Some(Arc::new(manager)),
        Ok(WorktreeInit::Unavailable(reason)) => {
            let _ = events.send(RunEvent::Notice(format!("worktrees off: {reason}")));
            None
        }
        Err(error) => {
            let _ = events.send(RunEvent::Notice(format!("worktrees off: {error}")));
            None
        }
    }
}

async fn evaluate_variable(
    agent: &dyn Agent,
    tree: &Tree,
    variable: &Variable,
    inputs: VariableInputs,
) -> VariableEvaluation {
    let VariableInputs {
        prompt,
        fingerprint,
    } = inputs;
    let result = if agent.supports_plan() {
        let req = PlanRequest {
            cwd: tree.cwd.clone(),
            sandbox: SandboxMode::ReadOnly,
            prompt,
            schema: variable_schema(variable.kind),
        };
        agent
            .plan(req)
            .await
            .context("variable planner failed")
            .and_then(extract_variable_value)
    } else {
        let req = ResponseRequest {
            cwd: tree.cwd.clone(),
            prompt,
        };
        agent
            .respond(req)
            .await
            .context("variable response failed")
            .and_then(|text| parse_variable_response(&text))
    };

    match result.and_then(|value| validate_variable_value(variable.kind, value)) {
        Ok(value) => VariableEvaluation::ready(value).with_input_fingerprint(fingerprint),
        Err(error) => {
            VariableEvaluation::failed(error.to_string()).with_input_fingerprint(fingerprint)
        }
    }
}

fn variable_schema(kind: VariableType) -> Value {
    json!({
        "$schema": "https://json-schema.org/draft/2020-12/schema",
        "type": "object",
        "additionalProperties": false,
        "required": ["value"],
        "properties": {
            "value": value_schema(kind)
        }
    })
}

fn value_schema(kind: VariableType) -> Value {
    match kind {
        VariableType::Text => json!({ "type": "string" }),
        VariableType::Integer => json!({ "type": "integer" }),
        VariableType::Number => json!({ "type": "number" }),
        VariableType::Boolean => json!({ "type": "boolean" }),
        VariableType::Json => json!({
            "type": ["object", "array", "string", "number", "integer", "boolean", "null"]
        }),
    }
}

struct VariableInputs {
    prompt: String,
    fingerprint: String,
}

fn variable_inputs(tree: &Tree, state: &RunState, variable: &Variable) -> VariableInputs {
    let prompt = compose_variable_prompt(tree, state, variable);
    let fingerprint = fingerprint_text(&prompt);
    VariableInputs {
        prompt,
        fingerprint,
    }
}

fn compose_variable_prompt(tree: &Tree, state: &RunState, variable: &Variable) -> String {
    let mut sections = vec![
        format!(
            "You are evaluating one derived workflow variable for Looper.\n\nVariable: `%{}`\nType: {}\n\nVariable instructions:\n{}",
            variable.name,
            variable.kind.label(),
            variable.prompt.trim()
        ),
        format!(
            "Recomputation lifecycle:\n\
             - A settled batch of prompt nodes has finished, or this is the initial variable pass before a control node can choose a branch.\n\
             - No prompt node is currently running. The run snapshot below is the source of truth for this pass.\n\
             - Looper asks one agent per variable, then stores your JSON value as `%{}`.\n\
             - After every variable is ready, `if` and `switch` control nodes read these values to choose the next prompt batch.\n\
             - Return the current value for this variable only. Do not edit files, start implementation work, or describe your reasoning.",
            variable.name
        ),
        "Return ONLY a JSON object with exactly one key: \"value\". The value must match the requested type. Do not modify files."
            .to_string(),
    ];

    let outline = tree.prompt_outline();
    if !outline.trim().is_empty() {
        sections.push(format!("Workflow tree:\n{outline}"));
    }

    let outputs = build_variable_context(tree, state);
    if !outputs.trim().is_empty() {
        sections.push(format!("Current run snapshot:\n{outputs}"));
    }

    sections.join("\n\n")
}

fn fingerprint_text(text: &str) -> String {
    const FNV_OFFSET: u64 = 0xcbf29ce484222325;
    const FNV_PRIME: u64 = 0x100000001b3;

    let mut hash = FNV_OFFSET;
    for byte in text.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(FNV_PRIME);
    }
    format!("{hash:016x}")
}

fn build_variable_context(tree: &Tree, state: &RunState) -> String {
    let mut blocks = Vec::new();
    for node in &tree.nodes {
        let status = state.status(&node.id).label();
        let title = node
            .title
            .as_deref()
            .filter(|title| !title.trim().is_empty())
            .map(|title| format!(" title=\"{title}\""))
            .unwrap_or_default();
        let output = state.output.get(&node.id).map(String::as_str).unwrap_or("");
        blocks.push(format!(
            "<node id=\"{}\" status=\"{}\"{}>\n{}\n</node>",
            node.id,
            status,
            title,
            output.trim_end()
        ));
    }
    blocks.join("\n\n")
}

fn extract_variable_value(value: Value) -> Result<Value> {
    value
        .get("value")
        .cloned()
        .context("variable response is missing required `value` field")
}

fn parse_variable_response(text: &str) -> Result<Value> {
    let json =
        extract_json_object(text).context("variable response did not contain a JSON object")?;
    let value: Value = serde_json::from_str(&json).context("invalid variable JSON")?;
    extract_variable_value(value)
}

fn validate_variable_value(kind: VariableType, value: Value) -> Result<Value> {
    if kind.accepts(&value) {
        Ok(value)
    } else {
        bail!(
            "expected {} variable value, got {}",
            kind.label(),
            json_type_name(&value)
        );
    }
}

fn json_type_name(value: &Value) -> &'static str {
    match value {
        Value::Null => "null",
        Value::Bool(_) => "boolean",
        Value::Number(number) if number.is_i64() || number.is_u64() => "integer",
        Value::Number(_) => "number",
        Value::String(_) => "text",
        Value::Array(_) => "array",
        Value::Object(_) => "object",
    }
}

fn compact_json(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        _ => serde_json::to_string(value).unwrap_or_else(|_| value.to_string()),
    }
}

/// Owned per-node inputs handed to the spawned task.
struct TaskInput {
    id: NodeId,
    review: Option<ReviewPolicy>,
    sandbox: SandboxMode,
    fallback_cwd: PathBuf,
    conversation: Conversation,
    /// The composed prompt minus any upstream context.
    head: String,
    /// Raw upstream output to compact and inject (only for fresh conversations).
    inject_blocks: Vec<InjectionBlock>,
    /// Character budget for the injected context before agent compaction.
    inject_budget: usize,
    base_branches: Vec<String>,
}

#[derive(Debug, Clone)]
struct InjectionBlock {
    id: NodeId,
    title: Option<String>,
    output: String,
}

/// What a finished node reports back to the engine.
struct NodeResult {
    outcome: AgentOutcome,
    branch: Option<String>,
}

/// Run one node: prepare a worktree, merge blockers (agent resolves conflicts),
/// engage, review/revise, then commit. Phases stream as events for the TUI.
async fn run_node(
    agent: Arc<dyn Agent>,
    manager: Option<Arc<WorktreeManager>>,
    task: TaskInput,
    mut steer_rx: UnboundedReceiver<String>,
    events: UnboundedSender<RunEvent>,
) -> NodeResult {
    let id = task.id.clone();

    // 1. Prepare the worktree (or fall back to the shared cwd).
    if manager.is_some() {
        let _ = events.send(RunEvent::Phase(id.clone(), NodePhase::Preparing));
    }
    let worktree = prepare_worktree(&manager, &task, &events).await;
    let cwd = worktree
        .as_ref()
        .map(|w| w.path.clone())
        .unwrap_or_else(|| task.fallback_cwd.clone());

    // 2. Merge sibling blocker branches into the worktree (join), resolving conflicts.
    if let (Some(manager), Some(worktree)) = (&manager, &worktree) {
        if task.base_branches.len() > 1 {
            merge_blockers(&agent, manager, worktree, &task, &cwd, &events).await;
        }
    }

    // 3. Compose the prompt (compacting upstream context) and run it.
    let prompt = build_engage_prompt(&agent, &task, &cwd).await;
    let _ = events.send(RunEvent::Phase(id.clone(), NodePhase::Running));
    let req = AgentRequest {
        cwd: cwd.clone(),
        sandbox: task.sandbox,
        conversation: task.conversation.clone(),
        prompt: prompt.clone(),
    };
    let mut outcome = engage(&agent, &id, req, &events).await;

    // 3b. Apply any operator steering queued during the turn as follow-up turns,
    // before review sees the result.
    outcome = apply_steers(&agent, &id, &mut steer_rx, &task, &cwd, outcome, &events).await;

    // 4. Review and revise in a bounded loop.
    if let Some(review) = &task.review {
        let mut attempts = 0;
        while !outcome.failed {
            match review_once(&agent, &task, &cwd, &outcome, &events).await {
                Verdict::Pass => break,
                Verdict::Revise(notes) => {
                    if attempts >= review.max_retries {
                        break;
                    }
                    attempts += 1;
                    let req = revision_request(&agent, &task, &prompt, &cwd, &outcome, &notes);
                    outcome = engage(&agent, &id, req, &events).await;
                }
            }
        }
    }

    // 5. Commit the node's work onto its branch.
    let branch = match (&manager, &worktree) {
        (Some(manager), Some(worktree)) if !outcome.failed => {
            let _ = events.send(RunEvent::Phase(id.clone(), NodePhase::Committing));
            let _ = manager
                .commit_all(worktree, &format!("looper node {id}"))
                .await;
            let _ = manager.remove(worktree).await;
            Some(worktree.branch.clone())
        }
        _ => None,
    };

    NodeResult { outcome, branch }
}

/// Create the node's worktree, surfacing failures as a node error.
async fn prepare_worktree(
    manager: &Option<Arc<WorktreeManager>>,
    task: &TaskInput,
    events: &UnboundedSender<RunEvent>,
) -> Option<Worktree> {
    let manager = manager.as_ref()?;
    match manager.prepare(&task.id, &task.base_branches).await {
        Ok(worktree) => {
            let _ = events.send(RunEvent::Worktree(task.id.clone(), worktree.branch.clone()));
            Some(worktree)
        }
        Err(error) => {
            let _ = events.send(RunEvent::Transcript(
                task.id.clone(),
                AgentEvent::Error(format!("worktree: {error}")),
            ));
            None
        }
    }
}

/// Merge every additional blocker branch into the join's worktree; on conflict,
/// an agent resolves it before continuing.
async fn merge_blockers(
    agent: &Arc<dyn Agent>,
    manager: &Arc<WorktreeManager>,
    worktree: &Worktree,
    task: &TaskInput,
    cwd: &Path,
    events: &UnboundedSender<RunEvent>,
) {
    let _ = events.send(RunEvent::Phase(task.id.clone(), NodePhase::Merging));
    for branch in task.base_branches.iter().skip(1) {
        let report = match manager.merge(worktree, branch).await {
            Ok(report) => report,
            Err(error) => {
                let _ = events.send(RunEvent::Transcript(
                    task.id.clone(),
                    AgentEvent::Error(format!("merge {branch}: {error}")),
                ));
                continue;
            }
        };
        let conflicts = report.conflicts.clone();
        let clean = report.clean;
        let _ = events.send(RunEvent::Merge(task.id.clone(), report));
        if !clean {
            let req = AgentRequest {
                cwd: cwd.to_path_buf(),
                sandbox: task.sandbox,
                conversation: Conversation::New,
                prompt: merge_prompt(&conflicts),
            };
            let _ = engage(agent, &task.id, req, events).await;
            let _ = manager.complete_merge(worktree).await;
        }
    }
}

fn merge_prompt(conflicts: &[String]) -> String {
    let files = if conflicts.is_empty() {
        "the conflicting files".to_string()
    } else {
        conflicts.join(", ")
    };
    format!(
        "You are in a git worktree in the middle of a merge with conflicts in: {files}. \
         Resolve every conflict so the combined result is correct and compiles, integrating both \
         sides rather than discarding either. Then run `git add -A`. Do not run `git commit`."
    )
}

/// One engagement with transcript forwarding. Errors become a failed outcome.
async fn engage(
    agent: &Arc<dyn Agent>,
    id: &NodeId,
    req: AgentRequest,
    events: &UnboundedSender<RunEvent>,
) -> AgentOutcome {
    let (ev_tx, mut ev_rx) = mpsc::unbounded_channel::<AgentEvent>();
    let forward_events = events.clone();
    let forward_id = id.clone();
    let forwarder = tokio::spawn(async move {
        while let Some(event) = ev_rx.recv().await {
            let _ = forward_events.send(RunEvent::Transcript(forward_id.clone(), event));
        }
    });

    let result = agent.engage(req, ev_tx).await;
    let _ = forwarder.await;

    match result {
        Ok(outcome) => outcome,
        Err(error) => {
            let message = error.to_string();
            let _ = events.send(RunEvent::Transcript(
                id.clone(),
                AgentEvent::Error(message.clone()),
            ));
            // Keep the cause on the outcome so downstream messages and the node's
            // recorded output explain the failure instead of being blank.
            AgentOutcome {
                failed: true,
                final_message: message,
                ..Default::default()
            }
        }
    }
}

enum Verdict {
    Pass,
    Revise(String),
}

/// Ask the agent to review its own work and return a structured verdict.
async fn review_once(
    agent: &Arc<dyn Agent>,
    task: &TaskInput,
    cwd: &Path,
    outcome: &AgentOutcome,
    events: &UnboundedSender<RunEvent>,
) -> Verdict {
    let _ = events.send(RunEvent::Transcript(
        task.id.clone(),
        AgentEvent::Activity("Reviewing".to_string()),
    ));

    let instructions = task
        .review
        .as_ref()
        .and_then(|r| r.instructions.clone())
        .unwrap_or_default();
    let mut prompt = String::from(
        "Review the work just completed for correctness and completeness. \
         Respond with ONLY a JSON object: \
         {\"verdict\": \"pass\" or \"revise\", \"notes\": \"...\"}.",
    );
    if !instructions.trim().is_empty() {
        prompt.push_str("\nReview criteria:\n");
        prompt.push_str(&instructions);
    }

    // Prefer continuing the node's own conversation so the reviewer sees the work.
    let conversation = resume_or_new(agent.as_ref(), outcome.session_id.as_ref());
    let prompt = match conversation {
        Conversation::New => format!("{prompt}\n\nWork to review:\n{}", outcome.final_message),
        Conversation::Resume(_) => prompt,
    };

    let req = AgentRequest {
        cwd: cwd.to_path_buf(),
        sandbox: task.sandbox,
        conversation,
        prompt,
    };
    let review_outcome = engage(agent, &task.id, req, events).await;
    parse_verdict(&review_outcome.final_message)
}

fn parse_verdict(text: &str) -> Verdict {
    let Some(json) = extract_json_object(text) else {
        return Verdict::Pass;
    };
    let Ok(value) = serde_json::from_str::<serde_json::Value>(&json) else {
        return Verdict::Pass;
    };
    let verdict = value
        .get("verdict")
        .and_then(|v| v.as_str())
        .unwrap_or("pass");
    if verdict.eq_ignore_ascii_case("revise") {
        let notes = value
            .get("notes")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        Verdict::Revise(notes)
    } else {
        Verdict::Pass
    }
}

fn extract_json_object(text: &str) -> Option<String> {
    let start = text.find('{')?;
    let end = text.rfind('}')?;
    if end > start {
        Some(text[start..=end].to_string())
    } else {
        None
    }
}

/// Drain operator steering queued for this node and apply each message as a
/// follow-up turn (resuming the conversation when possible). Steers that arrive
/// after this returns are handled on the node's next turn or dropped at finish.
async fn apply_steers(
    agent: &Arc<dyn Agent>,
    id: &NodeId,
    steer_rx: &mut UnboundedReceiver<String>,
    task: &TaskInput,
    cwd: &Path,
    mut outcome: AgentOutcome,
    events: &UnboundedSender<RunEvent>,
) -> AgentOutcome {
    while let Ok(message) = steer_rx.try_recv() {
        if outcome.failed {
            break;
        }
        let _ = events.send(RunEvent::Transcript(
            id.clone(),
            AgentEvent::Activity(format!("Steering: {message}")),
        ));
        let conversation = resume_or_new(agent.as_ref(), outcome.session_id.as_ref());
        let prompt = match conversation {
            Conversation::Resume(_) => format!("Steering update from the operator:\n{message}"),
            Conversation::New => format!(
                "{}\n\nSteering update from the operator:\n{message}",
                task.head
            ),
        };
        let req = AgentRequest {
            cwd: cwd.to_path_buf(),
            sandbox: task.sandbox,
            conversation,
            prompt,
        };
        outcome = engage(agent, id, req, events).await;
    }
    outcome
}

/// Resume the agent's prior session when it can resume and one exists, otherwise
/// start fresh. The single home for the resume-vs-new decision.
fn resume_or_new(agent: &dyn Agent, session: Option<&SessionId>) -> Conversation {
    match session {
        Some(session) if agent.supports_resume() => Conversation::Resume(session.clone()),
        _ => Conversation::New,
    }
}

fn revision_request(
    agent: &Arc<dyn Agent>,
    task: &TaskInput,
    base: &str,
    cwd: &Path,
    outcome: &AgentOutcome,
    notes: &str,
) -> AgentRequest {
    let conversation = resume_or_new(agent.as_ref(), outcome.session_id.as_ref());
    let prompt = match conversation {
        Conversation::Resume(_) => format!("Revise your previous work. Reviewer notes:\n{notes}"),
        Conversation::New => format!("{base}\n\nRevise per these reviewer notes:\n{notes}"),
    };
    AgentRequest {
        cwd: cwd.to_path_buf(),
        sandbox: task.sandbox,
        conversation,
        prompt,
    }
}

/// Compose the node's engage prompt, compacting any upstream injection to the
/// configured budget. On a compaction error the raw injection is used.
async fn build_engage_prompt(agent: &Arc<dyn Agent>, task: &TaskInput, cwd: &Path) -> String {
    if task.inject_blocks.is_empty() {
        return task.head.clone();
    }
    let context = prepare_injection(agent.as_ref(), &task.inject_blocks, task.inject_budget, cwd)
        .await
        .unwrap_or_else(|_| render_injection(&task.inject_blocks));
    append_context(&task.head, &context)
}

async fn prepare_injection(
    agent: &dyn Agent,
    blocks: &[InjectionBlock],
    budget: usize,
    cwd: &Path,
) -> Result<String> {
    let full = render_injection(blocks);
    if full.chars().count() <= budget {
        return Ok(full);
    }
    summarize_injection_blocks(agent, blocks, budget, cwd).await
}

async fn summarize_injection_blocks(
    agent: &dyn Agent,
    blocks: &[InjectionBlock],
    budget: usize,
    cwd: &Path,
) -> Result<String> {
    if blocks.is_empty() || budget == 0 {
        return Ok(String::new());
    }

    let block_count = blocks.len();
    let total_overhead: usize = blocks
        .iter()
        .map(|block| render_injection_block(block, "").chars().count())
        .sum::<usize>()
        + "\n\n"
            .chars()
            .count()
            .saturating_mul(block_count.saturating_sub(1));

    if total_overhead >= budget {
        return compact(
            agent,
            CompactRequest {
                cwd: cwd.to_path_buf(),
                text: render_injection(blocks),
                max_chars: budget,
            },
        )
        .await;
    }

    let body_budget = (budget - total_overhead) / block_count;
    let mut summarized = Vec::with_capacity(blocks.len());
    for block in blocks {
        let output = compact(
            agent,
            CompactRequest {
                cwd: cwd.to_path_buf(),
                text: block.output.clone(),
                max_chars: body_budget,
            },
        )
        .await
        .unwrap_or_else(|_| truncate_chars(&block.output, body_budget));
        summarized.push(InjectionBlock {
            id: block.id.clone(),
            title: block.title.clone(),
            output,
        });
    }

    let rendered = render_injection(&summarized);
    if rendered.chars().count() <= budget {
        Ok(rendered)
    } else {
        Ok(truncate_chars(&rendered, budget))
    }
}

/// Build the upstream context for a node from its completed blockers.
fn build_upstream<'a>(
    tree: &Tree,
    state: &'a RunState,
    blockers: &[NodeId],
    window: u32,
) -> Option<Upstream<'a>> {
    let primary = blockers.first()?;
    let blocks = build_injection_blocks(tree, state, blockers);
    let injection = render_injection(&blocks);
    Some(Upstream {
        lineage_session: state.session.get(primary),
        injection,
        blocker_count: blockers.len(),
        context_pct: state.usage.get(primary).and_then(|u| u.context_pct(window)),
    })
}

fn build_injection_blocks(
    tree: &Tree,
    state: &RunState,
    blockers: &[NodeId],
) -> Vec<InjectionBlock> {
    let mut blocks = Vec::new();
    for blocker in blockers {
        let Some(output) = state.output.get(blocker) else {
            continue;
        };
        if output.trim().is_empty() {
            continue;
        }
        let title = tree
            .get(blocker)
            .and_then(|n| n.title.as_deref())
            .map(str::to_string);
        blocks.push(InjectionBlock {
            id: blocker.clone(),
            title,
            output: output.clone(),
        });
    }
    blocks
}

/// Concatenate each blocker's output, labeled by id (and title), for injection.
fn render_injection(blocks: &[InjectionBlock]) -> String {
    blocks
        .iter()
        .map(|block| render_injection_block(block, &block.output))
        .collect::<Vec<_>>()
        .join("\n\n")
}

fn render_injection_block(block: &InjectionBlock, output: &str) -> String {
    let title = block
        .title
        .as_deref()
        .map(|t| format!(" title=\"{t}\""))
        .unwrap_or_default();
    format!("<node id=\"{}\"{}>\n{}\n</node>", block.id, title, output)
}

/// The prompt minus any upstream context: the node's own prompt, its identity,
/// and the workflow outline.
fn compose_head(node: &Node, prompt_outline: &str, plan: Option<&NodePlan>) -> String {
    let mut sections = Vec::new();
    if !node.prompt.trim().is_empty() {
        sections.push(node.prompt.clone());
    }

    if let Some(plan) = plan.filter(|plan| !plan.text.trim().is_empty()) {
        sections.push(format!(
            "Compatibility plan from {}:\n{}",
            plan.relative_path,
            plan.text.trim_end()
        ));
    }

    sections.push(format!(
        "Current node:\nid: {}\ntitle: {}",
        node.id,
        node.title.as_deref().unwrap_or("")
    ));

    if !prompt_outline.trim().is_empty() {
        sections.push(format!("Workflow tree:\n{prompt_outline}"));
    }

    sections.join("\n\n")
}

/// Append an upstream context section to a composed head.
fn append_context(head: &str, context: &str) -> String {
    if context.trim().is_empty() {
        return head.to_string();
    }
    format!("{head}\n\nContext from upstream nodes:\n{context}")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    };
    use std::time::Duration;

    use crate::tree::{BlockType, Blocker, Node, SwitchCase, Variable, VariableType};

    fn node(id: &str, blockers: Vec<Blocker>) -> Node {
        Node {
            prompt: id.to_string(),
            ..Node::new(NodeId::from(id), blockers)
        }
    }

    #[test]
    fn all_blocker_waits_for_non_downstream_nodes_only() {
        let tree = Tree {
            nodes: vec![
                node("1", vec![]),
                node("2", vec![]),
                node("3", vec![Blocker::All]),
                node("4", vec![Blocker::Node(NodeId::from("3"))]),
            ],
            ..Tree::default()
        };
        let mut state = RunState::new(&tree);

        assert_eq!(
            ready(&tree, &state),
            vec![NodeId::from("1"), NodeId::from("2")]
        );

        state
            .status
            .insert(NodeId::from("1"), NodeStatus::Completed);
        assert_eq!(ready(&tree, &state), vec![NodeId::from("2")]);

        state
            .status
            .insert(NodeId::from("2"), NodeStatus::Completed);
        assert_eq!(ready(&tree, &state), vec![NodeId::from("3")]);
    }

    #[test]
    fn compose_head_then_context_includes_node_tree_and_upstream() {
        let mut node = node("2", vec![Blocker::Node(NodeId::from("1"))]);
        node.title = Some("implement".to_string());
        node.prompt = "Do the implementation.".to_string();

        let head = compose_head(&node, "<node id=\"1\">...</node>", None);
        assert_eq!(
            append_context(&head, "<node id=\"1\">done</node>"),
            "Do the implementation.\n\n\
             Current node:\n\
             id: 2\n\
             title: implement\n\n\
             Workflow tree:\n\
             <node id=\"1\">...</node>\n\n\
             Context from upstream nodes:\n\
             <node id=\"1\">done</node>"
        );
    }

    #[test]
    fn compose_head_includes_saved_plan_before_tree_context() {
        let mut node = node("2", vec![]);
        node.prompt = "Implement the worker.".to_string();
        let plan = NodePlan {
            text: "Use the shared scheduler contract.".to_string(),
            relative_path: ".looper/run-test/2_plan.md".to_string(),
        };

        let head = compose_head(&node, "<node id=\"2\">...</node>", Some(&plan));

        assert!(head.contains("Compatibility plan from .looper/run-test/2_plan.md"));
        assert!(head.contains("Use the shared scheduler contract."));
        assert!(
            head.find("Implement the worker.").unwrap() < head.find("Compatibility plan").unwrap()
        );
        assert!(head.find("Compatibility plan").unwrap() < head.find("Current node:").unwrap());
    }

    #[test]
    fn plan_file_paths_live_under_the_run_directory() {
        let dir = RunDirectory {
            id: RunId::from_number(7),
            path: PathBuf::from("/repo/.looper/run-test"),
            relative: ".looper/run-test".to_string(),
        };

        let plan_file = dir.plan_file(&NodeId::from("2")).unwrap();

        assert_eq!(
            plan_file.path,
            PathBuf::from("/repo/.looper/run-test/2_plan.md")
        );
        assert_eq!(plan_file.relative, ".looper/run-test/2_plan.md");
    }

    #[tokio::test]
    async fn run_directories_use_next_incremental_id() {
        let cwd = std::env::temp_dir().join(format!(
            "looper-run-dir-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        tokio::fs::create_dir_all(&cwd).await.unwrap();

        let first = RunDirectory::create(&cwd).await.unwrap();
        let second = RunDirectory::create(&cwd).await.unwrap();

        assert_eq!(first.id().as_str(), "run-1");
        assert_eq!(first.relative, ".looper/run-1");
        assert_eq!(second.id().as_str(), "run-2");
        assert_eq!(second.relative, ".looper/run-2");

        let _ = tokio::fs::remove_dir_all(&cwd).await;
    }

    #[test]
    fn planning_order_follows_static_dependencies_in_tree_order() {
        let tree = Tree {
            nodes: vec![
                node("1", vec![]),
                node("2", vec![Blocker::Node(NodeId::from("1"))]),
                node("3", vec![Blocker::Node(NodeId::from("1"))]),
                node(
                    "4",
                    vec![
                        Blocker::Node(NodeId::from("2")),
                        Blocker::Node(NodeId::from("3")),
                    ],
                ),
            ],
            ..Tree::default()
        };

        assert_eq!(
            planning_order(&tree).unwrap(),
            vec![
                NodeId::from("1"),
                NodeId::from("2"),
                NodeId::from("3"),
                NodeId::from("4"),
            ]
        );
    }

    #[test]
    fn append_context_is_a_noop_when_empty() {
        assert_eq!(append_context("head", "   "), "head");
    }

    struct TimedAgent;

    #[async_trait::async_trait]
    impl Agent for TimedAgent {
        fn name(&self) -> &'static str {
            "timed"
        }

        fn supports_resume(&self) -> bool {
            false
        }

        fn supports_plan(&self) -> bool {
            false
        }

        async fn engage(
            &self,
            req: AgentRequest,
            _sink: crate::agent::EventSink,
        ) -> Result<AgentOutcome> {
            let id = req.prompt.lines().next().unwrap_or("").trim().to_string();
            match id.as_str() {
                "1" => tokio::time::sleep(Duration::from_millis(10)).await,
                "2" => tokio::time::sleep(Duration::from_millis(80)).await,
                _ => {}
            }
            Ok(AgentOutcome {
                final_message: format!("{id} done"),
                ..Default::default()
            })
        }
    }

    #[tokio::test]
    async fn downstream_waits_for_whole_prompt_batch_to_settle() {
        let tree = Tree {
            nodes: vec![
                node("1", vec![]),
                node("2", vec![]),
                node("3", vec![Blocker::Node(NodeId::from("1"))]),
            ],
            ..Tree::default()
        };
        let state = RunState::new(&tree);
        let (events, mut event_rx) = mpsc::unbounded_channel();
        let (_commands, command_rx) = mpsc::unbounded_channel();
        let mut engine = Engine::new(
            Arc::new(tree),
            AgentKind::Codex,
            None,
            Arc::new(HashMap::new()),
            events,
            state,
            None,
        );
        engine.agents.insert(AgentKind::Codex, Arc::new(TimedAgent));
        engine.drive(command_rx, true).await;

        let mut seen = Vec::new();
        while let Ok(event) = event_rx.try_recv() {
            seen.push(event);
        }

        let started_3 = event_position(
            &seen,
            |event| matches!(event, RunEvent::Started(id) if id == &NodeId::from("3")),
        );
        let finished_1 = event_position(
            &seen,
            |event| matches!(event, RunEvent::Finished(id, _) if id == &NodeId::from("1")),
        );
        let finished_2 = event_position(
            &seen,
            |event| matches!(event, RunEvent::Finished(id, _) if id == &NodeId::from("2")),
        );

        assert!(finished_1 < finished_2);
        assert!(finished_2 < started_3);
    }

    struct HoldingAgent {
        release_first: Arc<tokio::sync::Notify>,
    }

    #[async_trait::async_trait]
    impl Agent for HoldingAgent {
        fn name(&self) -> &'static str {
            "holding"
        }

        fn supports_resume(&self) -> bool {
            false
        }

        fn supports_plan(&self) -> bool {
            false
        }

        async fn engage(
            &self,
            req: AgentRequest,
            _sink: crate::agent::EventSink,
        ) -> Result<AgentOutcome> {
            let id = req.prompt.lines().next().unwrap_or("").trim().to_string();
            if id == "1" {
                self.release_first.notified().await;
            }
            Ok(AgentOutcome {
                final_message: format!("{id} done"),
                ..Default::default()
            })
        }
    }

    #[tokio::test]
    async fn update_tree_schedules_nodes_added_during_live_run() {
        let tree = Tree {
            nodes: vec![node("1", vec![])],
            ..Tree::default()
        };
        let state = RunState::new(&tree);
        let (events, mut event_rx) = mpsc::unbounded_channel();
        let (commands, command_rx) = mpsc::unbounded_channel();
        let release_first = Arc::new(tokio::sync::Notify::new());
        let mut engine = Engine::new(
            Arc::new(tree.clone()),
            AgentKind::Codex,
            None,
            Arc::new(HashMap::new()),
            events,
            state,
            None,
        );
        engine.agents.insert(
            AgentKind::Codex,
            Arc::new(HoldingAgent {
                release_first: release_first.clone(),
            }),
        );

        let drive = tokio::spawn(async move {
            engine.drive(command_rx, true).await;
        });

        let mut seen = Vec::new();
        loop {
            let event = tokio::time::timeout(Duration::from_secs(1), event_rx.recv())
                .await
                .expect("timed out waiting for node 1 to start")
                .expect("run event channel closed before node 1 started");
            let started_first = matches!(&event, RunEvent::Started(id) if id == &NodeId::from("1"));
            seen.push(event);
            if started_first {
                break;
            }
        }

        let updated = Tree {
            nodes: vec![
                node("1", vec![]),
                node("2", vec![Blocker::Node(NodeId::from("1"))]),
            ],
            ..tree
        };
        commands
            .send(Command::UpdateTree(updated))
            .expect("live tree update command should send");
        release_first.notify_one();

        tokio::time::timeout(Duration::from_secs(2), drive)
            .await
            .expect("run did not finish after dynamic node update")
            .expect("run task panicked");

        while let Ok(event) = event_rx.try_recv() {
            seen.push(event);
        }

        let updated = event_position(
            &seen,
            |event| matches!(event, RunEvent::Notice(text) if text == "live tree updated"),
        );
        let started_second = event_position(
            &seen,
            |event| matches!(event, RunEvent::Started(id) if id == &NodeId::from("2")),
        );
        let finished_second = event_position(
            &seen,
            |event| matches!(event, RunEvent::Finished(id, NodeStatus::Completed) if id == &NodeId::from("2")),
        );

        assert!(updated < started_second);
        assert!(started_second < finished_second);
    }

    fn event_position(events: &[RunEvent], matches: impl Fn(&RunEvent) -> bool) -> usize {
        events.iter().position(matches).expect("expected run event")
    }

    struct VariableAgent {
        calls: Arc<AtomicUsize>,
        prompts: Arc<Mutex<Vec<String>>>,
    }

    #[async_trait::async_trait]
    impl Agent for VariableAgent {
        fn name(&self) -> &'static str {
            "variable"
        }

        fn supports_resume(&self) -> bool {
            false
        }

        fn supports_plan(&self) -> bool {
            true
        }

        async fn engage(
            &self,
            _req: AgentRequest,
            _sink: crate::agent::EventSink,
        ) -> Result<AgentOutcome> {
            unreachable!("variable test uses structured plan only")
        }

        async fn plan(&self, req: PlanRequest) -> Result<Value> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            self.prompts.lock().unwrap().push(req.prompt);
            Ok(serde_json::json!({ "value": true }))
        }
    }

    #[tokio::test]
    async fn variable_recompute_is_derived_from_the_settled_snapshot() {
        let tree = Tree {
            variables: vec![Variable {
                name: "should_continue".to_string(),
                kind: VariableType::Boolean,
                prompt: "Whether the loop should continue.".to_string(),
            }],
            nodes: vec![node("1", vec![])],
            ..Tree::default()
        };
        let mut state = RunState::new(&tree);
        state
            .status
            .insert(NodeId::from("1"), NodeStatus::Completed);
        state
            .output
            .insert(NodeId::from("1"), "first result".to_string());

        let calls = Arc::new(AtomicUsize::new(0));
        let prompts = Arc::new(Mutex::new(Vec::new()));
        let (events, _event_rx) = mpsc::unbounded_channel();
        let mut engine = Engine::new(
            Arc::new(tree),
            AgentKind::Codex,
            None,
            Arc::new(HashMap::new()),
            events,
            state,
            None,
        );
        engine.agents.insert(
            AgentKind::Codex,
            Arc::new(VariableAgent {
                calls: calls.clone(),
                prompts: prompts.clone(),
            }),
        );

        engine.evaluate_variables().await;
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert_eq!(
            engine.state.variables["should_continue"].status,
            VariableStatus::Ready
        );
        assert!(
            engine.state.variables["should_continue"]
                .input_fingerprint
                .is_some()
        );

        let prompt = prompts.lock().unwrap()[0].clone();
        assert!(prompt.contains("derived workflow variable"));
        assert!(prompt.contains("settled batch of prompt nodes has finished"));
        assert!(prompt.contains("After every variable is ready"));
        assert!(prompt.contains("`if` and `switch` control nodes"));
        assert!(prompt.contains("Current run snapshot"));

        engine.evaluate_variables().await;
        assert_eq!(calls.load(Ordering::SeqCst), 1);

        engine
            .state
            .output
            .insert(NodeId::from("1"), "second result".to_string());
        engine.evaluate_variables().await;
        assert_eq!(calls.load(Ordering::SeqCst), 2);
    }

    struct SummaryAgent;

    #[async_trait::async_trait]
    impl Agent for SummaryAgent {
        fn name(&self) -> &'static str {
            "summary"
        }

        fn supports_resume(&self) -> bool {
            false
        }

        fn supports_plan(&self) -> bool {
            false
        }

        async fn engage(
            &self,
            _req: AgentRequest,
            _sink: crate::agent::EventSink,
        ) -> Result<AgentOutcome> {
            unreachable!("summary test uses respond only")
        }

        async fn respond(&self, req: ResponseRequest) -> Result<String> {
            if req.prompt.contains("left-only") && !req.prompt.contains("right-only") {
                Ok("left-summary".to_string())
            } else if req.prompt.contains("right-only") && !req.prompt.contains("left-only") {
                Ok("right-summary".to_string())
            } else {
                Ok("combined-summary".to_string())
            }
        }
    }

    #[tokio::test]
    async fn oversized_join_context_summarizes_each_parent_separately() {
        let blocks = vec![
            InjectionBlock {
                id: NodeId::from("1"),
                title: Some("left".to_string()),
                output: "left-only ".repeat(40),
            },
            InjectionBlock {
                id: NodeId::from("2"),
                title: Some("right".to_string()),
                output: "right-only ".repeat(40),
            },
        ];

        let context = prepare_injection(&SummaryAgent, &blocks, 120, Path::new("."))
            .await
            .unwrap();

        assert!(context.contains("left-summary"));
        assert!(context.contains("right-summary"));
        assert!(!context.contains("combined-summary"));
        assert!(context.chars().count() <= 120);
    }

    /// Records every prompt it is engaged with and resumes the same session.
    struct SteerAgent {
        prompts: Arc<Mutex<Vec<String>>>,
    }

    #[async_trait::async_trait]
    impl Agent for SteerAgent {
        fn name(&self) -> &'static str {
            "steer"
        }
        fn supports_resume(&self) -> bool {
            true
        }
        fn supports_plan(&self) -> bool {
            false
        }
        async fn engage(
            &self,
            req: AgentRequest,
            _sink: crate::agent::EventSink,
        ) -> Result<AgentOutcome> {
            self.prompts.lock().unwrap().push(req.prompt);
            Ok(AgentOutcome {
                session_id: Some(SessionId("s".into())),
                final_message: "ok".to_string(),
                ..Default::default()
            })
        }
    }

    #[tokio::test]
    async fn apply_steers_applies_each_queued_message_as_a_followup_turn() {
        let task = TaskInput {
            id: NodeId::from("1"),
            review: None,
            sandbox: SandboxMode::WorkspaceWrite,
            fallback_cwd: PathBuf::from("."),
            conversation: Conversation::New,
            head: "do the work".to_string(),
            inject_blocks: Vec::new(),
            inject_budget: 8000,
            base_branches: Vec::new(),
        };
        let prompts = Arc::new(Mutex::new(Vec::new()));
        let agent: Arc<dyn Agent> = Arc::new(SteerAgent {
            prompts: prompts.clone(),
        });
        let (events, _events_rx) = mpsc::unbounded_channel();
        let (steer_tx, mut steer_rx) = mpsc::unbounded_channel::<String>();
        steer_tx.send("focus on tests".to_string()).unwrap();
        steer_tx.send("then update docs".to_string()).unwrap();

        let initial = AgentOutcome {
            session_id: Some(SessionId("s".into())),
            final_message: "initial".to_string(),
            ..Default::default()
        };
        let outcome = apply_steers(
            &agent,
            &NodeId::from("1"),
            &mut steer_rx,
            &task,
            Path::new("."),
            initial,
            &events,
        )
        .await;

        let prompts = prompts.lock().unwrap();
        assert_eq!(prompts.len(), 2, "one engage per queued steer");
        assert!(prompts[0].contains("focus on tests"));
        assert!(prompts[1].contains("then update docs"));
        // Resuming the session means the head prompt is not repeated.
        assert!(!prompts[0].contains("do the work"));
        assert_eq!(outcome.final_message, "ok");
    }

    #[test]
    fn variable_response_requires_value_key() {
        let parsed = parse_variable_response(r#"{"value": 12}"#).unwrap();
        assert_eq!(parsed, serde_json::json!(12));

        let error = parse_variable_response(r#"{"result": 12}"#)
            .unwrap_err()
            .to_string();
        assert!(error.contains("missing required `value`"));
    }

    #[test]
    fn variable_values_must_match_declared_type() {
        assert!(validate_variable_value(VariableType::Integer, serde_json::json!(12)).is_ok());
        assert!(validate_variable_value(VariableType::Number, serde_json::json!(12.5)).is_ok());
        assert!(validate_variable_value(VariableType::Boolean, serde_json::json!(true)).is_ok());
        assert!(validate_variable_value(VariableType::Text, serde_json::json!("done")).is_ok());
        assert!(validate_variable_value(VariableType::Json, serde_json::json!({"a": 1})).is_ok());

        let error = validate_variable_value(VariableType::Integer, serde_json::json!("12"))
            .unwrap_err()
            .to_string();
        assert!(error.contains("expected integer variable value"));
    }

    #[test]
    fn branch_merge_order_respects_blocker_dependencies() {
        let tree = Tree {
            nodes: vec![
                node("1", vec![]),
                node("2", vec![Blocker::Node(NodeId::from("1"))]),
                node("3", vec![Blocker::Node(NodeId::from("2"))]),
            ],
            ..Tree::default()
        };
        let branches = HashMap::from([
            (NodeId::from("1"), "looper/run/1".to_string()),
            (NodeId::from("2"), "looper/run/2".to_string()),
        ]);
        let ordered = branch_merge_order(&tree, &branches)
            .into_iter()
            .map(|(id, _)| id)
            .collect::<Vec<_>>();
        assert_eq!(ordered, vec![NodeId::from("1"), NodeId::from("2")]);
    }

    #[test]
    fn goto_resets_target_descendants_and_fails_at_limit() {
        let mut goto = node("3", vec![Blocker::Node(NodeId::from("2"))]);
        goto.block_type = BlockType::Goto;
        goto.goto_target = Some(NodeId::from("1"));
        let tree = Tree {
            max_goto_iterations: 2,
            nodes: vec![
                node("1", vec![]),
                node("2", vec![Blocker::Node(NodeId::from("1"))]),
                goto,
            ],
            ..Tree::default()
        };
        tree.validate().unwrap();

        let mut state = RunState::new(&tree);
        let (events, _rx) = mpsc::unbounded_channel();
        let mut handles = HashMap::new();
        for id in ["1", "2"] {
            let id = NodeId::from(id);
            state.status.insert(id.clone(), NodeStatus::Completed);
            state.output.insert(id.clone(), "done".to_string());
            state.branch.insert(id, "branch".to_string());
        }

        run_goto(&tree, &mut state, &NodeId::from("3"), &events, &mut handles);
        assert_eq!(state.goto_visits[&NodeId::from("3")], 1);
        for id in ["1", "2", "3"] {
            let id = NodeId::from(id);
            assert_eq!(state.status(&id), NodeStatus::Pending);
            assert!(!state.output.contains_key(&id));
            assert!(!state.branch.contains_key(&id));
        }

        for id in ["1", "2"] {
            state.status.insert(NodeId::from(id), NodeStatus::Completed);
        }
        run_goto(&tree, &mut state, &NodeId::from("3"), &events, &mut handles);
        assert_eq!(state.goto_visits[&NodeId::from("3")], 2);

        for id in ["1", "2"] {
            state.status.insert(NodeId::from(id), NodeStatus::Completed);
        }
        run_goto(&tree, &mut state, &NodeId::from("3"), &events, &mut handles);
        assert_eq!(state.status(&NodeId::from("3")), NodeStatus::Failed);
        assert_eq!(state.goto_visits[&NodeId::from("3")], 2);
    }

    #[test]
    fn if_waits_for_variable_then_continues_when_false() {
        let mut if_node = node("3", vec![Blocker::Node(NodeId::from("2"))]);
        if_node.block_type = BlockType::If;
        if_node.condition = Some("%should_loop".to_string());
        if_node.then_target = Some(NodeId::from("1"));
        let tree = Tree {
            variables: vec![Variable {
                name: "should_loop".to_string(),
                kind: VariableType::Boolean,
                prompt: "Whether to loop.".to_string(),
            }],
            nodes: vec![
                node("1", vec![]),
                node("2", vec![Blocker::Node(NodeId::from("1"))]),
                if_node,
            ],
            ..Tree::default()
        };
        tree.validate().unwrap();

        let mut state = RunState::new(&tree);
        let (events, _rx) = mpsc::unbounded_channel();
        let mut handles = HashMap::new();
        for id in ["1", "2"] {
            state.status.insert(NodeId::from(id), NodeStatus::Completed);
        }

        assert_eq!(
            run_if(&tree, &mut state, &NodeId::from("3"), &events, &mut handles),
            ControlStep::Waiting
        );
        assert_eq!(state.status(&NodeId::from("3")), NodeStatus::Pending);

        state.variables.insert(
            "should_loop".to_string(),
            VariableEvaluation::ready(serde_json::json!(false)),
        );
        assert_eq!(
            run_if(&tree, &mut state, &NodeId::from("3"), &events, &mut handles),
            ControlStep::Advanced
        );
        assert_eq!(state.status(&NodeId::from("3")), NodeStatus::Completed);
        assert!(state.output[&NodeId::from("3")].contains("if 3 %should_loop = false; continuing"));
    }

    #[test]
    fn switch_matching_case_jumps_to_target() {
        let mut switch = node("3", vec![Blocker::Node(NodeId::from("2"))]);
        switch.block_type = BlockType::Switch;
        switch.switch_ref = Some("%decision".to_string());
        switch.switch_cases = vec![SwitchCase {
            value: serde_json::json!("retry"),
            target: NodeId::from("1"),
        }];
        let tree = Tree {
            variables: vec![Variable {
                name: "decision".to_string(),
                kind: VariableType::Text,
                prompt: "Whether to retry.".to_string(),
            }],
            nodes: vec![
                node("1", vec![]),
                node("2", vec![Blocker::Node(NodeId::from("1"))]),
                switch,
            ],
            ..Tree::default()
        };
        tree.validate().unwrap();

        let mut state = RunState::new(&tree);
        let (events, _rx) = mpsc::unbounded_channel();
        let mut handles = HashMap::new();
        for id in ["1", "2"] {
            let id = NodeId::from(id);
            state.status.insert(id.clone(), NodeStatus::Completed);
            state.output.insert(id, "done".to_string());
        }
        state.variables.insert(
            "decision".to_string(),
            VariableEvaluation::ready(serde_json::json!("retry")),
        );

        assert_eq!(
            run_switch(&tree, &mut state, &NodeId::from("3"), &events, &mut handles),
            ControlStep::Advanced
        );
        assert_eq!(state.goto_visits[&NodeId::from("3")], 1);
        for id in ["1", "2", "3"] {
            assert_eq!(state.status(&NodeId::from(id)), NodeStatus::Pending);
        }
    }
}
