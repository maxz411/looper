//! The swappable agent layer.
//!
//! One trait, three implementations (codex, cursor-agent, claude). The runner only
//! ever sees `dyn Agent`, so adding or swapping a backend never touches the engine.

pub mod claude;
pub mod codex;
pub mod compact;
pub mod cursor;
pub mod process;
pub mod streamjson;
pub mod structured;

use std::path::PathBuf;
use std::sync::Arc;

use anyhow::Result;
use serde::{Deserialize, Serialize};
use tokio::sync::mpsc;

use crate::tree::{AgentConfigs, AgentKind, SandboxMode};

/// An opaque conversation/session id handed back by an agent and used to resume.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct SessionId(pub String);

impl std::fmt::Display for SessionId {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

/// Token accounting reported by an agent, used to compute context usage.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct TokenUsage {
    pub input: u64,
    pub output: u64,
    pub total: u64,
}

impl TokenUsage {
    /// Percentage of the model's context window currently in use (0..=100).
    pub fn context_pct(self, window: u32) -> Option<u8> {
        if window == 0 {
            return None;
        }
        let used = if self.total > 0 {
            self.total
        } else {
            self.input + self.output
        };
        Some(((used.saturating_mul(100)) / window as u64).min(100) as u8)
    }
}

/// Whether to start fresh or resume an existing conversation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Conversation {
    New,
    Resume(SessionId),
}

/// Everything an agent needs to perform one engagement.
#[derive(Debug, Clone)]
pub struct AgentRequest {
    pub cwd: PathBuf,
    pub sandbox: SandboxMode,
    pub conversation: Conversation,
    pub prompt: String,
}

/// A single-shot, read-only request: a prompt in, one text answer out. Used for
/// prompt compaction, where we want the model's reply with no tools or streaming.
#[derive(Debug, Clone)]
pub struct ResponseRequest {
    pub cwd: PathBuf,
    pub prompt: String,
}

/// A planning request: a prompt plus a JSON Schema describing the expected output.
#[derive(Debug, Clone)]
pub struct PlanRequest {
    pub cwd: PathBuf,
    pub sandbox: SandboxMode,
    pub prompt: String,
    pub schema: serde_json::Value,
}

/// A todo/plan checklist item streamed by the agent.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TodoItem {
    pub text: String,
    pub completed: bool,
}

/// Normalized, agent-agnostic stream events surfaced to the TUI.
#[derive(Debug, Clone)]
pub enum AgentEvent {
    SessionStarted(SessionId),
    Assistant(String),
    Activity(String),
    Todos(Vec<TodoItem>),
    SystemMsg(String),
    Error(String),
}

/// Where streamed events are delivered. Unbounded so parsers can stay synchronous.
pub type EventSink = mpsc::UnboundedSender<AgentEvent>;

/// The result of one engagement.
#[derive(Debug, Clone, Default)]
pub struct AgentOutcome {
    pub session_id: Option<SessionId>,
    pub final_message: String,
    pub usage: Option<TokenUsage>,
    pub failed: bool,
}

#[derive(Debug, thiserror::Error)]
pub enum AgentError {
    #[error("this agent does not support structured planning")]
    Unsupported,
}

/// The one interface the rest of the app depends on.
#[async_trait::async_trait]
pub trait Agent: Send + Sync {
    fn name(&self) -> &'static str;

    /// Whether the backend can resume a prior conversation (gates Share/Auto).
    fn supports_resume(&self) -> bool;

    /// Whether the backend can emit JSON-schema-constrained output (gates planning).
    fn supports_plan(&self) -> bool;

    /// Engage the agent, streaming events into `sink`, resolving to an outcome.
    async fn engage(&self, req: AgentRequest, sink: EventSink) -> Result<AgentOutcome>;

    /// Produce structured JSON matching `req.schema`. Default: unsupported.
    async fn plan(&self, _req: PlanRequest) -> Result<serde_json::Value> {
        Err(AgentError::Unsupported.into())
    }

    /// Single-shot text completion: engage once, read-only, and return the final
    /// message. No events reach the caller. Backends with a cheaper ephemeral
    /// mode (e.g. codex) override this; the default reuses [`Agent::engage`].
    async fn respond(&self, req: ResponseRequest) -> Result<String> {
        let (tx, _rx) = mpsc::unbounded_channel();
        let outcome = self
            .engage(
                AgentRequest {
                    cwd: req.cwd,
                    sandbox: SandboxMode::ReadOnly,
                    conversation: Conversation::New,
                    prompt: req.prompt,
                },
                tx,
            )
            .await?;
        Ok(outcome.final_message)
    }
}

/// Construct the agent backing a given [`AgentKind`].
pub fn build_agent(kind: AgentKind, configs: &AgentConfigs) -> Arc<dyn Agent> {
    match kind {
        AgentKind::Codex => Arc::new(codex::CodexAgent::new(configs.codex.clone())),
        AgentKind::Cursor => Arc::new(cursor::CursorAgent::new(configs.cursor.clone())),
        AgentKind::Claude => Arc::new(claude::ClaudeAgent::new(configs.claude.clone())),
    }
}
