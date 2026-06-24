//! A tolerant parser for the `--output-format stream-json` convention shared (in
//! shape) by Claude Code and cursor-agent: `system` (init), `assistant`
//! (message.content parts), and a final `result`. Field names are extracted
//! defensively so small differences between the two CLIs don't break parsing.
//!
//! NOTE: verify against the live CLIs; codex has its own precise parser.

use std::path::Path;

use anyhow::Result;
use serde_json::Value;

use super::process::{extract_json, stream_command, tail, token_usage_from};
use super::{AgentEvent, AgentOutcome, EventSink, SessionId, TokenUsage};

/// Run a stream-json CLI to completion: stream its lines through [`handle_line`],
/// surface a non-zero exit as an error event, and assemble the outcome. The two
/// stream-json backends (claude, cursor) differ only in their argv, which they
/// build before calling this.
pub async fn run_engage(
    program: &str,
    args: Vec<String>,
    cwd: &Path,
    sink: &EventSink,
) -> Result<AgentOutcome> {
    let mut acc = Acc::default();
    let result = stream_command(program, &args, cwd, |line| {
        handle_line(line, sink, &mut acc)
    })
    .await?;

    let mut failed = acc.failed;
    if !result.exit_ok {
        failed = true;
        let _ = sink.send(AgentEvent::Error(tail(&result.stderr, 10)));
    }

    Ok(AgentOutcome {
        session_id: acc.session,
        final_message: acc.final_message.unwrap_or(acc.last_assistant),
        usage: acc.usage,
        failed,
    })
}

#[derive(Default)]
pub struct Acc {
    pub session: Option<SessionId>,
    pub usage: Option<TokenUsage>,
    pub last_assistant: String,
    pub final_message: Option<String>,
    pub failed: bool,
}

pub fn handle_line(line: &str, sink: &EventSink, acc: &mut Acc) {
    let value: Value = match serde_json::from_str(extract_json(line)) {
        Ok(value) => value,
        Err(_) => {
            if !line.trim().is_empty() {
                let _ = sink.send(AgentEvent::SystemMsg(line.to_string()));
            }
            return;
        }
    };

    if let Some(id) = session_id(&value) {
        if acc.session.is_none() {
            acc.session = Some(SessionId(id.clone()));
            let _ = sink.send(AgentEvent::SessionStarted(SessionId(id)));
        }
    }

    match value.get("type").and_then(Value::as_str).unwrap_or("") {
        "assistant" => emit_message_parts(&value, sink, acc),
        "result" => {
            if let Some(text) = value.get("result").and_then(Value::as_str) {
                if !text.trim().is_empty() {
                    acc.final_message = Some(text.to_string());
                }
            }
            if let Some(usage) = parse_usage(value.get("usage")) {
                acc.usage = Some(usage);
            }
            let errored = value
                .get("is_error")
                .and_then(Value::as_bool)
                .unwrap_or(false)
                || value
                    .get("subtype")
                    .and_then(Value::as_str)
                    .map(|s| s != "success")
                    .unwrap_or(false);
            if errored {
                acc.failed = true;
                let msg = value
                    .get("subtype")
                    .and_then(Value::as_str)
                    .unwrap_or("agent reported an error");
                let _ = sink.send(AgentEvent::Error(msg.to_string()));
            }
        }
        "error" => {
            acc.failed = true;
            let msg = value
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("agent reported an error");
            let _ = sink.send(AgentEvent::Error(msg.to_string()));
        }
        _ => {}
    }
}

fn session_id(value: &Value) -> Option<String> {
    for key in ["session_id", "chat_id", "thread_id", "sessionId", "chatId"] {
        if let Some(id) = value.get(key).and_then(Value::as_str) {
            return Some(id.to_string());
        }
    }
    None
}

fn emit_message_parts(value: &Value, sink: &EventSink, acc: &mut Acc) {
    let Some(content) = value
        .get("message")
        .and_then(|m| m.get("content"))
        .and_then(Value::as_array)
    else {
        return;
    };
    for part in content {
        match part.get("type").and_then(Value::as_str).unwrap_or("") {
            "text" => {
                if let Some(text) = part.get("text").and_then(Value::as_str) {
                    acc.last_assistant = text.to_string();
                    let _ = sink.send(AgentEvent::Assistant(text.to_string()));
                }
            }
            "tool_use" => {
                let name = part.get("name").and_then(Value::as_str).unwrap_or("tool");
                let _ = sink.send(AgentEvent::Activity(format!("Using {name}")));
            }
            _ => {}
        }
    }
}

fn parse_usage(usage: Option<&Value>) -> Option<TokenUsage> {
    usage.map(token_usage_from)
}
