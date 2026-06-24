//! The claude backend: `claude -p <prompt> --output-format stream-json --verbose`.
//! Resume via `--resume <session_id>`. Uses the shared stream-json parser.
//!
//! NOTE: permission mapping and event shapes should be verified against the live
//! `claude` CLI; structured planning is not wired (falls back to Unsupported).

use anyhow::Result;

use super::streamjson::run_engage;
use super::{Agent, AgentOutcome, AgentRequest, Conversation, EventSink};
use crate::tree::SandboxMode;

pub struct ClaudeAgent;

#[async_trait::async_trait]
impl Agent for ClaudeAgent {
    fn name(&self) -> &'static str {
        "claude"
    }

    fn supports_resume(&self) -> bool {
        true
    }

    fn supports_plan(&self) -> bool {
        false
    }

    async fn engage(&self, req: AgentRequest, sink: EventSink) -> Result<AgentOutcome> {
        let mut args = vec![
            "-p".to_string(),
            req.prompt.clone(),
            "--output-format".to_string(),
            "stream-json".to_string(),
            "--verbose".to_string(),
        ];
        match req.sandbox {
            SandboxMode::ReadOnly => {
                args.push("--permission-mode".to_string());
                args.push("plan".to_string());
            }
            SandboxMode::WorkspaceWrite => {
                args.push("--permission-mode".to_string());
                args.push("acceptEdits".to_string());
            }
            SandboxMode::DangerFullAccess => {
                args.push("--dangerously-skip-permissions".to_string());
            }
        }
        if let Conversation::Resume(id) = &req.conversation {
            args.push("--resume".to_string());
            args.push(id.0.clone());
        }
        run_engage("claude", args, &req.cwd, &sink).await
    }
}
