//! Agent-backed prompt compaction.
//!
//! [`compact`] shrinks oversized text — an upstream node's output handed to a
//! downstream node — down to a character budget by asking the agent for a
//! single-shot summary. It is lossless and free when the text already fits: no
//! agent call happens. As a safety net the reply is hard-truncated so the budget
//! is never exceeded even if the model overshoots.
//!
//! This is for context *injected into other nodes*, where meaning must survive
//! shrinking. Cheap UI previews deliberately use deterministic `tui::graph`
//! truncation rather than this path — an LLM call per redraw would be wrong.

use std::path::PathBuf;

use anyhow::Result;

use super::process::truncate_chars;
use super::{Agent, ResponseRequest};

/// A request to compact `text` to at most `max_chars` characters.
#[derive(Debug, Clone)]
pub struct CompactRequest {
    pub cwd: PathBuf,
    pub text: String,
    pub max_chars: usize,
}

/// Compact `text` to within `max_chars`. Returns it unchanged when it already
/// fits (no agent call). Otherwise asks the agent for one response and caps the
/// reply so the budget always holds.
pub async fn compact(agent: &dyn Agent, req: CompactRequest) -> Result<String> {
    if req.text.trim().is_empty() || req.text.chars().count() <= req.max_chars {
        return Ok(req.text);
    }

    let prompt = compaction_prompt(&req.text, req.max_chars);
    let reply = agent
        .respond(ResponseRequest {
            cwd: req.cwd,
            prompt,
        })
        .await?;

    let reply = reply.trim();
    let chosen = if reply.is_empty() { &req.text } else { reply };
    Ok(truncate_chars(chosen, req.max_chars))
}

fn compaction_prompt(text: &str, max_chars: usize) -> String {
    format!(
        "Compress the text below into a dense brief another agent can build on, \
         preserving concrete facts, names, decisions, file paths, and interfaces. \
         Keep the result under {max_chars} characters. \
         Output ONLY the compressed text, with no preamble or commentary.\n\n\
         ----- BEGIN TEXT -----\n{text}\n----- END TEXT -----"
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::{AgentOutcome, AgentRequest, EventSink};

    /// An agent whose `respond` returns a canned reply; `engage` must never run.
    struct FixedAgent {
        reply: String,
    }

    #[async_trait::async_trait]
    impl Agent for FixedAgent {
        fn name(&self) -> &'static str {
            "fixed"
        }
        fn supports_resume(&self) -> bool {
            false
        }
        fn supports_plan(&self) -> bool {
            false
        }
        async fn engage(&self, _req: AgentRequest, _sink: EventSink) -> Result<AgentOutcome> {
            unreachable!("compaction must go through respond, not engage")
        }
        async fn respond(&self, _req: ResponseRequest) -> Result<String> {
            Ok(self.reply.clone())
        }
    }

    fn request(text: &str, max: usize) -> CompactRequest {
        CompactRequest {
            cwd: PathBuf::from("."),
            text: text.to_string(),
            max_chars: max,
        }
    }

    #[tokio::test]
    async fn passes_through_without_calling_the_agent_when_already_small() {
        // `reply` would be wrong; it must not be used because the text already fits.
        let agent = FixedAgent {
            reply: "WRONG".into(),
        };
        let out = compact(&agent, request("short text", 100)).await.unwrap();
        assert_eq!(out, "short text");
    }

    #[tokio::test]
    async fn caps_an_overflowing_reply_to_the_budget() {
        let agent = FixedAgent {
            reply: "x".repeat(50),
        };
        let out = compact(&agent, request(&"y".repeat(200), 10))
            .await
            .unwrap();
        assert_eq!(out.chars().count(), 10);
        assert!(out.ends_with('…'));
    }

    #[test]
    fn truncate_chars_is_char_safe_and_bounded() {
        assert_eq!(truncate_chars("hello", 10), "hello");
        assert_eq!(truncate_chars("hello world", 5).chars().count(), 5);
        assert_eq!(truncate_chars("", 0), "");
    }
}
