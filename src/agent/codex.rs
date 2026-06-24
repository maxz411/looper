//! The codex backend: `codex exec --json` with `--output-last-message` capture and
//! `--output-schema` planning. This is the reference implementation.

use anyhow::{Result, bail};
use serde_json::Value;

use super::process::{extract_json, stream_command, tail, temp_path, token_usage_from};
use super::{
    Agent, AgentEvent, AgentOutcome, AgentRequest, Conversation, EventSink, PlanRequest,
    ResponseRequest, SessionId, TodoItem, TokenUsage,
};
use crate::tree::{CodexConfig, SandboxMode};

pub struct CodexAgent {
    options: CodexConfig,
}

impl CodexAgent {
    pub fn new(options: CodexConfig) -> Self {
        CodexAgent { options }
    }
}

#[async_trait::async_trait]
impl Agent for CodexAgent {
    fn name(&self) -> &'static str {
        "codex"
    }

    fn supports_resume(&self) -> bool {
        true
    }

    fn supports_plan(&self) -> bool {
        true
    }

    async fn engage(&self, req: AgentRequest, sink: EventSink) -> Result<AgentOutcome> {
        let out_file = temp_path("codex-out", "txt");
        let out_str = out_file.to_string_lossy().to_string();
        let cwd_str = req.cwd.to_string_lossy().to_string();

        let mut args = base_args(req.sandbox, &out_str, &cwd_str, &self.options);
        args.push("--json".to_string());
        match &req.conversation {
            Conversation::New => args.push(req.prompt.clone()),
            Conversation::Resume(id) => {
                args.push("resume".to_string());
                args.push("--json".to_string());
                args.push(id.0.clone());
                args.push(req.prompt.clone());
            }
        }

        let mut acc = Acc::default();
        let result = stream_command("codex", &args, &req.cwd, |line| {
            handle_line(line, &sink, &mut acc)
        })
        .await?;

        let final_message = tokio::fs::read_to_string(&out_file)
            .await
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| acc.last_assistant.clone());
        let _ = tokio::fs::remove_file(&out_file).await;

        let mut failed = acc.failed;
        if !result.exit_ok {
            failed = true;
            let detail = tail(&result.stderr, 10);
            let _ = sink.send(AgentEvent::Error(if detail.is_empty() {
                "codex exited with a non-zero status".to_string()
            } else {
                detail
            }));
        }

        Ok(AgentOutcome {
            session_id: acc.session,
            final_message,
            usage: acc.usage,
            failed,
        })
    }

    async fn plan(&self, req: PlanRequest) -> Result<Value> {
        let schema_file = temp_path("codex-schema", "json");
        let out_file = temp_path("codex-plan", "txt");
        tokio::fs::write(&schema_file, serde_json::to_vec(&req.schema)?).await?;

        let out_str = out_file.to_string_lossy().to_string();
        let cwd_str = req.cwd.to_string_lossy().to_string();
        let mut args = base_args(req.sandbox, &out_str, &cwd_str, &self.options);
        args.push("--ephemeral".to_string());
        args.push("--output-schema".to_string());
        args.push(schema_file.to_string_lossy().to_string());
        args.push(req.prompt.clone());

        let result = stream_command("codex", &args, &req.cwd, |_| {}).await;
        let _ = tokio::fs::remove_file(&schema_file).await;
        let result = result?;

        let raw = tokio::fs::read_to_string(&out_file).await.ok();
        let _ = tokio::fs::remove_file(&out_file).await;

        if !result.exit_ok {
            bail!("codex planning failed: {}", tail(&result.stderr, 10));
        }
        let raw = raw.unwrap_or_default();
        let value: Value = serde_json::from_str(raw.trim())
            .map_err(|e| anyhow::anyhow!("invalid plan JSON: {e}"))?;
        Ok(value)
    }

    async fn respond(&self, req: ResponseRequest) -> Result<String> {
        let out_file = temp_path("codex-respond", "txt");
        let out_str = out_file.to_string_lossy().to_string();
        let cwd_str = req.cwd.to_string_lossy().to_string();
        let mut args = base_args(SandboxMode::ReadOnly, &out_str, &cwd_str, &self.options);
        args.push("--ephemeral".to_string());
        args.push(req.prompt.clone());

        let result = stream_command("codex", &args, &req.cwd, |_| {}).await;
        let raw = tokio::fs::read_to_string(&out_file).await.ok();
        let _ = tokio::fs::remove_file(&out_file).await;
        let result = result?;
        if !result.exit_ok {
            bail!("codex respond failed: {}", tail(&result.stderr, 10));
        }
        Ok(raw.unwrap_or_default().trim().to_string())
    }
}

