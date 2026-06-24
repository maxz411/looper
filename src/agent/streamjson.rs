//! A tolerant parser for the `--output-format stream-json` convention shared (in
//! shape) by Claude Code and cursor-agent: `system` (init), `assistant`
//! (message.content parts), and a final `result`. Field names are extracted
//! defensively so small differences between the two CLIs don't break parsing.
//!
//! NOTE: verify against the live CLIs; codex has its own precise parser.

use std::fs::OpenOptions;
use std::io::Write;
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::Result;
use serde_json::{Value, json};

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
    // #region agent log
    debug_log(
        "src/agent/streamjson.rs:run_engage:start",
        "stream-json agent invocation",
        "H4,H5",
        json!({
            "program": program,
            "cwd": cwd.display().to_string(),
            "args": summarize_args(&args),
            "hasIncludePartialMessages": args.iter().any(|arg| arg == "--include-partial-messages"),
        }),
    );
    // #endregion
    let mut acc = Acc::default();
    let result = stream_command(program, &args, cwd, |line| {
        handle_line(line, sink, &mut acc)
    })
    .await?;

    // #region agent log
    debug_log(
        "src/agent/streamjson.rs:run_engage:exit",
        "stream-json process exited",
        "H5",
        json!({
            "program": program,
            "exitOk": result.exit_ok,
            "stderrLen": result.stderr.chars().count(),
        }),
    );
    // #endregion

    let mut failed = acc.failed;
    if !result.exit_ok {
        failed = true;
        let _ = sink.send(AgentEvent::Error(tail(&result.stderr, 10)));
    }

    let final_message = acc.final_message.unwrap_or(acc.last_assistant);
    // #region agent log
    debug_log(
        "src/agent/streamjson.rs:run_engage:outcome",
        "stream-json outcome assembled",
        "H2,H3,H5",
        json!({
            "program": program,
            "finalMessageLen": final_message.chars().count(),
            "failed": failed,
            "hasSession": acc.session.is_some(),
            "hasUsage": acc.usage.is_some(),
        }),
    );
    // #endregion

    Ok(AgentOutcome {
        session_id: acc.session,
        final_message,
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
    // #region agent log
    debug_log(
        "src/agent/streamjson.rs:handle_line",
        "stream-json line shape",
        "H1,H2,H3",
        line_shape(&value, line),
    );
    // #endregion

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
                    let previous_len = acc.last_assistant.chars().count();
                    acc.last_assistant = text.to_string();
                    // #region agent log
                    debug_log(
                        "src/agent/streamjson.rs:emit_message_parts:text",
                        "assistant text block stored",
                        "H3",
                        json!({
                            "textLen": text.chars().count(),
                            "previousLastAssistantLen": previous_len,
                        }),
                    );
                    // #endregion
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

fn summarize_args(args: &[String]) -> Vec<String> {
    let mut summary = Vec::with_capacity(args.len());
    let mut redact_next_prompt = false;
    let mut redact_next_resume = false;
    for arg in args {
        if redact_next_prompt {
            summary.push(format!("<prompt:{} chars>", arg.chars().count()));
            redact_next_prompt = false;
            continue;
        }
        if redact_next_resume {
            summary.push("<session>".to_string());
            redact_next_resume = false;
            continue;
        }
        summary.push(arg.clone());
        if arg == "-p" {
            redact_next_prompt = true;
        } else if arg == "--resume" {
            redact_next_resume = true;
        }
    }
    summary
}

fn line_shape(value: &Value, raw_line: &str) -> Value {
    let content = value
        .get("message")
        .and_then(|message| message.get("content"))
        .and_then(Value::as_array);
    let assistant_text_lens = content
        .map(|parts| {
            parts
                .iter()
                .filter_map(|part| {
                    (part.get("type").and_then(Value::as_str) == Some("text"))
                        .then(|| {
                            part.get("text")
                                .and_then(Value::as_str)
                                .map(|text| text.chars().count())
                        })
                        .flatten()
                })
                .collect::<Vec<usize>>()
        })
        .unwrap_or_default();
    let content_kinds = content
        .map(|parts| {
            parts
                .iter()
                .filter_map(|part| part.get("type").and_then(Value::as_str))
                .collect::<Vec<&str>>()
        })
        .unwrap_or_default();
    let stream_event_delta = value.get("event").and_then(|event| event.get("delta"));
    json!({
        "rawLineLen": raw_line.chars().count(),
        "type": value.get("type").and_then(Value::as_str),
        "subtype": value.get("subtype").and_then(Value::as_str),
        "isError": value.get("is_error").and_then(Value::as_bool),
        "hasResult": value.get("result").is_some(),
        "resultLen": value.get("result").and_then(Value::as_str).map(|text| text.chars().count()),
        "assistantContentCount": content.map(|parts| parts.len()).unwrap_or(0),
        "assistantContentKinds": content_kinds,
        "assistantTextLens": assistant_text_lens,
        "streamEventDeltaType": stream_event_delta.and_then(|delta| delta.get("type")).and_then(Value::as_str),
        "streamEventTextLen": stream_event_delta.and_then(|delta| delta.get("text")).and_then(Value::as_str).map(|text| text.chars().count()),
    })
}

fn debug_log(location: &str, message: &str, hypothesis_id: &str, data: Value) {
    let timestamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0);
    let payload = json!({
        "sessionId": "873567",
        "id": format!("log_{timestamp}_{hypothesis_id}"),
        "timestamp": timestamp,
        "location": location,
        "message": message,
        "data": data,
        "runId": "pre-fix",
        "hypothesisId": hypothesis_id,
    });
    if let Ok(mut file) = OpenOptions::new()
        .create(true)
        .append(true)
        .open("/Users/max/code/looper/.cursor/debug-873567.log")
    {
        let _ = writeln!(file, "{payload}");
    }
}
