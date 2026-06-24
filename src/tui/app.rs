//! TUI application state and update logic. The view never contains business logic:
//! it mutates the `Tree` only through `tree.rs` edit ops and drives runs through
//! the `run.rs` command channel.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

use ratatui::crossterm::event::{
    KeyCode, KeyEvent, KeyEventKind, KeyModifiers, MouseButton, MouseEvent, MouseEventKind,
};
use ratatui::layout::Rect;
use tokio::sync::mpsc::{self, UnboundedSender};
use tokio::task::JoinHandle;

use crate::checkpoint::{self, Checkpoint};
use crate::run::{
    self, Command, NodePhase, NodeStatus, RunEvent, RunState, VariableEvaluation, VariableStatus,
    state_path_for,
};
use crate::tree::{AgentKind, BlockType, Blocker, Node, NodeId, Tree};

use super::{editor, graph, review};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Mode {
    Editor,
    Runner,
    Review,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum EditMode {
    Normal,
    Insert,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Field {
    Prompt,
    Title,
    VariableName,
    VariablePrompt,
}

impl Field {
    pub fn is_variable(self) -> bool {
        matches!(self, Field::VariableName | Field::VariablePrompt)
    }

    /// Switch to the sibling field in the same group: node prompt <-> title, or
    /// variable name <-> prompt.
    pub fn toggle(self) -> Field {
        match self {
            Field::Prompt => Field::Title,
            Field::Title => Field::Prompt,
            Field::VariableName => Field::VariablePrompt,
            Field::VariablePrompt => Field::VariableName,
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum PendingCommand {
    Add,
    Delete,
    Run,
    Variable,
}

#[derive(Clone, Copy)]
pub enum Dir {
    Up,
    Down,
    Left,
    Right,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum LineKind {
    Assistant,
    Activity,
    Error,
    System,
    Info,
}

pub struct Transcript {
    pub node: NodeId,
    pub text: String,
    pub kind: LineKind,
}

/// Inline autocomplete state.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum PickerKind {
    Blocker,
    Variable { start: usize },
}

#[derive(Clone, PartialEq, Eq)]
pub enum PickerItem {
    Blocker(Blocker),
    Variable(String),
}

pub struct Picker {
    pub kind: PickerKind,
    pub query: String,
    pub matches: Vec<PickerItem>,
    pub index: usize,
}

pub struct EditorState {
    pub mode: EditMode,
    pub field: Field,
    pub buffer: String,
    pub cursor: usize,
    pub preferred_column: Option<usize>,
    pub pending: Option<PendingCommand>,
    pub picker: Option<Picker>,
    pub grabbed: Option<NodeId>,
}

impl Default for EditorState {
    fn default() -> Self {
        EditorState {
            mode: EditMode::Normal,
            field: Field::Prompt,
            buffer: String::new(),
            cursor: 0,
            preferred_column: None,
            pending: None,
            picker: None,
            grabbed: None,
        }
    }
}

struct RunHandle {
    commands: UnboundedSender<Command>,
    _task: JoinHandle<()>,
}

/// A point-in-time editor snapshot for undo.
struct EditorSnapshot {
    tree: Tree,
    selected: Option<NodeId>,
    selected_variable: Option<usize>,
}

/// The TUI's projection of a run. The run task owns the authoritative `RunState`
/// in its own task and only emits `RunEvent`s, so these four maps are a mirror —
/// grouped here so their reset/retain invariants live in one place rather than
/// being re-derived at each call site.
pub struct RunView {
    pub statuses: HashMap<NodeId, NodeStatus>,
    pub phases: HashMap<NodeId, NodePhase>,
    pub branches: HashMap<NodeId, String>,
    pub variables: HashMap<String, VariableEvaluation>,
}

impl RunView {
    /// A fresh view for `tree`: every node pending, no phases/branches yet, every
    /// declared variable seeded pending.
    fn new(tree: &Tree) -> RunView {
        RunView {
            statuses: tree
                .nodes
                .iter()
                .map(|n| (n.id.clone(), NodeStatus::Pending))
                .collect(),
            phases: HashMap::new(),
            branches: HashMap::new(),
            variables: VariableEvaluation::pending_map(tree),
        }
    }

    fn status_of(&self, id: &NodeId) -> NodeStatus {
        self.statuses
            .get(id)
            .copied()
            .unwrap_or(NodeStatus::Pending)
    }

    /// Sync per-node state after a structural edit: surviving nodes keep their
    /// status/phase/branch, removed nodes are dropped, and new nodes start
    /// pending. Variables are re-seeded for the edited tree.
    pub(super) fn retain_existing(&mut self, tree: &Tree) {
        self.statuses.retain(|id, _| tree.get(id).is_some());
        self.phases.retain(|id, _| tree.get(id).is_some());
        self.branches.retain(|id, _| tree.get(id).is_some());
        for node in &tree.nodes {
            self.statuses
                .entry(node.id.clone())
                .or_insert(NodeStatus::Pending);
        }
        self.variables = VariableEvaluation::pending_map(tree);
    }

    /// Re-seed variable evaluations to pending (after a retry or a variable edit).
    fn reset_variables(&mut self, tree: &Tree) {
        self.variables = VariableEvaluation::pending_map(tree);
    }

    /// On interrupt: anything still running falls back to pending and phases clear.
    fn clear_running(&mut self) {
        for status in self.statuses.values_mut() {
            if *status == NodeStatus::Running {
                *status = NodeStatus::Pending;
            }
        }
        self.phases.clear();
    }
}

pub struct App {
    pub tree: Tree,
    pub path: Option<PathBuf>,
    pub default_agent: AgentKind,
    pub mode: Mode,
    pub selected: Option<NodeId>,
    pub selected_variable: Option<usize>,
    pub show_titles: bool,
    /// When set, the mouse is released to the terminal and the focused content is
    /// rendered borderless and full-width so native selection/copy stays clean.
    pub select_mode: bool,
    pub select_scroll: u16,
    pub status: String,
    pub editor: EditorState,
    undo_stack: Vec<EditorSnapshot>,
    pub run_view: RunView,
    pub transcript: Vec<Transcript>,
    pub transcript_scroll: usize,
    pub run_tx: UnboundedSender<RunEvent>,
    pub review: review::ReviewState,
    pub review_tx: review::ReviewEventSink,
    pub checkpoint: Option<Checkpoint>,
    pub restore_modal: bool,
    pub quit_confirm_modal: bool,
    /// When set, the runner is capturing a steering message for `selected`.
    pub steer: Option<String>,
    /// While true, selection follows whichever node most recently started; any
    /// manual navigation turns it off so the user can pin a node.
    pub follow: bool,
    run: Option<RunHandle>,
    /// Scroll offset (x, y) into the virtual graph canvas.
    pub graph_scroll: (u16, u16),
    /// Last known full screen area, kept so scroll math can run outside `draw`.
    viewport: Rect,
    /// Redraw counter, advanced each tick; drives spinner animation.
    pub frame: u64,
    /// When each in-flight node started, for the live elapsed timer.
    started_at: HashMap<NodeId, Instant>,
    /// When the current run started, for the total elapsed timer.
    run_started: Option<Instant>,
    pub quit: bool,
}

impl App {
    pub fn new(
        tree: Tree,
        path: Option<PathBuf>,
        default_agent: AgentKind,
        run_tx: UnboundedSender<RunEvent>,
        review_tx: review::ReviewEventSink,
        start_in_runner: bool,
    ) -> App {
        let selected = tree.nodes.first().map(|n| n.id.clone());
        let selected_variable = (!tree.variables.is_empty()).then_some(0);
        let run_view = RunView::new(&tree);
        let mut app = App {
            tree,
            path,
            default_agent,
            mode: Mode::Editor,
            selected,
            selected_variable,
            show_titles: false,
            select_mode: false,
            select_scroll: 0,
            status: "ready".to_string(),
            editor: EditorState::default(),
            undo_stack: Vec::new(),
            run_view,
            transcript: Vec::new(),
            transcript_scroll: 0,
            run_tx,
            review: review::ReviewState::new(default_agent),
            review_tx,
            checkpoint: None,
            restore_modal: false,
            quit_confirm_modal: false,
            steer: None,
            follow: true,
            run: None,
            graph_scroll: (0, 0),
            viewport: Rect::default(),
            frame: 0,
            started_at: HashMap::new(),
            run_started: None,
            quit: false,
        };
        if start_in_runner {
            app.start_run();
        }
        app
    }

    /// Advance the animation frame; called once per redraw tick.
    pub fn tick(&mut self) {
        self.frame = self.frame.wrapping_add(1);
    }

    /// Record the current screen area so graph scroll math can run from input
    /// handlers (which do not otherwise know the terminal size).
    pub fn set_viewport(&mut self, area: Rect) {
        self.viewport = area;
    }

    pub fn viewport(&self) -> Rect {
        self.viewport
    }

    /// The graph pane's inner rect and the laid-out card positions, given the last
    /// known viewport. Shared by scrolling and hit-testing.
    fn graph_geometry(&self) -> Option<(Rect, HashMap<NodeId, Rect>)> {
        let layout = self.tree.layout();
        if layout.cols == 0 {
            return None;
        }
        let inner = graph::screen_layout(self.viewport, self.tree.variables.len()).graph_inner;
        if inner.width == 0 || inner.height == 0 {
            return None;
        }
        let areas = graph::node_areas(inner, &layout, &self.tree.nodes, self.show_titles);
        Some((inner, areas))
    }

    /// Scroll the graph by a signed cell delta, clamped to the content bounds.
    pub fn scroll_graph(&mut self, dx: i32, dy: i32) {
        let Some((inner, areas)) = self.graph_geometry() else {
            return;
        };
        let content = graph::content_size(&areas);
        let nudge = |value: u16, delta: i32| (value as i32 + delta).max(0) as u16;
        let desired = (
            nudge(self.graph_scroll.0, dx),
            nudge(self.graph_scroll.1, dy),
        );
        self.graph_scroll = graph::clamp_scroll(desired, content, inner);
    }

    /// When following, move the selection to the node that just started.
    fn follow_to(&mut self, id: &NodeId) {
        if self.follow {
            self.selected = Some(id.clone());
            self.transcript_scroll = 0;
            self.scroll_to_selected();
        }
    }

    /// Pan the graph so the selected node is fully visible (called after navigation).
    pub fn scroll_to_selected(&mut self) {
        let Some(selected) = self.selected.clone() else {
            return;
        };
        let Some((inner, areas)) = self.graph_geometry() else {
            return;
        };
        let content = graph::content_size(&areas);
        if let Some(target) = areas.get(&selected) {
            self.graph_scroll = graph::scroll_into_view(self.graph_scroll, *target, inner);
        }
        self.graph_scroll = graph::clamp_scroll(self.graph_scroll, content, inner);
    }

    /// How long node `id` has been in flight, if it is currently running/planning.
    pub fn node_elapsed(&self, id: &NodeId) -> Option<Duration> {
        self.started_at.get(id).map(|start| start.elapsed())
    }

    /// How long the current run has been going, if one is active.
    pub fn run_elapsed(&self) -> Option<Duration> {
        self.run_started.map(|start| start.elapsed())
    }

    pub fn selected_node(&self) -> Option<&Node> {
        self.selected.as_ref().and_then(|id| self.tree.get(id))
    }

    pub fn effective_agent(&self, node: &Node) -> AgentKind {
        node.agent.unwrap_or(self.default_agent)
    }

    pub fn status_of(&self, id: &NodeId) -> NodeStatus {
        self.run_view.status_of(id)
    }

    // --- input -------------------------------------------------------------

    pub fn on_key(&mut self, key: KeyEvent) {
        if self.mode != Mode::Review && key.kind != KeyEventKind::Press {
            return;
        }
        if self.quit_confirm_modal {
            if key.kind != KeyEventKind::Press {
                return;
            }
            self.quit_confirm_key(key);
            return;
        }
        if key.kind == KeyEventKind::Press && is_ctrl_c(key) {
            self.request_quit();
            return;
        }
        if self.restore_modal {
            if key.kind != KeyEventKind::Press {
                return;
            }
            self.restore_key(key);
            return;
        }
        if self.steer.is_some() {
            if key.kind != KeyEventKind::Press {
                return;
            }
            self.steer_key(key);
            return;
        }
        if self.select_mode {
            if key.kind != KeyEventKind::Press {
                return;
            }
            self.select_key(key);
            return;
        }
        match self.mode {
            Mode::Editor => editor::on_key(self, key),
            Mode::Runner => self.runner_key(key),
            Mode::Review => review::on_key(self, key),
        }
    }

    /// Paste lands in the active text field; ignored outside insert/steer input.
    pub fn on_paste(&mut self, text: String) {
        if let Some(buffer) = &mut self.steer {
            buffer.push_str(text.trim_end_matches(['\n', '\r']));
        } else if self.mode == Mode::Editor && self.editor.mode == EditMode::Insert {
            editor::paste(self, &text);
        } else if self.mode == Mode::Review {
            review::on_paste(self, text);
        }
    }

    pub fn wants_mouse_capture(&self) -> bool {
        !(self.select_mode
            || self.steer.is_some()
            || (self.mode == Mode::Editor && self.editor.mode == EditMode::Insert))
    }

    pub fn enter_select_mode(&mut self) {
        if self.selected.is_none() {
            self.set_status("nothing to select");
            return;
        }
        self.select_mode = true;
        self.select_scroll = 0;
        self.set_status("select: drag to copy · ↑/↓ scroll · Esc exit");
    }

    fn select_key(&mut self, key: KeyEvent) {
        use ratatui::crossterm::event::KeyCode;
        match key.code {
            KeyCode::Esc | KeyCode::Char('c') | KeyCode::Char('q') => {
                self.select_mode = false;
                self.set_status("ready");
            }
            KeyCode::Up | KeyCode::Char('k') => {
                self.select_scroll = self.select_scroll.saturating_sub(1);
            }
            KeyCode::Down | KeyCode::Char('j') => {
                self.select_scroll = self.select_scroll.saturating_add(1);
            }
            KeyCode::PageUp => self.select_scroll = self.select_scroll.saturating_sub(10),
            KeyCode::PageDown => self.select_scroll = self.select_scroll.saturating_add(10),
            KeyCode::Home => self.select_scroll = 0,
            _ => {}
        }
    }

    /// The focused node's content as plain text, for the borderless select view.
    pub fn select_text(&self) -> String {
        let Some(node) = self.selected_node() else {
            return String::new();
        };
        let mut out = format!("id: {}\n", node.id);
        if let Some(title) = &node.title {
            out.push_str(&format!("title: {title}\n"));
        }
        out.push_str(&format!("agent: {}\n", self.effective_agent(node).label()));
        out.push_str(&format!("engagement: {}\n", node.engagement.label()));
        let blockers = if node.blockers.is_empty() {
            "none".to_string()
        } else {
            node.blockers
                .iter()
                .map(|b| b.to_string())
                .collect::<Vec<_>>()
                .join(", ")
        };
        out.push_str(&format!("blockers: {blockers}\n\nprompt:\n"));
        match node.block_type {
            BlockType::Prompt | BlockType::Goto => out.push_str(node.prompt.trim_end()),
            BlockType::If => {
                out.push_str(&format!(
                    "condition: {}\nthen_target: {}\nelse_target: {}",
                    node.condition.as_deref().unwrap_or(""),
                    node.then_target
                        .as_ref()
                        .map(ToString::to_string)
                        .unwrap_or_else(|| "continue".to_string()),
                    node.else_target
                        .as_ref()
                        .map(ToString::to_string)
                        .unwrap_or_else(|| "continue".to_string())
                ));
            }
            BlockType::Switch => {
                out.push_str(&format!(
                    "switch: {}\ndefault_target: {}",
                    node.switch_ref.as_deref().unwrap_or(""),
                    node.default_target
                        .as_ref()
                        .map(ToString::to_string)
                        .unwrap_or_else(|| "continue".to_string())
                ));
                for case in &node.switch_cases {
                    let value = serde_json::to_string(&case.value)
                        .unwrap_or_else(|_| case.value.to_string());
                    out.push_str(&format!("\ncase {value} -> {}", case.target));
                }
            }
        }

        let transcript: Vec<&str> = self
            .transcript
            .iter()
            .filter(|t| Some(&t.node) == self.selected.as_ref())
            .map(|t| t.text.as_str())
            .collect();
        if !transcript.is_empty() {
            out.push_str("\n\n--- transcript ---\n");
            out.push_str(&transcript.join("\n"));
        }
        out
    }

    pub fn on_mouse(&mut self, mouse: MouseEvent, area: Rect) {
        if self.select_mode {
            return;
        }
        if self.mode == Mode::Review {
            review::on_mouse(self, mouse, area);
            return;
        }
        let wheel = match mouse.kind {
            MouseEventKind::ScrollUp => Some(-1),
            MouseEventKind::ScrollDown => Some(1),
            MouseEventKind::Down(MouseButton::Left) => None,
            _ => return,
        };
        if let Some(direction) = wheel {
            use ratatui::crossterm::event::KeyModifiers;
            let graph = graph::screen_layout(area, self.tree.variables.len()).graph_inner;
            if contains(graph, mouse.column, mouse.row) {
                // Shift turns the wheel into horizontal panning.
                if mouse.modifiers.contains(KeyModifiers::SHIFT) {
                    self.scroll_graph(direction * 3, 0);
                } else {
                    self.scroll_graph(0, direction * 3);
                }
            } else if self.mode == Mode::Runner
                && contains(transcript_area(self, area), mouse.column, mouse.row)
            {
                self.scroll_transcript((direction * -3) as isize);
            }
            return;
        }
        if self.mode == Mode::Editor && self.editor.mode == EditMode::Insert {
            return;
        }
        if let Some(id) = self.node_at(mouse.column, mouse.row, area) {
            self.selected = Some(id);
            self.transcript_scroll = 0;
            self.follow = false; // clicking a node pins the selection
        }
    }

    fn runner_key(&mut self, key: KeyEvent) {
        match key.code {
            KeyCode::Char('q') => self.request_quit(),
            KeyCode::Char('e') => {
                self.mode = Mode::Editor;
                if self.has_in_flight_work() {
                    self.set_status("live edit: add nodes or edit prompts that have not started");
                } else {
                    self.set_status("editor");
                }
            }
            KeyCode::Char('c') => self.enter_select_mode(),
            KeyCode::Char('x') => self.interrupt_run(),
            KeyCode::Char('R') => {
                if let Some(id) = self.selected.clone() {
                    self.send_command(Command::Retry(id));
                    self.run_view.reset_variables(&self.tree);
                    self.set_status("retrying node");
                }
            }
            KeyCode::Char('s') => self.begin_steer(),
            KeyCode::Char('f') => {
                self.follow = !self.follow;
                if self.follow {
                    // Jump to a running node immediately so following takes effect.
                    if let Some(id) = self
                        .run_view
                        .statuses
                        .iter()
                        .find(|(_, s)| **s == NodeStatus::Running)
                        .map(|(id, _)| id.clone())
                    {
                        self.selected = Some(id);
                        self.scroll_to_selected();
                    }
                    self.set_status("following running node");
                } else {
                    self.set_status("follow off");
                }
            }
            KeyCode::PageUp => self.scroll_transcript(10),
            KeyCode::PageDown => self.scroll_transcript(-10),
            KeyCode::Home => self.scroll_transcript_to_top(),
            KeyCode::End => self.transcript_scroll = 0,
            KeyCode::Char('j') | KeyCode::Down => self.move_selection(Dir::Down),
            KeyCode::Char('k') | KeyCode::Up => self.move_selection(Dir::Up),
            KeyCode::Char('h') | KeyCode::Left => self.move_selection(Dir::Left),
            KeyCode::Char('l') | KeyCode::Right => self.move_selection(Dir::Right),
            _ => {}
        }
    }

    /// Open the steer input for the selected node, if it is currently running.
    fn begin_steer(&mut self) {
        match self.selected.clone() {
            Some(id) if self.status_of(&id) == NodeStatus::Running => {
                self.steer = Some(String::new());
                self.set_status(format!(
                    "steer {id}: type a message · Enter send · Esc cancel"
                ));
            }
            Some(_) => self.set_status("can only steer a running node"),
            None => self.set_status("select a running node to steer"),
        }
    }

    fn steer_key(&mut self, key: KeyEvent) {
        use ratatui::crossterm::event::KeyCode;
        match key.code {
            KeyCode::Esc => {
                self.steer = None;
                self.set_status("steer cancelled");
            }
            KeyCode::Enter => self.submit_steer(),
            KeyCode::Backspace => {
                if let Some(buffer) = &mut self.steer {
                    buffer.pop();
                }
            }
            KeyCode::Char(c) => {
                if let Some(buffer) = &mut self.steer {
                    buffer.push(c);
                }
            }
            _ => {}
        }
    }

    fn submit_steer(&mut self) {
        let Some(message) = self.steer.take() else {
            return;
        };
        let message = message.trim().to_string();
        let Some(id) = self.selected.clone() else {
            self.set_status("no node selected to steer");
            return;
        };
        if message.is_empty() {
            self.set_status("steer cancelled (empty)");
            return;
        }
        self.send_command(Command::Steer(id.clone(), message));
        self.set_status(format!("steered {id}"));
    }

    fn restore_key(&mut self, key: KeyEvent) {
        match key.code {
            KeyCode::Char('r') | KeyCode::Char('y') | KeyCode::Enter => self.restore_checkpoint(),
            KeyCode::Char('n') | KeyCode::Esc => self.keep_changes(),
            _ => {}
        }
    }

    pub fn request_quit(&mut self) {
        if self.has_in_flight_work() {
            self.quit_confirm_modal = true;
            self.set_status("run in progress; confirm quit?");
            return;
        }
        self.confirm_quit();
    }

    fn confirm_quit(&mut self) {
        self.quit_confirm_modal = false;
        self.stop_run();
        self.quit = true;
    }

    fn cancel_quit(&mut self) {
        self.quit_confirm_modal = false;
        self.set_status("quit canceled");
    }

    fn quit_confirm_key(&mut self, key: KeyEvent) {
        match key.code {
            KeyCode::Char('q') | KeyCode::Char('y') | KeyCode::Enter => self.confirm_quit(),
            KeyCode::Char('n') | KeyCode::Esc => self.cancel_quit(),
            _ if is_ctrl_c(key) => self.confirm_quit(),
            _ => {}
        }
    }

    fn has_in_flight_work(&self) -> bool {
        self.run_view
            .statuses
            .values()
            .any(|status| *status == NodeStatus::Running)
            || self
                .run_view
                .variables
                .values()
                .any(|result| result.status == VariableStatus::Evaluating)
    }

    pub fn live_editing(&self) -> bool {
        self.mode == Mode::Editor && self.run.is_some() && self.has_in_flight_work()
    }

    pub fn node_started(&self, id: &NodeId) -> bool {
        self.status_of(id) != NodeStatus::Pending
            || self.run_view.phases.contains_key(id)
            || self.run_view.branches.contains_key(id)
    }

    pub fn selected_node_live_editable(&self) -> bool {
        let Some(id) = self.selected.as_ref() else {
            return false;
        };
        !self.live_editing() || !self.node_started(id)
    }

    fn keep_changes(&mut self) {
        self.restore_modal = false;
        self.checkpoint = None;
        if self.run.is_some() {
            self.send_command(Command::Integrate);
            self.set_status("keeping changes; integrating branches");
        } else {
            self.set_status("interrupted; checkpoint kept");
        }
    }

    fn offer_restore_modal(&mut self, reason: &str) {
        if self.checkpoint.is_some() {
            self.restore_modal = true;
            self.set_status(format!("{reason}; restore checkpoint?"));
        } else {
            self.set_status(format!("{reason}; no git checkpoint"));
        }
    }

    // --- run control -------------------------------------------------------

    pub fn start_run(&mut self) {
        let tree = self.tree.clone();
        let sidecar = self.path.as_deref().map(state_path_for);
        self.start_run_with(tree, sidecar, true, "planning");
    }

    pub fn start_run_now(&mut self) {
        let tree = self.tree.clone();
        let sidecar = self.path.as_deref().map(state_path_for);
        self.start_run_with(tree, sidecar, false, "running now");
    }

    pub fn start_run_here(&mut self) {
        let Some(root) = self.selected.clone() else {
            self.set_status("nothing selected to run from");
            return;
        };
        let Some(tree) = self.tree.rooted_at(&root) else {
            self.set_status(format!("cannot run here: node `{root}` no longer exists"));
            return;
        };
        self.start_run_with(tree, None, false, &format!("running from node {root}"));
    }

    fn start_run_with(
        &mut self,
        tree: Tree,
        sidecar: Option<PathBuf>,
        plan_first: bool,
        status_prefix: &str,
    ) {
        if tree.nodes.is_empty() {
            self.set_status("nothing to run: add a node first");
            return;
        }
        if let Err(error) = tree.validate() {
            self.set_status(format!("invalid graph: {error}"));
            return;
        }
        self.stop_run();

        let checkpoint_message = match checkpoint::create(&tree.cwd) {
            Ok(checkpoint::CheckpointInit::Created(checkpoint)) => {
                let message = format!("checkpoint {}", checkpoint.summary());
                self.checkpoint = Some(checkpoint);
                message
            }
            Ok(checkpoint::CheckpointInit::Unavailable(reason)) => {
                self.checkpoint = None;
                reason
            }
            Err(error) => {
                self.set_status(format!("checkpoint failed: {error}"));
                return;
            }
        };

        self.run_view = RunView::new(&self.tree);
        self.started_at.clear();
        self.run_started = Some(Instant::now());
        self.transcript.clear();
        self.transcript_scroll = 0;

        let tree = Arc::new(tree);
        let state = RunState::new(&tree);
        let (cmd_tx, cmd_rx) = mpsc::unbounded_channel::<Command>();
        let events = self.run_tx.clone();
        let default_agent = self.default_agent;
        let task = tokio::spawn(async move {
            if plan_first {
                run::run_planned(tree, default_agent, state, events, cmd_rx, false, sidecar).await;
            } else {
                run::run(tree, default_agent, state, events, cmd_rx, false, sidecar).await;
            }
        });

        self.run = Some(RunHandle {
            commands: cmd_tx,
            _task: task,
        });
        self.mode = Mode::Runner;
        self.set_status(format!("{status_prefix} · {checkpoint_message}"));
    }

    fn stop_run(&mut self) {
        if let Some(handle) = self.run.take() {
            let _ = handle.commands.send(Command::Quit);
        }
    }

    fn interrupt_run(&mut self) {
        if self.run.is_none() {
            self.set_status("nothing running");
            return;
        }
        self.send_command(Command::Pause);
        self.run_view.clear_running();
        self.started_at.clear();
        self.run_started = None;
    }

    fn restore_checkpoint(&mut self) {
        let Some(checkpoint) = self.checkpoint.clone() else {
            self.restore_modal = false;
            self.set_status("no checkpoint to restore");
            return;
        };
        match checkpoint::restore(&checkpoint) {
            Ok(()) => {
                self.restore_modal = false;
                self.checkpoint = None;
                self.run_view.branches.clear();
                self.set_status("restored checkpoint");
            }
            Err(error) => {
                self.restore_modal = false;
                self.set_status(format!("restore failed: {error}"));
            }
        }
    }

    fn send_command(&self, command: Command) {
        if let Some(handle) = &self.run {
            let _ = handle.commands.send(command);
        }
    }

    pub fn sync_live_run_tree(&mut self) {
        if self.run.is_none() {
            return;
        }
        if let Err(error) = self.tree.validate() {
            self.set_status(format!(
                "live run not updated: invalid graph after edit: {error}"
            ));
            return;
        }
        self.run_view.retain_existing(&self.tree);
        self.send_command(Command::UpdateTree(self.tree.clone()));
        self.set_status("live run update queued");
    }

    pub fn on_run_event(&mut self, event: RunEvent) {
        match event {
            RunEvent::PlanStarted(id) => {
                self.run_view
                    .statuses
                    .insert(id.clone(), NodeStatus::Running);
                self.run_view.phases.insert(id.clone(), NodePhase::Planning);
                self.started_at.insert(id.clone(), Instant::now());
                self.follow_to(&id);
            }
            RunEvent::PlanFinished(id) => {
                self.run_view
                    .statuses
                    .insert(id.clone(), NodeStatus::Pending);
                self.run_view.phases.insert(id.clone(), NodePhase::Planned);
                self.started_at.remove(&id);
            }
            RunEvent::PlanFailed(id) => {
                self.run_view
                    .statuses
                    .insert(id.clone(), NodeStatus::Pending);
                self.run_view
                    .phases
                    .insert(id.clone(), NodePhase::PlanFailed);
                self.started_at.remove(&id);
            }
            RunEvent::Started(id) => {
                self.run_view
                    .statuses
                    .insert(id.clone(), NodeStatus::Running);
                self.run_view
                    .phases
                    .insert(id.clone(), NodePhase::Preparing);
                self.started_at.insert(id.clone(), Instant::now());
                self.follow_to(&id);
            }
            RunEvent::Reset(id) => {
                self.run_view
                    .statuses
                    .insert(id.clone(), NodeStatus::Pending);
                self.run_view.phases.remove(&id);
                self.run_view.branches.remove(&id);
                self.started_at.remove(&id);
            }
            RunEvent::Phase(id, phase) => {
                self.run_view.phases.insert(id, phase);
            }
            RunEvent::Worktree(id, branch) => {
                self.run_view.branches.insert(id.clone(), branch.clone());
                self.push_line(id, format!("⎇ {branch}"), LineKind::System);
            }
            RunEvent::Merge(id, report) => {
                let line = if report.clean {
                    format!("merged {} (clean)", report.branch)
                } else {
                    format!(
                        "merged {} — {} conflicts, resolving",
                        report.branch,
                        report.conflicts.len()
                    )
                };
                self.push_line(id, line, LineKind::Info);
            }
            RunEvent::Transcript(id, agent_event) => self.on_agent_event(id, agent_event),
            RunEvent::Finished(id, status) => {
                self.run_view.statuses.insert(id.clone(), status);
                self.run_view.phases.remove(&id);
                self.started_at.remove(&id);
            }
            RunEvent::VariableStarted(name) => {
                self.run_view
                    .variables
                    .insert(name.clone(), VariableEvaluation::evaluating());
                self.set_status(format!("evaluating variable %{name}"));
            }
            RunEvent::VariableFinished(name, result) => {
                let failed = result.status == VariableStatus::Failed;
                let error = result.error.clone();
                self.run_view.variables.insert(name.clone(), result);
                if failed {
                    self.set_status(format!(
                        "variable %{name} failed: {}",
                        error.unwrap_or_else(|| "unknown error".to_string())
                    ));
                }
            }
            RunEvent::Notice(text) => {
                if text.starts_with("integrated ") {
                    self.run_view.branches.clear();
                }
                self.set_status(text);
            }
            RunEvent::Paused => self.offer_restore_modal("interrupted"),
            RunEvent::Idle => {
                self.set_idle_status();
                if self
                    .run_view
                    .statuses
                    .values()
                    .any(|status| *status == NodeStatus::Failed)
                {
                    self.offer_restore_modal("run failed");
                }
            }
        }
    }

    fn on_agent_event(&mut self, id: NodeId, event: crate::agent::AgentEvent) {
        use crate::agent::AgentEvent;
        let (text, kind) = match event {
            AgentEvent::SessionStarted(session) => (format!("session {session}"), LineKind::System),
            AgentEvent::Assistant(text) => (text, LineKind::Assistant),
            AgentEvent::Activity(text) => (format!("· {text}"), LineKind::Activity),
            AgentEvent::Todos(items) => {
                let done = items.iter().filter(|t| t.completed).count();
                (
                    format!("plan: {done}/{} done", items.len()),
                    LineKind::Activity,
                )
            }
            AgentEvent::SystemMsg(text) => (text, LineKind::System),
            AgentEvent::Error(text) => (text, LineKind::Error),
        };
        self.push_line(id, text, kind);
    }

    fn push_line(&mut self, node: NodeId, text: String, kind: LineKind) {
        self.transcript.push(Transcript { node, text, kind });
        // Keep memory bounded on long runs.
        if self.transcript.len() > 4000 {
            self.transcript.drain(0..1000);
        }
        self.clamp_transcript_scroll();
    }

    // --- helpers -----------------------------------------------------------

    pub fn set_status(&mut self, message: impl Into<String>) {
        self.status = message.into();
    }

    fn set_idle_status(&mut self) {
        if let Some((name, result)) = self
            .run_view
            .variables
            .iter()
            .find(|(_, result)| result.status == VariableStatus::Failed)
        {
            self.set_status(format!(
                "idle; variable %{name} failed: {}",
                result
                    .error
                    .clone()
                    .unwrap_or_else(|| "unknown error".to_string())
            ));
        } else {
            self.set_status("idle");
        }
    }

    /// Remember the current tree before a mutating edit.
    pub fn record_undo(&mut self) {
        const MAX: usize = 50;
        if self.undo_stack.len() >= MAX {
            self.undo_stack.remove(0);
        }
        self.undo_stack.push(EditorSnapshot {
            tree: self.tree.clone(),
            selected: self.selected.clone(),
            selected_variable: self.selected_variable,
        });
    }

    pub fn undo(&mut self) {
        let Some(snapshot) = self.undo_stack.pop() else {
            self.set_status("nothing to undo");
            return;
        };
        self.tree = snapshot.tree;
        self.selected = snapshot.selected;
        self.selected_variable = snapshot.selected_variable;
        self.clamp_selected_variable();
        self.run_view.retain_existing(&self.tree);
        self.set_status("undone");
    }

    pub fn save(&mut self) {
        let Some(path) = self.path.clone() else {
            self.set_status("no file path set");
            return;
        };
        match self.tree.to_toml() {
            Ok(text) => match std::fs::write(&path, text) {
                Ok(()) => self.set_status(format!("saved {}", path.display())),
                Err(e) => self.set_status(format!("save failed: {e}")),
            },
            Err(e) => self.set_status(format!("save failed: {e}")),
        }
    }

    pub fn move_selection(&mut self, dir: Dir) {
        let layout = self.tree.layout();
        let Some(selected) = self.selected.clone() else {
            self.selected = self.tree.nodes.first().map(|n| n.id.clone());
            return;
        };
        let Some(&(col, row)) = layout.positions.get(&selected) else {
            return;
        };

        let mut best: Option<(NodeId, i64)> = None;
        for node in &self.tree.nodes {
            let Some(&(c, r)) = layout.positions.get(&node.id) else {
                continue;
            };
            let candidate = match dir {
                Dir::Down => (c == col && r > row).then(|| (r - row) as i64),
                Dir::Up => (c == col && r < row).then(|| (row - r) as i64),
                Dir::Left => {
                    (c < col).then(|| (col - c) as i64 * 1000 + (r as i64 - row as i64).abs())
                }
                Dir::Right => {
                    (c > col).then(|| (c - col) as i64 * 1000 + (r as i64 - row as i64).abs())
                }
            };
            if let Some(distance) = candidate {
                if best.as_ref().map(|(_, d)| distance < *d).unwrap_or(true) {
                    best = Some((node.id.clone(), distance));
                }
            }
        }
        if let Some((id, _)) = best {
            self.selected = Some(id);
            if self.editor.field.is_variable() {
                self.editor.field = Field::Prompt;
            }
            self.transcript_scroll = 0;
            self.follow = false; // manual navigation pins the selection
            self.scroll_to_selected();
        }
    }

    pub fn selected_variable(&self) -> Option<&crate::tree::Variable> {
        self.selected_variable
            .and_then(|index| self.tree.variables.get(index))
    }

    pub fn selected_variable_mut(&mut self) -> Option<&mut crate::tree::Variable> {
        let index = self.selected_variable?;
        self.tree.variables.get_mut(index)
    }

    pub fn reset_variable_evaluations(&mut self) {
        self.run_view.reset_variables(&self.tree);
    }

    pub fn clamp_selected_variable(&mut self) {
        if self.tree.variables.is_empty() {
            self.selected_variable = None;
            if self.editor.field.is_variable() {
                self.editor.field = Field::Prompt;
            }
            return;
        }
        let index = self.selected_variable.unwrap_or(0);
        self.selected_variable = Some(index.min(self.tree.variables.len() - 1));
    }

    pub fn selected_transcript_len(&self) -> usize {
        let (width, _) = self.transcript_inner_size();
        self.selected_transcript_visual_rows(width)
    }

    pub fn selected_transcript_visual_rows(&self, width: usize) -> usize {
        let Some(selected) = self.selected.as_ref() else {
            return 0;
        };
        self.transcript
            .iter()
            .filter(|t| &t.node == selected)
            .map(|t| transcript_visual_rows(&t.text, width))
            .sum()
    }

    pub fn max_transcript_scroll(&self) -> usize {
        let (width, height) = self.transcript_inner_size();
        self.max_transcript_scroll_for(width, height)
    }

    pub fn max_transcript_scroll_for(&self, width: usize, height: usize) -> usize {
        self.selected_transcript_visual_rows(width)
            .saturating_sub(height)
    }

    fn scroll_transcript(&mut self, delta: isize) {
        if delta >= 0 {
            self.transcript_scroll = self.transcript_scroll.saturating_add(delta as usize);
        } else {
            self.transcript_scroll = self.transcript_scroll.saturating_sub(delta.unsigned_abs());
        }
        self.clamp_transcript_scroll();
    }

    fn scroll_transcript_to_top(&mut self) {
        self.transcript_scroll = self.max_transcript_scroll();
    }

    fn clamp_transcript_scroll(&mut self) {
        self.transcript_scroll = self.transcript_scroll.min(self.max_transcript_scroll());
    }

    fn transcript_inner_size(&self) -> (usize, usize) {
        let area = transcript_area(self, self.viewport);
        (
            area.width.saturating_sub(2).max(1) as usize,
            area.height.saturating_sub(2).max(1) as usize,
        )
    }

    fn node_at(&self, x: u16, y: u16, area: Rect) -> Option<NodeId> {
        let layout = self.tree.layout();
        if layout.cols == 0 {
            return None;
        }

        // Hit-test against the same graph-inner rect the renderer draws into.
        let inner = graph::screen_layout(area, self.tree.variables.len()).graph_inner;
        if !contains(inner, x, y) {
            return None;
        }

        // Cards are stored in virtual coordinates; translate the click by the
        // (clamped) scroll offset to match what the blit put on screen.
        let areas = graph::node_areas(inner, &layout, &self.tree.nodes, self.show_titles);
        let content = graph::content_size(&areas);
        let scroll = graph::clamp_scroll(self.graph_scroll, content, inner);
        let vx = (x - inner.x) + scroll.0;
        let vy = (y - inner.y) + scroll.1;
        areas
            .into_iter()
            .find_map(|(id, rect)| contains(rect, vx, vy).then_some(id))
    }
}

fn contains(area: Rect, x: u16, y: u16) -> bool {
    x >= area.x
        && x < area.x.saturating_add(area.width)
        && y >= area.y
        && y < area.y.saturating_add(area.height)
}

fn is_ctrl_c(key: KeyEvent) -> bool {
    key.code == KeyCode::Char('c') && key.modifiers.contains(KeyModifiers::CONTROL)
}

fn transcript_area(app: &App, area: Rect) -> Rect {
    graph::screen_layout(area, app.tree.variables.len()).transcript
}

fn transcript_visual_rows(text: &str, width: usize) -> usize {
    let width = width.max(1);
    text.split('\n')
        .map(|line| {
            let chars = line.chars().count().max(1);
            chars.div_ceil(width)
        })
        .sum()
}

#[cfg(test)]
mod tests {
    use tokio::sync::mpsc;

    use super::*;
    use crate::run::RunEvent;
    use crate::tree::{AgentKind, NodeId, Tree};

    fn app_with_one_node() -> App {
        let tree = Tree::from_toml(
            r#"
            [[nodes]]
            id = "1"
            prompt = "do work"
            "#,
        )
        .unwrap();
        let (run_tx, _run_rx) = mpsc::unbounded_channel();
        let (review_tx, _review_rx) = mpsc::unbounded_channel();
        App::new(tree, None, AgentKind::Codex, run_tx, review_tx, false)
    }

    #[test]
    fn plan_finished_does_not_mark_node_completed() {
        let mut app = app_with_one_node();
        let id = NodeId::from("1");

        app.on_run_event(RunEvent::PlanStarted(id.clone()));
        assert_eq!(app.status_of(&id), NodeStatus::Running);
        assert_eq!(app.run_view.phases.get(&id), Some(&NodePhase::Planning));

        app.on_run_event(RunEvent::PlanFinished(id.clone()));
        assert_eq!(app.status_of(&id), NodeStatus::Pending);
        assert_eq!(app.run_view.phases.get(&id), Some(&NodePhase::Planned));
    }

    #[test]
    fn plan_failed_keeps_execution_status_pending() {
        let mut app = app_with_one_node();
        let id = NodeId::from("1");

        app.on_run_event(RunEvent::PlanFailed(id.clone()));

        assert_eq!(app.status_of(&id), NodeStatus::Pending);
        assert_eq!(app.run_view.phases.get(&id), Some(&NodePhase::PlanFailed));
    }

    #[test]
    fn run_view_retain_existing_drops_removed_nodes_and_reseeds_variables() {
        let tree = Tree::from_toml(
            r#"
            [[variables]]
            name = "keep"
            type = "text"
            prompt = "x"

            [[nodes]]
            id = "1"
            prompt = "a"

            [[nodes]]
            id = "2"
            prompt = "b"
            blockers = ["1"]
            "#,
        )
        .unwrap();
        let mut view = RunView::new(&tree);
        let two = NodeId::from("2");
        view.statuses.insert(two.clone(), NodeStatus::Completed);
        view.phases.insert(two.clone(), NodePhase::Running);
        view.branches.insert(two.clone(), "looper/2".to_string());

        let mut edited = tree.clone();
        edited.delete_nodes(&[two.clone()]);
        view.retain_existing(&edited);

        // Surviving node keeps its slot; the removed node is dropped from every map.
        assert!(view.statuses.contains_key(&NodeId::from("1")));
        assert!(!view.statuses.contains_key(&two));
        assert!(!view.phases.contains_key(&two));
        assert!(!view.branches.contains_key(&two));
        // Variables are re-seeded pending for the edited tree.
        assert_eq!(view.variables["keep"].status, VariableStatus::Pending);
    }

    #[tokio::test]
    async fn sync_live_run_tree_sends_update_and_seeds_new_nodes() {
        let mut app = app_with_one_node();
        let (commands, mut command_rx) = mpsc::unbounded_channel();
        app.run = Some(RunHandle {
            commands,
            _task: tokio::spawn(async {}),
        });

        app.tree.add_child(&NodeId::from("1"));
        app.sync_live_run_tree();

        let two = NodeId::from("2");
        assert_eq!(app.status, "live run update queued");
        assert_eq!(app.status_of(&two), NodeStatus::Pending);
        match command_rx.try_recv().expect("expected live tree update") {
            Command::UpdateTree(tree) => {
                assert_eq!(tree.nodes.len(), 2);
                assert_eq!(tree.nodes[1].id, two);
            }
            command => panic!("expected update tree command, got {command:?}"),
        }
    }

    #[tokio::test]
    async fn ctrl_c_asks_before_quitting_when_work_is_running() {
        let mut app = app_with_one_node();
        let id = NodeId::from("1");
        let (commands, mut command_rx) = mpsc::unbounded_channel();
        app.run = Some(RunHandle {
            commands,
            _task: tokio::spawn(async {}),
        });
        app.on_run_event(RunEvent::Started(id));

        app.on_key(KeyEvent::new(KeyCode::Char('c'), KeyModifiers::CONTROL));

        assert!(app.quit_confirm_modal);
        assert!(!app.quit);
        assert!(app.run.is_some());
        assert!(command_rx.try_recv().is_err());
    }

    #[tokio::test]
    async fn quit_confirmation_can_cancel_or_confirm_running_quit() {
        let mut app = app_with_one_node();
        let id = NodeId::from("1");
        let (commands, mut command_rx) = mpsc::unbounded_channel();
        app.run = Some(RunHandle {
            commands,
            _task: tokio::spawn(async {}),
        });
        app.on_run_event(RunEvent::Started(id));

        app.request_quit();
        app.on_key(KeyEvent::new(KeyCode::Char('n'), KeyModifiers::NONE));

        assert!(!app.quit_confirm_modal);
        assert!(!app.quit);
        assert!(app.run.is_some());

        app.request_quit();
        app.on_key(KeyEvent::new(KeyCode::Enter, KeyModifiers::NONE));

        assert!(!app.quit_confirm_modal);
        assert!(app.quit);
        assert!(app.run.is_none());
        match command_rx.try_recv().expect("expected run quit command") {
            Command::Quit => {}
            command => panic!("expected quit command, got {command:?}"),
        }
    }

    #[tokio::test]
    async fn q_without_running_work_quits_immediately_and_stops_idle_run() {
        let mut app = app_with_one_node();
        let (commands, mut command_rx) = mpsc::unbounded_channel();
        app.run = Some(RunHandle {
            commands,
            _task: tokio::spawn(async {}),
        });

        app.request_quit();

        assert!(!app.quit_confirm_modal);
        assert!(app.quit);
        assert!(app.run.is_none());
        match command_rx
            .try_recv()
            .expect("expected idle run quit command")
        {
            Command::Quit => {}
            command => panic!("expected quit command, got {command:?}"),
        }
    }

    #[tokio::test]
    async fn live_editor_blocks_prompt_edit_for_started_nodes() {
        let mut app = app_with_one_node();
        let id = NodeId::from("1");
        let (commands, _command_rx) = mpsc::unbounded_channel();
        app.run = Some(RunHandle {
            commands,
            _task: tokio::spawn(async {}),
        });
        app.on_run_event(RunEvent::Started(id));
        app.mode = Mode::Editor;

        app.on_key(KeyEvent::new(KeyCode::Char('i'), KeyModifiers::NONE));

        assert!(matches!(app.editor.mode, EditMode::Normal));
        assert_eq!(app.status, "live edit: selected node already started");
    }

    #[tokio::test]
    async fn live_editor_can_add_pending_child_and_sync_after_commit() {
        let mut app = app_with_one_node();
        let id = NodeId::from("1");
        let (commands, mut command_rx) = mpsc::unbounded_channel();
        app.run = Some(RunHandle {
            commands,
            _task: tokio::spawn(async {}),
        });
        app.on_run_event(RunEvent::Started(id));
        app.mode = Mode::Editor;

        app.on_key(KeyEvent::new(KeyCode::Char('a'), KeyModifiers::NONE));
        app.on_key(KeyEvent::new(KeyCode::Char('a'), KeyModifiers::NONE));
        assert_eq!(app.selected.as_ref(), Some(&NodeId::from("2")));
        assert!(matches!(app.editor.mode, EditMode::Insert));
        app.editor.buffer = "new work".to_string();
        app.on_key(KeyEvent::new(KeyCode::Esc, KeyModifiers::NONE));

        assert_eq!(app.tree.nodes.len(), 2);
        match command_rx.try_recv().expect("expected live tree update") {
            Command::UpdateTree(tree) => {
                assert_eq!(tree.nodes.len(), 2);
                assert_eq!(tree.get(&NodeId::from("2")).unwrap().prompt, "new work");
            }
            command => panic!("expected update tree command, got {command:?}"),
        }
    }

    #[tokio::test]
    async fn live_editor_blocks_parent_rewire_for_started_nodes() {
        let mut app = app_with_one_node();
        let id = NodeId::from("1");
        let (commands, mut command_rx) = mpsc::unbounded_channel();
        app.run = Some(RunHandle {
            commands,
            _task: tokio::spawn(async {}),
        });
        app.on_run_event(RunEvent::Started(id));
        app.mode = Mode::Editor;

        app.on_key(KeyEvent::new(KeyCode::Char('a'), KeyModifiers::NONE));
        app.on_key(KeyEvent::new(KeyCode::Char('p'), KeyModifiers::NONE));

        assert_eq!(app.tree.nodes.len(), 1);
        assert_eq!(
            app.status,
            "live edit: cannot insert a parent before started node 1"
        );
        assert!(command_rx.try_recv().is_err());
    }

    #[test]
    fn transcript_scroll_counts_wrapped_and_multiline_rows() {
        let mut app = app_with_one_node();
        app.set_viewport(Rect::new(0, 0, 80, 24));
        let id = NodeId::from("1");
        app.push_line(
            id,
            "one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\nnine\nten".to_string(),
            LineKind::Assistant,
        );

        assert!(app.max_transcript_scroll() > 0);
        app.scroll_transcript(3);
        assert_eq!(app.transcript_scroll, 3);
    }
}
