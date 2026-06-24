//! The data model: a flat graph of prompt nodes wired together by `blockers`.
//!
//! This module is pure (no IO besides reading/writing the TOML file) so it reads
//! top to bottom. A node runs once every node in its `blockers` list has finished;
//! that single field expresses sequences, parallel fan-out, and joins.

use std::collections::{HashMap, HashSet};
use std::fmt::Write as _;
use std::path::PathBuf;

use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::engagement::EngagementStrategy;

/// A short, public node id (`"1"`, `"2"`, ... `"10"`). Users reference these as
/// blockers and inside prompts, so they are kept as small as possible.
#[derive(Debug, Clone, Default, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(transparent)]
pub struct NodeId(pub String);

impl NodeId {
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl std::fmt::Display for NodeId {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl From<&str> for NodeId {
    fn from(value: &str) -> Self {
        NodeId(value.to_string())
    }
}

/// A blocker can be a concrete node, or the `all` sentinel. `all` means:
/// run after every node not downstream from this node has completed.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(try_from = "String", into = "String")]
pub enum Blocker {
    Node(NodeId),
    All,
}

impl Blocker {
    pub fn node(&self) -> Option<&NodeId> {
        match self {
            Blocker::Node(id) => Some(id),
            Blocker::All => None,
        }
    }

    pub fn is_all(&self) -> bool {
        matches!(self, Blocker::All)
    }
}

impl From<NodeId> for Blocker {
    fn from(value: NodeId) -> Self {
        Blocker::Node(value)
    }
}

impl From<&NodeId> for Blocker {
    fn from(value: &NodeId) -> Self {
        Blocker::Node(value.clone())
    }
}

impl From<Blocker> for String {
    fn from(value: Blocker) -> Self {
        match value {
            Blocker::Node(id) => id.to_string(),
            Blocker::All => "all".to_string(),
        }
    }
}

impl TryFrom<String> for Blocker {
    type Error = String;

    fn try_from(value: String) -> std::result::Result<Self, Self::Error> {
        if value == "all" {
            Ok(Blocker::All)
        } else {
            Ok(Blocker::Node(NodeId(value)))
        }
    }
}

impl std::fmt::Display for Blocker {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Blocker::Node(id) => write!(f, "{id}"),
            Blocker::All => f.write_str("all"),
        }
    }
}

/// Sandbox policy passed straight through to the agent CLI.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum SandboxMode {
    #[default]
    WorkspaceWrite,
    ReadOnly,
    DangerFullAccess,
}

impl SandboxMode {
    /// The exact `--sandbox` value the CLIs expect.
    pub fn flag(self) -> &'static str {
        match self {
            SandboxMode::WorkspaceWrite => "workspace-write",
            SandboxMode::ReadOnly => "read-only",
            SandboxMode::DangerFullAccess => "danger-full-access",
        }
    }
}

/// Which backend CLI drives a node.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AgentKind {
    #[default]
    Codex,
    Cursor,
    Claude,
}

impl AgentKind {
    pub fn label(self) -> &'static str {
        match self {
            AgentKind::Codex => "codex",
            AgentKind::Cursor => "cursor",
            AgentKind::Claude => "claude",
        }
    }

    /// Cycle order used by the editor's per-node agent override; wraps Claude -> Codex.
    pub fn next(self) -> AgentKind {
        match self {
            AgentKind::Codex => AgentKind::Cursor,
            AgentKind::Cursor => AgentKind::Claude,
            AgentKind::Claude => AgentKind::Codex,
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentConfigs {
    #[serde(default, skip_serializing_if = "CodexConfig::is_empty")]
    pub codex: CodexConfig,
    #[serde(default, skip_serializing_if = "CursorConfig::is_empty")]
    pub cursor: CursorConfig,
    #[serde(default, skip_serializing_if = "ClaudeConfig::is_empty")]
    pub claude: ClaudeConfig,
}

impl AgentConfigs {
    fn is_empty(&self) -> bool {
        self == &AgentConfigs::default()
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct CodexConfig {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
}

impl CodexConfig {
    fn is_empty(&self) -> bool {
        self == &CodexConfig::default()
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct CursorConfig {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
}

impl CursorConfig {
    fn is_empty(&self) -> bool {
        self == &CursorConfig::default()
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ClaudeConfig {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub fallback_models: Vec<String>,
}

impl ClaudeConfig {
    fn is_empty(&self) -> bool {
        self == &ClaudeConfig::default()
    }
}

/// After a node runs, optionally review its output and re-run on a `revise` verdict.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReviewPolicy {
    #[serde(default = "default_max_retries")]
    pub max_retries: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub instructions: Option<String>,
}

pub(crate) fn default_max_retries() -> u32 {
    2
}

impl Default for ReviewPolicy {
    fn default() -> Self {
        ReviewPolicy {
            max_retries: default_max_retries(),
            instructions: None,
        }
    }
}

/// Declared output type for a workflow variable.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum VariableType {
    Text,
    Integer,
    Number,
    Boolean,
    Json,
}

impl VariableType {
    pub fn label(self) -> &'static str {
        match self {
            VariableType::Text => "text",
            VariableType::Integer => "integer",
            VariableType::Number => "number",
            VariableType::Boolean => "boolean",
            VariableType::Json => "json",
        }
    }

    pub fn next(self) -> VariableType {
        match self {
            VariableType::Text => VariableType::Integer,
            VariableType::Integer => VariableType::Number,
            VariableType::Number => VariableType::Boolean,
            VariableType::Boolean => VariableType::Json,
            VariableType::Json => VariableType::Text,
        }
    }

    /// Whether a JSON value satisfies this declared type. The single source of
    /// truth for variable typing, used by both validation and run-time checks.
    pub fn accepts(self, value: &Value) -> bool {
        match self {
            VariableType::Text => value.is_string(),
            VariableType::Integer => value.as_i64().is_some() || value.as_u64().is_some(),
            VariableType::Number => value.as_f64().is_some(),
            VariableType::Boolean => value.is_boolean(),
            VariableType::Json => true,
        }
    }
}

/// A tree-level value computed after a run settles. `prompt` describes how the
/// agent should derive the value from the completed workflow and repository.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Variable {
    pub name: String,
    #[serde(rename = "type")]
    pub kind: VariableType,
    pub prompt: String,
}

/// What kind of block a node represents. Prompt blocks engage an agent; control
/// blocks mutate scheduler state without calling an agent.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum BlockType {
    #[default]
    Prompt,
    Goto,
    If,
    Switch,
}

impl BlockType {
    pub fn label(self) -> &'static str {
        match self {
            BlockType::Prompt => "prompt",
            BlockType::Goto => "goto",
            BlockType::If => "if",
            BlockType::Switch => "switch",
        }
    }

    fn is_prompt(&self) -> bool {
        matches!(self, BlockType::Prompt)
    }
}

/// One exact-value branch for a switch control block.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SwitchCase {
    pub value: Value,
    pub target: NodeId,
}

/// A single block plus the nodes that must finish before it runs.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Node {
    pub id: NodeId,
    #[serde(default, rename = "type", skip_serializing_if = "BlockType::is_prompt")]
    pub block_type: BlockType,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub blockers: Vec<Blocker>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub goto_target: Option<NodeId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub condition: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub then_target: Option<NodeId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub else_target: Option<NodeId>,
    #[serde(default, rename = "switch", skip_serializing_if = "Option::is_none")]
    pub switch_ref: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub switch_cases: Vec<SwitchCase>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_target: Option<NodeId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub prompt: String,
    #[serde(default)]
    pub engagement: EngagementStrategy,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent: Option<AgentKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub review: Option<ReviewPolicy>,
}

