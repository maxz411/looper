//! The cursor-agent backend: `cursor-agent -p <prompt> --output-format stream-json`.
//! Resume via `--resume <id>`. Uses the shared stream-json parser.
//!
//! NOTE: cursor-agent's exact event shapes and resume flag should be verified
//! against the live CLI; structured planning is not wired.

use anyhow::Result;

use super::streamjson::run_engage;
use super::{Agent, AgentOutcome, AgentRequest, Conversation, EventSink};
use crate::tree::CursorConfig;

pub struct CursorAgent {
    options: CursorConfig,
}

impl CursorAgent {
    pub fn new(options: CursorConfig) -> Self {
        CursorAgent { options }
    }
}

#[async_trait::async_trait]
impl Agent for CursorAgent {
    fn name(&self) -> &'static str {
        "cursor"
    }

    fn supports_resume(&self) -> bool {
        true
    }

    fn supports_plan(&self) -> bool {
        false
    }

    async fn engage(&self, req: AgentRequest, sink: EventSink) -> Result<AgentOutcome> {
        let mut args = args_for(&req, &self.options);
        if let Conversation::Resume(id) = &req.conversation {
            args.push("--resume".to_string());
            args.push(id.0.clone());
        }
        run_engage("cursor-agent", args, &req.cwd, &sink).await
    }
}

fn args_for(req: &AgentRequest, options: &CursorConfig) -> Vec<String> {
    let mut args = Vec::new();
    if let Some(model) = &options.model {
        args.push("--model".to_string());
        args.push(model.clone());
    }
    args.extend([
        "-p".to_string(),
        req.prompt.clone(),
        "--output-format".to_string(),
        "stream-json".to_string(),
    ]);
    args
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use super::args_for;
    use crate::agent::{AgentRequest, Conversation};
    use crate::tree::{CursorConfig, SandboxMode};

    #[test]
    fn args_include_cursor_model() {
        let args = args_for(
            &AgentRequest {
                cwd: PathBuf::from("/repo"),
                sandbox: SandboxMode::WorkspaceWrite,
                conversation: Conversation::New,
                prompt: "fix".to_string(),
            },
            &CursorConfig {
                model: Some("gpt-5".to_string()),
            },
        );

        assert!(args.windows(2).any(|pair| pair == ["--model", "gpt-5"]));
        assert!(args.windows(2).any(|pair| pair == ["-p", "fix"]));
    }
}
