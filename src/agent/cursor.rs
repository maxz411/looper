//! The cursor-agent backend: `cursor-agent -p <prompt> --output-format stream-json`.
//! Resume via `--resume <id>`. Uses the shared stream-json parser.
//!
//! NOTE: cursor-agent's exact event shapes and resume flag should be verified
//! against the live CLI; structured planning is not wired.

use anyhow::Result;

use super::streamjson::run_engage;
use super::{Agent, AgentOutcome, AgentRequest, Conversation, EventSink};

pub struct CursorAgent;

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
        let mut args = vec![
            "-p".to_string(),
            req.prompt.clone(),
            "--output-format".to_string(),
            "stream-json".to_string(),
        ];
        if let Conversation::Resume(id) = &req.conversation {
            args.push("--resume".to_string());
            args.push(id.0.clone());
        }
        run_engage("cursor-agent", args, &req.cwd, &sink).await
    }
}