impl Node {
    /// A prompt node with the given id and blockers; every other field defaults.
    /// All other constructors layer their distinguishing fields over this.
    pub fn new(id: NodeId, blockers: Vec<Blocker>) -> Self {
        Node {
            id,
            blockers,
            ..Node::default()
        }
    }

    fn new_goto(id: NodeId, blockers: Vec<Blocker>, target: NodeId) -> Self {
        Node {
            block_type: BlockType::Goto,
            goto_target: Some(target),
            ..Node::new(id, blockers)
        }
    }

    fn new_if(id: NodeId, blockers: Vec<Blocker>, condition: String, target: NodeId) -> Self {
        Node {
            block_type: BlockType::If,
            condition: Some(condition),
            then_target: Some(target),
            ..Node::new(id, blockers)
        }
    }

    fn new_switch(id: NodeId, blockers: Vec<Blocker>, switch_ref: String) -> Self {
        Node {
            block_type: BlockType::Switch,
            switch_ref: Some(switch_ref),
            ..Node::new(id, blockers)
        }
    }

    /// A short label for cards/lists: the title if present, else a prompt preview.
    pub fn label(&self) -> String {
        if let Some(title) = &self.title {
            if !title.trim().is_empty() {
                return title.clone();
            }
        }
        if self.block_type != BlockType::Prompt {
            return self.control_label();
        }
        let preview: String = self.prompt.trim().chars().take(40).collect();
        if preview.is_empty() {
            "(empty)".to_string()
        } else {
            preview
        }
    }

    pub fn control_label(&self) -> String {
        match self.block_type {
            BlockType::Prompt => "prompt".to_string(),
            BlockType::Goto => match &self.goto_target {
                Some(target) => format!("goto {target}"),
                None => "goto ?".to_string(),
            },
            BlockType::If => {
                let condition = self.condition.as_deref().unwrap_or("?");
                let then = self
                    .then_target
                    .as_ref()
                    .map(|target| target.to_string())
                    .unwrap_or_else(|| "continue".to_string());
                let otherwise = self
                    .else_target
                    .as_ref()
                    .map(|target| format!(" else {target}"))
                    .unwrap_or_default();
                format!("if {condition} then {then}{otherwise}")
            }
            BlockType::Switch => {
                let switch_ref = self.switch_ref.as_deref().unwrap_or("?");
                format!("switch {switch_ref}")
            }
        }
    }
}

pub(crate) fn default_cwd() -> PathBuf {
    PathBuf::from(".")
}

pub(crate) fn default_context_window() -> u32 {
    200_000
}

fn default_inject_budget() -> usize {
    8_000
}

fn default_max_goto_iterations() -> u32 {
    10
}

fn default_true() -> bool {
    true
}

/// The whole graph plus the global run settings.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Tree {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default = "default_cwd")]
    pub cwd: PathBuf,
    #[serde(default)]
    pub sandbox: SandboxMode,
    #[serde(default = "default_context_window")]
    pub context_window: u32,
    /// Max characters of upstream output injected into a node before it is
    /// compacted by the agent. Keeps joins from blowing the context window.
    #[serde(default = "default_inject_budget")]
    pub inject_budget: usize,
    /// Guardrail for unconditional goto blocks. A goto that fires more than this
    /// in one run fails loudly instead of spinning forever.
    #[serde(default = "default_max_goto_iterations")]
    pub max_goto_iterations: u32,
    #[serde(default)]
    pub agent: AgentKind,
    #[serde(
        default,
        rename = "agents",
        skip_serializing_if = "AgentConfigs::is_empty"
    )]
    pub agent_configs: AgentConfigs,
    /// Run each node in its own git worktree (when the cwd is a clean repo and the
    /// sandbox allows writes). Off => all nodes share `cwd`.
    #[serde(default = "default_true")]
    pub worktrees: bool,
    #[serde(default, rename = "variables", skip_serializing_if = "Vec::is_empty")]
    pub variables: Vec<Variable>,
    #[serde(default, rename = "nodes")]
    pub nodes: Vec<Node>,
}

impl Default for Tree {
    fn default() -> Self {
        Tree {
            title: None,
            cwd: default_cwd(),
            sandbox: SandboxMode::default(),
            context_window: default_context_window(),
            inject_budget: default_inject_budget(),
            max_goto_iterations: default_max_goto_iterations(),
            agent: AgentKind::default(),
            agent_configs: AgentConfigs::default(),
            worktrees: true,
            variables: Vec::new(),
            nodes: Vec::new(),
        }
    }
}

impl Tree {
    // --- lookups -----------------------------------------------------------

    pub fn get(&self, id: &NodeId) -> Option<&Node> {
        self.nodes.iter().find(|n| &n.id == id)
    }

    pub fn get_mut(&mut self, id: &NodeId) -> Option<&mut Node> {
        self.nodes.iter_mut().find(|n| &n.id == id)
    }

    /// Smallest unused positive integer rendered as a string.
    pub fn next_id(&self) -> NodeId {
        let mut n = 1u32;
        loop {
            let candidate = NodeId(n.to_string());
            if self.get(&candidate).is_none() {
                return candidate;
            }
            n += 1;
        }
    }

    /// Resolve a user-typed key to a node id: exact id first, then exact title.
    pub fn resolve(&self, key: &str) -> Option<NodeId> {
        let key = key.trim();
        if let Some(node) = self.get(&NodeId(key.to_string())) {
            return Some(node.id.clone());
        }
        self.nodes
            .iter()
            .find(|n| n.title.as_deref() == Some(key))
            .map(|n| n.id.clone())
    }

    // --- validation --------------------------------------------------------

    /// True when the `blockers` relation forms a DAG. Guards every structural edit.
    pub fn is_acyclic(&self) -> bool {
        #[derive(Clone, Copy, PartialEq)]
        enum Mark {
            Visiting,
            Done,
        }
        let mut marks: HashMap<&NodeId, Mark> = HashMap::new();

        fn visit<'a>(
            tree: &'a Tree,
            id: &'a NodeId,
            marks: &mut HashMap<&'a NodeId, Mark>,
        ) -> bool {
            match marks.get(id) {
                Some(Mark::Done) => return true,
                Some(Mark::Visiting) => return false,
                None => {}
            }
            marks.insert(id, Mark::Visiting);
            if let Some(node) = tree.get(id) {
                for blocker in node.blockers.iter().filter_map(Blocker::node) {
                    if !visit(tree, blocker, marks) {
                        return false;
                    }
                }
            }
            marks.insert(id, Mark::Done);
            true
        }