/// The `codex exec` flags shared by every invocation. Each method appends its own
/// deltas — `--json`, `--ephemeral`, `--output-schema`, the prompt, or a `resume`
/// subcommand — which, being options, stay order-independent before the positional.
fn base_args(
    sandbox: SandboxMode,
    out_file: &str,
    cwd: &str,
    options: &CodexConfig,
) -> Vec<String> {
    let mut args: Vec<String> = [
        "exec",
        "-c",
        "approval_policy=never",
        "--sandbox",
        sandbox.flag(),
        "--skip-git-repo-check",
        "--color",
        "never",
        "--output-last-message",
        out_file,
        "-C",
        cwd,
    ]
    .into_iter()
    .map(String::from)
    .collect();

    if let Some(model) = &options.model {
        args.push("--model".to_string());
        args.push(model.clone());
    }
    if let Some(effort) = &options.effort {
        args.push("-c".to_string());
        args.push(format!(
            "model_reasoning_effort=\"{}\"",
            toml_basic_string(effort)
        ));
    }

    args
}

fn toml_basic_string(value: &str) -> String {
    value.replace('\\', "\\\\").replace('"', "\\\"")
}

#[derive(Default)]
struct Acc {
    session: Option<SessionId>,
    usage: Option<TokenUsage>,
    last_assistant: String,
    failed: bool,
}

fn handle_line(line: &str, sink: &EventSink, acc: &mut Acc) {
    let payload = extract_json(line);
    let value: Value = match serde_json::from_str(payload) {
        Ok(value) => value,
        Err(_) => {
            if !line.trim().is_empty() {
                let _ = sink.send(AgentEvent::SystemMsg(line.to_string()));
            }
            return;
        }
    };

    let Some(kind) = value.get("type").and_then(Value::as_str) else {
        return;
    };

    match kind {
        "thread.started" | "session.created" => {
            if let Some(id) = value
                .get("thread_id")
                .or_else(|| value.get("session_id"))
                .and_then(Value::as_str)
            {
                acc.session = Some(SessionId(id.to_string()));
                let _ = sink.send(AgentEvent::SessionStarted(SessionId(id.to_string())));
            }
        }
        "item.started" => {
            if let Some(item) = value.get("item") {
                if let Some(todos) = parse_todos(item) {
                    let _ = sink.send(AgentEvent::Todos(todos));
                } else if let Some(text) = summarize_started(item) {
                    let _ = sink.send(AgentEvent::Activity(text));
                }
            }
        }
        "item.completed" => {
            if let Some(item) = value.get("item") {
                if let Some(todos) = parse_todos(item) {
                    let _ = sink.send(AgentEvent::Todos(todos));
                } else {
                    handle_completed_item(item, sink, acc);
                }
            }
        }
        "turn.completed" => {
            if let Some(usage) = parse_usage(&value) {
                acc.usage = Some(usage);
            }
        }
        "turn.failed" | "error" => {
            let msg = value
                .get("message")
                .and_then(Value::as_str)
                .or_else(|| {
                    value
                        .get("error")
                        .and_then(|e| e.get("message"))
                        .and_then(Value::as_str)
                })
                .unwrap_or("agent reported an error")
                .to_string();
            acc.failed = true;
            let _ = sink.send(AgentEvent::Error(msg));
        }
        _ => {}
    }
}

fn handle_completed_item(item: &Value, sink: &EventSink, acc: &mut Acc) {
    let item_type = item.get("type").and_then(Value::as_str).unwrap_or("");
    match item_type {
        "agent_message" => {
            if let Some(text) = item.get("text").and_then(Value::as_str) {
                acc.last_assistant = text.to_string();
                let _ = sink.send(AgentEvent::Assistant(text.to_string()));
            }
        }
        "file_change" => {
            let _ = sink.send(AgentEvent::Activity(summarize_file_change(item)));
        }
        "command_execution" => {
            if let Some(text) = command_failure(item) {
                let _ = sink.send(AgentEvent::Error(text));
            }
        }
        _ => {}
    }
}

fn summarize_started(item: &Value) -> Option<String> {
    match item.get("type").and_then(Value::as_str)? {
        "command_execution" => Some(summarize_command(item)),
        "mcp_tool_call" => {
            let server = item.get("server").and_then(Value::as_str).unwrap_or("mcp");
            let tool = item.get("tool").and_then(Value::as_str).unwrap_or("tool");
            Some(format!("Using {server} / {tool}"))
        }
        "web_search" => Some("Searching the web".to_string()),
        "reasoning" => None,
        _ => None,
    }
}

fn summarize_command(item: &Value) -> String {
    let command = item
        .get("command")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_lowercase();
    if command.contains("cargo test") || command.contains("pytest") || command.contains("npm test")
    {
        "Running tests".to_string()
    } else if command.contains("cargo build")
        || command.contains("cargo check")
        || command.contains("cargo clippy")
    {
        "Running checks".to_string()
    } else if command.contains("git status") || command.contains("git diff") {
        "Inspecting changes".to_string()
    } else if command.contains("rg ") || command.contains("grep ") || command.contains("find ") {
        "Searching project".to_string()
    } else if command.contains("cat ") || command.contains("sed -n") || command.contains("head ") {
        "Reading files".to_string()
    } else {
        "Running command".to_string()
    }
}

