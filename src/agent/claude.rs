//! The claude backend: `claude -p <prompt> --output-format stream-json --verbose`.
//! Resume via `--resume <session_id>`. Uses the shared stream-json parser.
//!
//! NOTE: permission mapping and event shapes should be verified against the live
//! `claude` CLI; structured planning is not wired (falls back to Unsupported).

use anyhow::Result;

use super::streamjson::run_engage;
use super::{Agent, AgentOutcome, AgentRequest, Conversation, EventSink};
use crate::tree::{ClaudeConfig, SandboxMode};

pub struct ClaudeAgent {
    options: ClaudeConfig,
}

impl ClaudeAgent {
    pub fn new(options: ClaudeConfig) -> Self {
        ClaudeAgent { options }
    }
}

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
        let mut args = args_for(&req, &self.options);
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

fn args_for(req: &AgentRequest, options: &ClaudeConfig) -> Vec<String> {
    let mut args = Vec::new();
    if let Some(model) = &options.model {
        args.push("--model".to_string());
        args.push(model.clone());
    }
    if let Some(effort) = &options.effort {
        args.push("--effort".to_string());
        args.push(effort.clone());
    }
    if !options.fallback_models.is_empty() {
        args.push("--fallback-model".to_string());
        args.push(options.fallback_models.join(","));
    }
    args.extend([
        "-p".to_string(),
        req.prompt.clone(),
        "--output-format".to_string(),
        "stream-json".to_string(),
        "--verbose".to_string(),
    ]);
    args
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use super::args_for;
    use crate::agent::{AgentRequest, Conversation};
    use crate::tree::{ClaudeConfig, SandboxMode};

    #[test]
    fn args_include_model_effort_and_fallback_chain() {
        let args = args_for(
            &AgentRequest {
                cwd: PathBuf::from("/repo"),
                sandbox: SandboxMode::ReadOnly,
                conversation: Conversation::New,
                prompt: "review".to_string(),
            },
            &ClaudeConfig {
                model: Some("opus".to_string()),
                effort: Some("xhigh".to_string()),
                fallback_models: vec!["sonnet".to_string(), "haiku".to_string()],
            },
        );

        assert!(args.windows(2).any(|pair| pair == ["--model", "opus"]));
        assert!(args.windows(2).any(|pair| pair == ["--effort", "xhigh"]));
        assert!(
            args.windows(2)
                .any(|pair| pair == ["--fallback-model", "sonnet,haiku"])
        );
        assert!(args.windows(2).any(|pair| pair == ["-p", "review"]));
    }
}