        self.nodes.iter().all(|n| visit(self, &n.id, &mut marks))
    }

    /// Every blocker references an existing node.
    pub fn blockers_exist(&self) -> bool {
        self.nodes.iter().all(|n| {
            n.blockers
                .iter()
                .filter_map(Blocker::node)
                .all(|b| self.get(b).is_some())
        })
    }

    pub fn validate(&self) -> Result<()> {
        if !self.blockers_exist() {
            bail!("a node references a blocker that does not exist");
        }
        self.validate_variables()?;
        self.validate_control_blocks()?;
        if !self.is_acyclic() {
            bail!("the blocker graph contains a cycle");
        }
        Ok(())
    }

    /// Variables are referenced as `%name`, so keep names simple and unique.
    pub fn validate_variables(&self) -> Result<()> {
        let mut names = HashSet::new();
        for variable in &self.variables {
            if !is_variable_name(&variable.name) {
                bail!(
                    "invalid variable name `{}`: use letters, numbers, and `_`, starting with a letter or `_`",
                    variable.name
                );
            }
            if !names.insert(variable.name.clone()) {
                bail!("duplicate variable `{}`", variable.name);
            }
        }
        Ok(())
    }

    fn validate_control_blocks(&self) -> Result<()> {
        let variable_types: HashMap<&str, VariableType> = self
            .variables
            .iter()
            .map(|variable| (variable.name.as_str(), variable.kind))
            .collect();

        for node in &self.nodes {
            // No node may carry fields owned by a different block type; checked once
            // here so each arm below only validates its own type's fields.
            if has_foreign_control_fields(node) {
                bail!(
                    "{} node `{}` has fields belonging to another block type; remove them or change `type`",
                    node.block_type.label(),
                    node.id
                );
            }
            match node.block_type {
                BlockType::Prompt => {}
                BlockType::Goto => {
                    let Some(target) = &node.goto_target else {
                        bail!("goto node `{}` is missing goto_target", node.id);
                    };
                    self.validate_jump_target(node, "goto_target", target)?;
                }
                BlockType::If => {
                    let condition = node
                        .condition
                        .as_deref()
                        .filter(|condition| !condition.trim().is_empty())
                        .ok_or_else(|| {
                            anyhow::anyhow!("if node `{}` is missing condition", node.id)
                        })?;
                    self.validate_variable_reference(
                        &node.id,
                        "condition",
                        condition,
                        &variable_types,
                        Some(VariableType::Boolean),
                    )?;
                    if node.then_target.is_none() && node.else_target.is_none() {
                        bail!("if node `{}` must set then_target or else_target", node.id);
                    }
                    if let Some(target) = &node.then_target {
                        self.validate_jump_target(node, "then_target", target)?;
                    }
                    if let Some(target) = &node.else_target {
                        self.validate_jump_target(node, "else_target", target)?;
                    }
                }
                BlockType::Switch => {
                    let switch_ref = node
                        .switch_ref
                        .as_deref()
                        .filter(|switch_ref| !switch_ref.trim().is_empty())
                        .ok_or_else(|| {
                            anyhow::anyhow!("switch node `{}` is missing switch", node.id)
                        })?;
                    let variable_kind = self.validate_variable_reference(
                        &node.id,
                        "switch",
                        switch_ref,
                        &variable_types,
                        None,
                    )?;
                    if node.switch_cases.is_empty() && node.default_target.is_none() {
                        bail!(
                            "switch node `{}` must set switch_cases or default_target",
                            node.id
                        );
                    }
                    let mut seen_cases = HashSet::new();
                    for case in &node.switch_cases {
                        if !variable_kind.accepts(&case.value) {
                            bail!(
                                "switch node `{}` case `{}` does not match {} variable `{}`",
                                node.id,
                                value_label(&case.value),
                                variable_kind.label(),
                                switch_ref
                            );
                        }
                        let key = serde_json::to_string(&case.value)
                            .unwrap_or_else(|_| case.value.to_string());
                        if !seen_cases.insert(key) {
                            bail!(
                                "switch node `{}` has duplicate case `{}`",
                                node.id,
                                value_label(&case.value)
                            );
                        }
                        self.validate_jump_target(node, "switch_cases.target", &case.target)?;
                    }
                    if let Some(target) = &node.default_target {
                        self.validate_jump_target(node, "default_target", target)?;
                    }
                }
            }
        }
        Ok(())
    }

    fn validate_variable_reference(
        &self,
        node_id: &NodeId,
        field: &str,
        reference: &str,
        variable_types: &HashMap<&str, VariableType>,
        required: Option<VariableType>,
    ) -> Result<VariableType> {
        let Some(name) = variable_ref_name(reference) else {
            bail!(
                "node `{node_id}` {field} `{}` is invalid; expected `%var_name`",
                reference.trim()
            );
        };
        let Some(kind) = variable_types.get(name).copied() else {
            bail!("node `{node_id}` {field} references unknown variable `%{name}`");
        };
        if let Some(required) = required {
            if kind != required {
                bail!(
                    "node `{node_id}` {field} references {} variable `%{name}`; expected {}",
                    kind.label(),
                    required.label()
                );
            }
        }
        Ok(kind)
    }

    fn validate_jump_target(&self, node: &Node, field: &str, target: &NodeId) -> Result<()> {
        if target == &node.id {
            bail!(
                "{} node `{}` {field} cannot target itself",
                node.block_type.label(),
                node.id
            );
        }
        if self.get(target).is_none() {
            bail!(
                "{} node `{}` {field} targets missing node `{target}`",
                node.block_type.label(),
                node.id
            );
        }
        let ancestors = self.ancestors_of(&node.id);
        if !ancestors.contains(target) {
            bail!(
                "{} node `{}` {field} targets `{target}`, but control targets must be upstream blockers",
                node.block_type.label(),
                node.id
            );
        }
        Ok(())
    }

    // --- edit ops (all pure; the editor calls these) -----------------------

    /// Add a fresh root node (no blockers). Returns the new id.
    pub fn add_root(&mut self) -> NodeId {
        let id = self.next_id();
        self.nodes.push(Node::new(id.clone(), Vec::new()));
        id
    }

    /// Add a downstream node blocked by `selected`. Returns the new id.
    pub fn add_child(&mut self, selected: &NodeId) -> NodeId {
        let id = self.next_id();
        self.nodes
            .push(Node::new(id.clone(), vec![selected.into()]));
        id
    }

    /// Insert a new node `N` between `selected` and its current blockers:
    /// `N` inherits `selected`'s blockers and `selected` becomes blocked only by `N`.
    pub fn add_parent(&mut self, selected: &NodeId) -> Option<NodeId> {
        let inherited = self.get(selected)?.blockers.clone();
        let id = self.next_id();
        self.nodes.push(Node::new(id.clone(), inherited));
        if let Some(node) = self.get_mut(selected) {
            node.blockers = vec![Blocker::Node(id.clone())];
        }
        Some(id)
    }

    /// Add a node that shares `selected`'s blockers (a sibling). Returns the new id.
    pub fn add_sibling(&mut self, selected: &NodeId) -> NodeId {
        let blockers = self
            .get(selected)
            .map(|n| n.blockers.clone())
            .unwrap_or_default();
        let id = self.next_id();
        self.nodes.push(Node::new(id.clone(), blockers));
        id
    }

    /// Add a goto block directly after `selected`, targeting `selected`.
    pub fn add_goto_child(&mut self, selected: &NodeId) -> Option<NodeId> {
        self.get(selected)?;
        let id = self.next_id();
        self.nodes.push(Node::new_goto(
            id.clone(),
            vec![selected.into()],
            selected.clone(),
        ));
        Some(id)
    }

    /// Add an if block directly after `selected`; its true branch loops to `selected`.
    pub fn add_if_child(&mut self, selected: &NodeId) -> Option<NodeId> {
        self.get(selected)?;
        let id = self.next_id();
        self.nodes.push(Node::new_if(
            id.clone(),
            vec![selected.into()],
            "%".to_string(),
            selected.clone(),
        ));
        Some(id)
    }

    /// Add a switch block after `selected`. Cases are explicit TOML data, so the
    /// new block starts invalid until at least one case or default is configured.
    pub fn add_switch_child(&mut self, selected: &NodeId) -> Option<NodeId> {
        self.get(selected)?;
        let id = self.next_id();
        self.nodes.push(Node::new_switch(
            id.clone(),
            vec![selected.into()],
            "%".to_string(),
        ));
        Some(id)
    }

    /// Add `blocker` to `node`. Rejected (returns `Err`) if it would create a cycle
    /// or reference a missing/self node.
    pub fn add_blocker(&mut self, node: &NodeId, blocker: Blocker) -> Result<()> {
        if let Blocker::Node(blocker_id) = &blocker {
            if node == blocker_id {
                bail!("a node cannot block itself");
            }
            if self.get(blocker_id).is_none() {
                bail!("no node `{blocker_id}`");
            }
        }
        let Some(target) = self.get_mut(node) else {
            bail!("no node `{node}`");
        };
        if target.blockers.contains(&blocker) {
            return Ok(());
        }
        target.blockers.push(blocker.clone());
        if !self.is_acyclic() {
            // revert
            if let Some(target) = self.get_mut(node) {
                target.blockers.retain(|b| b != &blocker);
            }
            bail!("adding that blocker would create a cycle");
        }
        Ok(())
    }

    pub fn remove_blocker(&mut self, node: &NodeId, blocker: &Blocker) {
        if let Some(target) = self.get_mut(node) {
            target.blockers.retain(|b| b != blocker);
        }
    }

    /// Move a node one visual row up inside its current layout column.
    pub fn move_node_up(&mut self, node: &NodeId) -> bool {
        let Some(swap_with) = self.visual_row_neighbor(node, -1) else {
            return false;
        };
        self.swap_node_order(node, &swap_with)
    }

    /// Move a node one visual row down inside its current layout column.
    pub fn move_node_down(&mut self, node: &NodeId) -> bool {
        let Some(swap_with) = self.visual_row_neighbor(node, 1) else {
            return false;
        };
        self.swap_node_order(node, &swap_with)
    }

    /// Outdent a node by replacing its single concrete blocker with that
    /// blocker's blockers. This mirrors outline editors: a child becomes a
    /// sibling of its parent.
    pub fn move_node_left(&mut self, node: &NodeId) -> Result<bool> {
        let Some(current) = self.get(node) else {
            bail!("no node `{node}`");
        };
        let [Blocker::Node(parent)] = current.blockers.as_slice() else {
            if current.blockers.is_empty() {
                return Ok(false);
            }
            bail!("can only move left from one concrete blocker");
        };
        let Some(parent_node) = self.get(parent) else {
            bail!("node `{node}` is blocked by missing node `{parent}`");
        };

        let before = self.clone();
        let parent_blockers = parent_node.blockers.clone();
        if let Some(current) = self.get_mut(node) {
            current.blockers = parent_blockers;
        }
        if let Err(error) = self.validate_rewire() {
            *self = before;
            bail!("{error}");
        }
        Ok(true)
    }

    /// Indent a node under the previous visible node in the same column.
    /// This makes the grabbed node depend on that previous sibling.
    pub fn move_node_right(&mut self, node: &NodeId) -> Result<bool> {
        let Some(parent) = self.visual_row_neighbor(node, -1) else {
            return Ok(false);
        };

        let before = self.clone();
        if let Some(current) = self.get_mut(node) {
            current.blockers = vec![Blocker::Node(parent)];
        } else {
            bail!("no node `{node}`");
        }
        if let Err(error) = self.validate_rewire() {
            *self = before;
            bail!("{error}");
        }
        Ok(true)
    }

    fn visual_row_neighbor(&self, node: &NodeId, delta: isize) -> Option<NodeId> {
        let layout = self.layout();
        let &(col, row) = layout.positions.get(node)?;
        let target_row = row.checked_add_signed(delta)?;
        self.nodes.iter().find_map(|candidate| {
            let &(candidate_col, candidate_row) = layout.positions.get(&candidate.id)?;
            (candidate_col == col && candidate_row == target_row).then(|| candidate.id.clone())
        })
    }

    fn swap_node_order(&mut self, a: &NodeId, b: &NodeId) -> bool {
        let Some(a_index) = self.nodes.iter().position(|node| &node.id == a) else {
            return false;
        };
        let Some(b_index) = self.nodes.iter().position(|node| &node.id == b) else {
            return false;
        };
        self.nodes.swap(a_index, b_index);
        true
    }

    fn validate_rewire(&self) -> Result<()> {
        if !self.blockers_exist() {
            bail!("a node references a blocker that does not exist");
        }
        if !self.is_acyclic() {
            bail!("the blocker graph contains a cycle");
        }
        self.validate_rewire_control_targets()
    }

    fn validate_rewire_control_targets(&self) -> Result<()> {
        for node in &self.nodes {
            match node.block_type {
                BlockType::Prompt => {}
                BlockType::Goto => {
                    if let Some(target) = &node.goto_target {
                        self.validate_jump_target(node, "goto_target", target)?;
                    }
                }
                BlockType::If => {
                    if let Some(target) = &node.then_target {
                        self.validate_jump_target(node, "then_target", target)?;
                    }
                    if let Some(target) = &node.else_target {
                        self.validate_jump_target(node, "else_target", target)?;
                    }
                }
                BlockType::Switch => {
                    for case in &node.switch_cases {
                        self.validate_jump_target(node, "switch_cases.target", &case.target)?;
                    }
                    if let Some(target) = &node.default_target {
                        self.validate_jump_target(node, "default_target", target)?;
                    }
                }
            }
        }
        Ok(())
    }

    pub fn add_variable(&mut self) -> usize {
        let name = self.next_variable_name();
        self.variables.push(Variable {
            name,
            kind: VariableType::Text,
            prompt: String::new(),
        });
        self.variables.len() - 1
    }

    pub fn delete_variable(&mut self, index: usize) -> Option<Variable> {
        (index < self.variables.len()).then(|| self.variables.remove(index))
    }

    pub fn cycle_variable_type(&mut self, index: usize) -> Option<VariableType> {
        let variable = self.variables.get_mut(index)?;
        variable.kind = variable.kind.next();
        Some(variable.kind)
    }

    fn next_variable_name(&self) -> String {
        for n in 1.. {
            let candidate = format!("var_{n}");
            if self
                .variables
                .iter()
                .all(|variable| variable.name != candidate)
            {
                return candidate;
            }
        }
        unreachable!("unbounded variable name search should always find a free name")
    }

    /// Delete a batch of nodes and drop them from every remaining node's blockers.
    pub fn delete_nodes(&mut self, targets: &[NodeId]) {
        let targets: HashSet<NodeId> = targets.iter().cloned().collect();
        self.nodes.retain(|n| !targets.contains(&n.id));
        for node in &mut self.nodes {
            node.blockers
                .retain(|b| b.node().is_none_or(|id| !targets.contains(id)));
        }
    }

    /// Nodes that directly or indirectly depend on `root`.
    pub fn descendants_of(&self, root: &NodeId) -> Vec<NodeId> {
        let mut seen = HashSet::new();
        let mut descendants = Vec::new();
        let mut frontier = vec![root.clone()];

        while let Some(parent) = frontier.pop() {
            for node in &self.nodes {
                if node.id != *root
                    && node.blockers.contains(&Blocker::Node(parent.clone()))
                    && seen.insert(node.id.clone())
                {
                    frontier.push(node.id.clone());
                    descendants.push(node.id.clone());
                }
            }
        }

        descendants
    }

    /// A runnable tree containing `root` and every downstream node. The selected
    /// root loses its blockers, and other nodes keep only blockers that remain in
    /// the derived tree.
    pub fn rooted_at(&self, root: &NodeId) -> Option<Tree> {
        self.get(root)?;

        let mut keep: HashSet<NodeId> = self.descendants_of(root).into_iter().collect();
        keep.insert(root.clone());

        let mut tree = self.clone();
        tree.nodes.retain(|node| keep.contains(&node.id));
        for node in &mut tree.nodes {
            if node.id == *root {
                node.blockers.clear();
            } else {
                node.blockers
                    .retain(|blocker| blocker.node().is_none_or(|id| keep.contains(id)));
            }
        }
        Some(tree)
    }

    /// Concrete upstream nodes that `node` directly or indirectly waits for.
    pub fn ancestors_of(&self, node: &NodeId) -> Vec<NodeId> {
        let mut seen = HashSet::new();
        let mut ancestors = Vec::new();
        let mut frontier = vec![node.clone()];

        while let Some(child) = frontier.pop() {
            let Some(child_node) = self.get(&child) else {
                continue;
            };
            for parent in self.effective_blockers(child_node) {
                if seen.insert(parent.clone()) {
                    frontier.push(parent.clone());
                    ancestors.push(parent);
                }
            }
        }

        ancestors
    }

    /// Concrete upstream node ids for execution/context. `all` expands to every
    /// node except this node and nodes downstream from it, so checkpoint nodes can
    /// run at the end without waiting for their own children.
    pub fn effective_blockers(&self, node: &Node) -> Vec<NodeId> {
        let mut ids: Vec<NodeId> = node
            .blockers
            .iter()
            .filter_map(Blocker::node)
            .cloned()
            .collect();

        if node.blockers.iter().any(Blocker::is_all) {
            let mut excluded: HashSet<NodeId> = self.descendants_of(&node.id).into_iter().collect();
            excluded.insert(node.id.clone());
            for candidate in &self.nodes {
                if !excluded.contains(&candidate.id) && !ids.contains(&candidate.id) {
                    ids.push(candidate.id.clone());
                }
            }
        }

        ids
    }

    /// Execution context injected into every node prompt so agents can see the
    /// whole graph, not just their local task.
    pub fn prompt_outline(&self) -> String {
        let mut outline = String::new();
        if let Some(title) = self
            .title
            .as_deref()
            .filter(|title| !title.trim().is_empty())
        {
            let _ = writeln!(outline, "tree title: {title}");
            let _ = writeln!(outline);
        }

        for (index, node) in self.nodes.iter().enumerate() {
            if index > 0 {
                outline.push('\n');
            }

            let blockers = if node.blockers.is_empty() {
                "none".to_string()
            } else {
                node.blockers
                    .iter()
                    .map(ToString::to_string)
                    .collect::<Vec<_>>()
                    .join(", ")
            };

            let _ = writeln!(outline, "<node id=\"{}\">", node.id);
            let _ = writeln!(outline, "type: {}", node.block_type.label());
            let _ = writeln!(outline, "title: {}", node.title.as_deref().unwrap_or(""));
            let _ = writeln!(outline, "blockers: {blockers}");
            if let Some(target) = &node.goto_target {
                let _ = writeln!(outline, "goto_target: {target}");
            }
            if let Some(condition) = &node.condition {
                let _ = writeln!(outline, "condition: {condition}");
            }
            if let Some(target) = &node.then_target {
                let _ = writeln!(outline, "then_target: {target}");
            }
            if let Some(target) = &node.else_target {
                let _ = writeln!(outline, "else_target: {target}");
            }
            if let Some(switch_ref) = &node.switch_ref {
                let _ = writeln!(outline, "switch: {switch_ref}");
            }
            for case in &node.switch_cases {
                let _ = writeln!(
                    outline,
                    "case {} -> {}",
                    value_label(&case.value),
                    case.target
                );
            }
            if let Some(target) = &node.default_target {
                let _ = writeln!(outline, "default_target: {target}");
            }
            let _ = writeln!(outline, "prompt:");
            outline.push_str(node.prompt.trim_end());
            outline.push('\n');
            let _ = writeln!(outline, "</node>");
        }

        outline.trim_end().to_string()
    }

    // --- layout (left-to-right layered DAG) --------------------------------

    /// Column/row coordinates so each node sits to the right of its rightmost
    /// blocker. Rows are packed greedily per column in insertion order.
    pub fn layout(&self) -> GraphLayout {
        let mut columns: HashMap<NodeId, usize> = HashMap::new();
        for node in &self.nodes {
            let _ = self.column_of(&node.id, &mut columns, &mut Vec::new());
        }

        let mut per_column_rows: HashMap<usize, usize> = HashMap::new();
        let mut positions: HashMap<NodeId, (usize, usize)> = HashMap::new();
        for node in &self.nodes {
            let col = *columns.get(&node.id).unwrap_or(&0);
            let row = *per_column_rows.get(&col).unwrap_or(&0);
            positions.insert(node.id.clone(), (col, row));
            per_column_rows.insert(col, row + 1);
        }

        let cols = positions.values().map(|(c, _)| *c + 1).max().unwrap_or(0);
        GraphLayout { positions, cols }
    }

    fn column_of(
        &self,
        id: &NodeId,
        memo: &mut HashMap<NodeId, usize>,
        stack: &mut Vec<NodeId>,
    ) -> usize {
        if let Some(col) = memo.get(id) {
            return *col;
        }
        if stack.contains(id) {
            return 0; // defensive: only possible if the DAG guard was bypassed
        }
        stack.push(id.clone());
        let col = match self.get(id) {
            Some(node) if !node.blockers.is_empty() => {
                self.effective_blockers(node)
                    .iter()
                    .map(|b| self.column_of(b, memo, stack))
                    .max()
                    .unwrap_or(0)
                    + 1
            }
            _ => 0,
        };
        stack.pop();
        memo.insert(id.clone(), col);
        col
    }

    // --- persistence -------------------------------------------------------

    /// Load a tree from TOML, resolving title-based blocker references to ids and
    /// validating the graph.
    pub fn from_toml(text: &str) -> Result<Tree> {
        let mut tree: Tree = toml::from_str(text).context("invalid tree TOML")?;
        tree.normalize_references()?;
        tree.validate()?;
        Ok(tree)
    }

    pub fn to_toml(&self) -> Result<String> {
        toml::to_string_pretty(self).context("failed to serialize tree")
    }

    /// Node references may be written as ids or exact titles; rewrite titles to
    /// ids. Every referenced key is resolved up front through [`Tree::resolve`]
    /// (the single home for the id-or-title rule), then each field is rewritten in
    /// one mutable pass.
    fn normalize_references(&mut self) -> Result<()> {
        let resolved: HashMap<String, NodeId> = self
            .nodes
            .iter()
            .flat_map(|node| {
                let blockers = node.blockers.iter().filter_map(Blocker::node).cloned();
                let targets = [
                    node.goto_target.clone(),
                    node.then_target.clone(),
                    node.else_target.clone(),
                    node.default_target.clone(),
                ]
                .into_iter()
                .flatten();
                let cases = node.switch_cases.iter().map(|case| case.target.clone());
                blockers.chain(targets).chain(cases)
            })
            .filter_map(|reference| {
                self.resolve(reference.as_str())
                    .map(|id| (reference.0.trim().to_string(), id))
            })
            .collect();

        let resolve = |reference: &NodeId| -> NodeId {
            resolved
                .get(reference.0.trim())
                .cloned()
                .unwrap_or_else(|| reference.clone())
        };

        for node in &mut self.nodes {
            for blocker in &mut node.blockers {
                if let Blocker::Node(id) = blocker {
                    *id = resolve(id);
                }
            }
            for target in [
                &mut node.goto_target,
                &mut node.then_target,
                &mut node.else_target,
                &mut node.default_target,
            ]
            .into_iter()
            .flatten()
            {
                *target = resolve(target);
            }
            for case in &mut node.switch_cases {
                case.target = resolve(&case.target);
            }
        }
        Ok(())
    }
}