fn command_failure(item: &Value) -> Option<String> {
    let status = item.get("status").and_then(Value::as_str).unwrap_or("");
    let exit = item
        .get("exit_code")
        .or_else(|| item.get("exitCode"))
        .and_then(Value::as_i64);
    let command = item.get("command").and_then(Value::as_str).unwrap_or("");

    // A text search that finds nothing exits 1; that is a normal result, not a
    // failure, so don't surface it (even if the runner marks the item failed).
    if matches!(exit, Some(code) if search_no_match(command, code)) {
        return None;
    }

    let failed = status == "failed" || matches!(exit, Some(code) if code != 0);
    failed.then(|| format!("{} failed", summarize_command(item)))
}

/// True when `command` is a `rg`/`grep`-style search that exited 1 only because
/// it found no matches (exit code 2+ is a real error).
fn search_no_match(command: &str, exit_code: i64) -> bool {
    if exit_code != 1 {
        return false;
    }
    let command = command.to_lowercase();
    ["rg ", "grep ", "egrep ", "fgrep "]
        .iter()
        .any(|needle| command.contains(needle))
}

fn summarize_file_change(item: &Value) -> String {
    let count = item
        .get("changes")
        .and_then(Value::as_array)
        .map(|a| a.len())
        .unwrap_or(0);
    match count {
        0 => "Prepared file edits".to_string(),
        1 => "Edited 1 file".to_string(),
        n => format!("Edited {n} files"),
    }
}

fn parse_todos(item: &Value) -> Option<Vec<TodoItem>> {
    if item.get("type").and_then(Value::as_str)? != "todo_list" {
        return None;
    }
    let items = item.get("items").and_then(Value::as_array)?;
    let todos = items
        .iter()
        .filter_map(|entry| {
            let text = entry.get("text").and_then(Value::as_str)?.to_string();
            let completed = entry
                .get("completed")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            Some(TodoItem { text, completed })
        })
        .collect();
    Some(todos)
}

fn parse_usage(value: &Value) -> Option<TokenUsage> {
    let usage = value
        .get("usage")
        .or_else(|| value.get("info").and_then(|i| i.get("usage")))?;
    Some(token_usage_from(usage))
}

#[cfg(test)]
mod tests {
    use super::{base_args, command_failure};
    use crate::tree::{CodexConfig, SandboxMode};
    use serde_json::json;

    #[test]
    fn base_args_carry_the_invariant_flags() {
        let args = base_args(
            SandboxMode::ReadOnly,
            "/tmp/out.txt",
            "/repo",
            &CodexConfig::default(),
        );
        for flag in ["exec", "--sandbox", "read-only", "--skip-git-repo-check"] {
            assert!(
                args.iter().any(|a| a == flag),
                "missing `{flag}` in {args:?}"
            );
        }
        // The positional prompt is the caller's responsibility, so the shared base
        // ends at the cwd and never contains a bare prompt.
        assert_eq!(args.last().map(String::as_str), Some("/repo"));
    }

    #[test]
    fn base_args_include_codex_model_and_effort() {
        let args = base_args(
            SandboxMode::WorkspaceWrite,
            "/tmp/out.txt",
            "/repo",
            &CodexConfig {
                model: Some("gpt-5.4".to_string()),
                effort: Some("xhigh".to_string()),
            },
        );
        assert!(args.windows(2).any(|pair| pair == ["--model", "gpt-5.4"]));
        assert!(
            args.windows(2)
                .any(|pair| { pair == ["-c", "model_reasoning_effort=\"xhigh\""] })
        );
    }

    #[test]
    fn search_with_no_matches_is_not_a_failure() {
        let item = json!({
            "type": "command_execution",
            "command": "rg looper-needle src",
            "exit_code": 1,
            "status": "completed",
        });
        assert_eq!(command_failure(&item), None);
    }

    #[test]
    fn search_marked_failed_but_exit_one_is_still_suppressed() {
        let item = json!({
            "type": "command_execution",
            "command": "grep foo file.txt",
            "exit_code": 1,
            "status": "failed",
        });
        assert_eq!(command_failure(&item), None);
    }

    #[test]
    fn search_with_a_real_error_is_a_failure() {
        let item = json!({
            "type": "command_execution",
            "command": "rg '(' src",
            "exit_code": 2,
        });
        assert_eq!(
            command_failure(&item),
            Some("Searching project failed".to_string())
        );
    }

    #[test]
    fn nonzero_non_search_command_is_a_failure() {
        let item = json!({
            "type": "command_execution",
            "command": "cargo build",
            "exit_code": 1,
        });
        assert_eq!(
            command_failure(&item),
            Some("Running checks failed".to_string())
        );
    }
}