fn has_goto_fields(node: &Node) -> bool {
    node.goto_target.is_some()
}

fn has_if_fields(node: &Node) -> bool {
    node.condition.is_some() || node.then_target.is_some() || node.else_target.is_some()
}

fn has_switch_fields(node: &Node) -> bool {
    node.switch_ref.is_some() || !node.switch_cases.is_empty() || node.default_target.is_some()
}

/// Whether `node` carries control fields owned by a block type other than its own
/// (e.g. a `goto_target` on an `if` node). Each block type owns exactly its group.
fn has_foreign_control_fields(node: &Node) -> bool {
    [
        (BlockType::Goto, has_goto_fields(node)),
        (BlockType::If, has_if_fields(node)),
        (BlockType::Switch, has_switch_fields(node)),
    ]
    .into_iter()
    .any(|(owner, present)| present && owner != node.block_type)
}

fn value_label(value: &Value) -> String {
    match value {
        Value::String(text) => format!("{text:?}"),
        _ => serde_json::to_string(value).unwrap_or_else(|_| value.to_string()),
    }
}

pub fn variable_ref_name(reference: &str) -> Option<&str> {
    let reference = reference.trim();
    let name = reference.strip_prefix('%')?;
    if is_variable_name(name) {
        Some(name)
    } else {
        None
    }
}

pub fn is_variable_name(name: &str) -> bool {
    let mut chars = name.chars();
    match chars.next() {
        Some(ch) if ch.is_ascii_alphabetic() || ch == '_' => {}
        _ => return false,
    }
    chars.all(|ch| ch.is_ascii_alphanumeric() || ch == '_')
}

/// Result of [`Tree::layout`]: each node's (column, row).
#[derive(Debug, Clone)]
pub struct GraphLayout {
    pub positions: HashMap<NodeId, (usize, usize)>,
    pub cols: usize,
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tree_with(ids_and_blockers: &[(&str, &[&str])]) -> Tree {
        let mut tree = Tree::default();
        for (id, blockers) in ids_and_blockers {
            tree.nodes.push(Node::new(
                NodeId::from(*id),
                blockers
                    .iter()
                    .map(|b| Blocker::Node(NodeId::from(*b)))
                    .collect(),
            ));
        }
        tree
    }

    #[test]
    fn next_id_picks_smallest_free_number() {
        let tree = tree_with(&[("1", &[]), ("3", &[])]);
        assert_eq!(tree.next_id(), NodeId::from("2"));
    }

    #[test]
    fn add_parent_reparents_selected() {
        // 2 is blocked by 1; add_parent(2) inserts N between 1 and 2.
        let mut tree = tree_with(&[("1", &[]), ("2", &["1"])]);
        let n = tree.add_parent(&NodeId::from("2")).unwrap();
        assert_eq!(
            tree.get(&n).unwrap().blockers,
            vec![Blocker::Node(NodeId::from("1"))]
        );
        assert_eq!(
            tree.get(&NodeId::from("2")).unwrap().blockers,
            vec![Blocker::Node(n)]
        );
    }

    #[test]
    fn add_blocker_rejects_cycles() {
        let mut tree = tree_with(&[("1", &[]), ("2", &["1"])]);
        // 1 blocked by 2 would close the loop.
        assert!(
            tree.add_blocker(&NodeId::from("1"), Blocker::Node(NodeId::from("2")))
                .is_err()
        );
        assert!(tree.get(&NodeId::from("1")).unwrap().blockers.is_empty());
    }

    #[test]
    fn delete_nodes_drop_targets_from_blockers() {
        let mut tree = tree_with(&[("1", &[]), ("2", &["1"]), ("3", &["1", "2"])]);
        tree.delete_nodes(&[NodeId::from("2")]);
        assert!(tree.get(&NodeId::from("2")).is_none());
        assert_eq!(
            tree.get(&NodeId::from("3")).unwrap().blockers,
            vec![Blocker::Node(NodeId::from("1"))]
        );
    }

    #[test]
    fn all_blocker_round_trips_from_toml() {
        let tree = Tree::from_toml(
            r#"
            [[nodes]]
            id = "1"
            prompt = "a"

            [[nodes]]
            id = "2"
            prompt = "checkpoint"
            blockers = ["all"]
            "#,
        )
        .unwrap();
        assert_eq!(tree.nodes[1].blockers, vec![Blocker::All]);
        assert!(tree.to_toml().unwrap().contains("\"all\""));
    }

    #[test]
    fn agent_configs_round_trip_from_toml() {
        let tree = Tree::from_toml(
            r#"
            [agents.codex]
            model = "gpt-5.4"
            effort = "xhigh"

            [agents.cursor]
            model = "gpt-5"

            [agents.claude]
            model = "opus"
            effort = "high"
            fallback_models = ["sonnet", "haiku"]

            [[nodes]]
            id = "1"
            prompt = "a"
            "#,
        )
        .unwrap();
        assert_eq!(tree.agent_configs.codex.model.as_deref(), Some("gpt-5.4"));
        assert_eq!(tree.agent_configs.codex.effort.as_deref(), Some("xhigh"));
        assert_eq!(tree.agent_configs.cursor.model.as_deref(), Some("gpt-5"));
        assert_eq!(tree.agent_configs.claude.model.as_deref(), Some("opus"));
        assert_eq!(
            tree.agent_configs.claude.fallback_models,
            vec!["sonnet".to_string(), "haiku".to_string()]
        );

        let toml = tree.to_toml().unwrap();
        assert!(toml.contains("[agents.codex]"));
        assert!(toml.contains("fallback_models"));
        assert!(toml.contains("\"sonnet\""));
        assert!(toml.contains("\"haiku\""));
    }

    #[test]
    fn all_blocker_expands_to_non_downstream_nodes() {
        let mut tree = tree_with(&[("1", &[]), ("2", &[]), ("3", &[]), ("4", &["3"])]);
        tree.get_mut(&NodeId::from("3")).unwrap().blockers = vec![Blocker::All];
        assert_eq!(
            tree.effective_blockers(tree.get(&NodeId::from("3")).unwrap()),
            vec![NodeId::from("1"), NodeId::from("2")]
        );
    }

    #[test]
    fn prompt_outline_includes_each_node_title_prompt_and_blockers() {
        let mut tree = tree_with(&[("1", &[]), ("2", &["1"])]);
        tree.title = Some("release".to_string());
        tree.get_mut(&NodeId::from("1")).unwrap().title = Some("contracts".to_string());
        tree.get_mut(&NodeId::from("1")).unwrap().prompt = "Define the shared API.".to_string();
        tree.get_mut(&NodeId::from("2")).unwrap().prompt = "Implement the UI.".to_string();

        assert_eq!(
            tree.prompt_outline(),
            "tree title: release\n\n\
             <node id=\"1\">\n\
             type: prompt\n\
             title: contracts\n\
             blockers: none\n\
             prompt:\n\
             Define the shared API.\n\
             </node>\n\
             \n\
             <node id=\"2\">\n\
             type: prompt\n\
             title: \n\
             blockers: 1\n\
             prompt:\n\
             Implement the UI.\n\
             </node>"
        );
    }

    #[test]
    fn goto_block_round_trips_and_targets_titles() {
        let tree = Tree::from_toml(
            r#"
            [[nodes]]
            id = "1"
            title = "loop start"
            prompt = "start"

            [[nodes]]
            id = "2"
            type = "goto"
            blockers = ["1"]
            goto_target = "loop start"
            "#,
        )
        .unwrap();

        let goto = tree.get(&NodeId::from("2")).unwrap();
        assert_eq!(goto.block_type, BlockType::Goto);
        assert_eq!(goto.goto_target, Some(NodeId::from("1")));
        let toml = tree.to_toml().unwrap();
        assert!(toml.contains("type = \"goto\""));
        assert!(toml.contains("goto_target = \"1\""));
    }

    #[test]
    fn goto_target_must_be_upstream() {
        let tree = Tree::from_toml(
            r#"
            [[nodes]]
            id = "1"
            prompt = "start"

            [[nodes]]
            id = "2"
            type = "goto"
            goto_target = "1"
            "#,
        );

        assert!(tree.unwrap_err().to_string().contains("upstream blockers"));
    }

    #[test]
    fn if_block_round_trips_and_validates_variable_ref() {
        let tree = Tree::from_toml(
            r#"
            [[variables]]
            name = "should_loop"
            type = "boolean"
            prompt = "Whether to loop."

            [[nodes]]
            id = "1"
            title = "loop start"
            prompt = "start"

            [[nodes]]
            id = "2"
            type = "if"
            blockers = ["1"]
            condition = "%should_loop"
            then_target = "loop start"
            "#,
        )
        .unwrap();

        let if_node = tree.get(&NodeId::from("2")).unwrap();
        assert_eq!(if_node.block_type, BlockType::If);
        assert_eq!(if_node.condition.as_deref(), Some("%should_loop"));
        assert_eq!(if_node.then_target, Some(NodeId::from("1")));
        let toml = tree.to_toml().unwrap();
        assert!(toml.contains("type = \"if\""));
        assert!(toml.contains("condition = \"%should_loop\""));
        assert!(toml.contains("then_target = \"1\""));
    }

    #[test]
    fn switch_block_round_trips_typed_cases() {
        let tree = Tree::from_toml(
            r#"
            [[variables]]
            name = "decision"
            type = "text"
            prompt = "Return retry or done."

            [[nodes]]
            id = "1"
            title = "loop start"
            prompt = "start"

            [[nodes]]
            id = "2"
            type = "switch"
            blockers = ["1"]
            switch = "%decision"

            [[nodes.switch_cases]]
            value = "retry"
            target = "loop start"
            "#,
        )
        .unwrap();

        let switch = tree.get(&NodeId::from("2")).unwrap();
        assert_eq!(switch.block_type, BlockType::Switch);
        assert_eq!(switch.switch_ref.as_deref(), Some("%decision"));
        assert_eq!(switch.switch_cases.len(), 1);
        assert_eq!(switch.switch_cases[0].value, serde_json::json!("retry"));
        assert_eq!(switch.switch_cases[0].target, NodeId::from("1"));
        let toml = tree.to_toml().unwrap();
        assert!(toml.contains("type = \"switch\""));
        assert!(toml.contains("switch = \"%decision\""));
        assert!(toml.contains("[[nodes.switch_cases]]"));
    }

    #[test]
    fn if_condition_must_reference_boolean_variable() {
        let error = Tree::from_toml(
            r#"
            [[variables]]
            name = "num_features"
            type = "integer"
            prompt = "Count features."

            [[nodes]]
            id = "1"
            prompt = "start"

            [[nodes]]
            id = "2"
            type = "if"
            blockers = ["1"]
            condition = "%num_features"
            then_target = "1"
            "#,
        )
        .unwrap_err()
        .to_string();

        assert!(error.contains("expected boolean"));
    }

    #[test]
    fn prompt_node_with_control_fields_is_rejected() {
        // The flat Node model lets a prompt node carry a goto_target in TOML;
        // validation, not the type system, must reject it.
        let error = Tree::from_toml(
            r#"
            [[nodes]]
            id = "1"
            prompt = "start"
            goto_target = "1"
            "#,
        )
        .unwrap_err()
        .to_string();

        assert!(error.contains("another block type"));
    }

    #[test]
    fn control_node_with_foreign_fields_is_rejected() {
        // An `if` node carrying a `goto_target` (a goto field) is mistyped data.
        let error = Tree::from_toml(
            r#"
            [[nodes]]
            id = "1"
            prompt = "start"

            [[nodes]]
            id = "2"
            type = "if"
            blockers = ["1"]
            condition = "%flag"
            then_target = "1"
            goto_target = "1"
            "#,
        )
        .unwrap_err()
        .to_string();

        assert!(error.contains("another block type"));
    }

    #[test]
    fn descendants_follow_blocker_edges_recursively() {
        let tree = tree_with(&[
            ("1", &[]),
            ("2", &["1"]),
            ("3", &["1"]),
            ("4", &["2", "3"]),
            ("5", &["4"]),
        ]);
        assert_eq!(
            tree.descendants_of(&NodeId::from("1")),
            vec![
                NodeId::from("2"),
                NodeId::from("3"),
                NodeId::from("4"),
                NodeId::from("5")
            ]
        );
    }

    #[test]
    fn rooted_at_keeps_downstream_nodes_and_drops_external_blockers() {
        let tree = tree_with(&[("1", &[]), ("2", &["1"]), ("3", &["1"]), ("4", &["2", "3"])]);

        let rooted = tree.rooted_at(&NodeId::from("2")).unwrap();

        assert_eq!(
            rooted
                .nodes
                .iter()
                .map(|node| node.id.clone())
                .collect::<Vec<_>>(),
            vec![NodeId::from("2"), NodeId::from("4")]
        );
        assert!(rooted.get(&NodeId::from("2")).unwrap().blockers.is_empty());
        assert_eq!(
            rooted.get(&NodeId::from("4")).unwrap().blockers,
            vec![Blocker::Node(NodeId::from("2"))]
        );
    }

    #[test]
    fn layout_places_join_right_of_blockers() {
        // 1 -> {2,3} -> 4(join)
        let tree = tree_with(&[("1", &[]), ("2", &["1"]), ("3", &["1"]), ("4", &["2", "3"])]);
        let layout = tree.layout();
        let col = |id: &str| layout.positions[&NodeId::from(id)].0;
        assert_eq!(col("1"), 0);
        assert_eq!(col("2"), 1);
        assert_eq!(col("3"), 1);
        assert_eq!(col("4"), 2);
    }

    #[test]
    fn move_node_up_down_reorders_visual_rows_in_same_column() {
        let mut tree = tree_with(&[("1", &[]), ("2", &["1"]), ("3", &["1"])]);

        assert!(tree.move_node_down(&NodeId::from("2")));
        let layout = tree.layout();
        assert_eq!(layout.positions[&NodeId::from("3")], (1, 0));
        assert_eq!(layout.positions[&NodeId::from("2")], (1, 1));

        assert!(tree.move_node_up(&NodeId::from("2")));
        let layout = tree.layout();
        assert_eq!(layout.positions[&NodeId::from("2")], (1, 0));
        assert_eq!(layout.positions[&NodeId::from("3")], (1, 1));
    }

    #[test]
    fn move_node_right_indents_under_previous_visual_sibling() {
        let mut tree = tree_with(&[("1", &[]), ("2", &[])]);

        assert!(tree.move_node_right(&NodeId::from("2")).unwrap());

        assert_eq!(
            tree.get(&NodeId::from("2")).unwrap().blockers,
            vec![Blocker::Node(NodeId::from("1"))]
        );
        assert_eq!(tree.layout().positions[&NodeId::from("2")].0, 1);
    }

    #[test]
    fn move_node_left_outdents_to_parent_blockers() {
        let mut tree = tree_with(&[("1", &[]), ("2", &["1"]), ("3", &["2"])]);

        assert!(tree.move_node_left(&NodeId::from("3")).unwrap());

        assert_eq!(
            tree.get(&NodeId::from("3")).unwrap().blockers,
            vec![Blocker::Node(NodeId::from("1"))]
        );
        assert_eq!(tree.layout().positions[&NodeId::from("3")].0, 1);
    }

    #[test]
    fn move_node_left_rejects_control_target_that_stops_being_upstream() {
        let mut tree = Tree::from_toml(
            r#"
            [[variables]]
            name = "should_loop"
            type = "boolean"
            prompt = "Whether to loop."

            [[nodes]]
            id = "1"
            prompt = "start"

            [[nodes]]
            id = "2"
            type = "if"
            blockers = ["1"]
            condition = "%should_loop"
            then_target = "1"
            "#,
        )
        .unwrap();

        let error = tree.move_node_left(&NodeId::from("2")).unwrap_err();

        assert!(error.to_string().contains("upstream blockers"));
        assert_eq!(
            tree.get(&NodeId::from("2")).unwrap().blockers,
            vec![Blocker::Node(NodeId::from("1"))]
        );
    }

    #[test]
    fn resolve_by_id_then_title() {
        let mut tree = tree_with(&[("1", &[])]);
        tree.get_mut(&NodeId::from("1")).unwrap().title = Some("contracts".into());
        assert_eq!(tree.resolve("1"), Some(NodeId::from("1")));
        assert_eq!(tree.resolve("contracts"), Some(NodeId::from("1")));
        assert_eq!(tree.resolve("nope"), None);
    }

    #[test]
    fn variables_round_trip_from_toml() {
        let tree = Tree::from_toml(
            r#"
            [[variables]]
            name = "num_features"
            type = "integer"
            prompt = "Count the number of implemented features."

            [[nodes]]
            id = "1"
            prompt = "Inspect the project."
            "#,
        )
        .unwrap();

        assert_eq!(tree.variables.len(), 1);
        assert_eq!(tree.variables[0].name, "num_features");
        assert_eq!(tree.variables[0].kind, VariableType::Integer);
        assert!(tree.to_toml().unwrap().contains("[[variables]]"));
    }

    #[test]
    fn variable_names_must_be_identifier_safe() {
        let error = Tree::from_toml(
            r#"
            [[variables]]
            name = "num-features"
            type = "integer"
            prompt = "Count features."

            [[nodes]]
            id = "1"
            prompt = "Inspect."
            "#,
        )
        .unwrap_err()
        .to_string();

        assert!(error.contains("invalid variable name"));
    }

    #[test]
    fn variable_names_must_be_unique() {
        let error = Tree::from_toml(
            r#"
            [[variables]]
            name = "feature_count"
            type = "integer"
            prompt = "Count features."

            [[variables]]
            name = "feature_count"
            type = "integer"
            prompt = "Count features again."

            [[nodes]]
            id = "1"
            prompt = "Inspect."
            "#,
        )
        .unwrap_err()
        .to_string();

        assert!(error.contains("duplicate variable"));
    }

    #[test]
    fn example_tree_round_trips() {
        let tree = Tree::from_toml(include_str!("../examples/tree.toml")).unwrap();
        assert_eq!(tree.nodes.len(), 4);
        assert_eq!(tree.get(&NodeId::from("4")).unwrap().blockers.len(), 2);
        // The join sits in the rightmost column.
        let layout = tree.layout();
        assert_eq!(layout.positions[&NodeId::from("4")].0, 2);
        // And it survives a serialize/parse round trip.
        let reparsed = Tree::from_toml(&tree.to_toml().unwrap()).unwrap();
        assert_eq!(reparsed.nodes.len(), 4);
    }
}
