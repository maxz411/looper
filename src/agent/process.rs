//! Shared process plumbing for the agent implementations: spawn a CLI, stream its
//! stdout line by line, capture stderr, and report the exit status. Each agent only
//! supplies its argv and a per-line parser.

use std::path::Path;
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result};
use serde_json::Value;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, BufReader};
use tokio::process::Command;

use super::TokenUsage;

/// Outcome of running a streamed command.
pub struct StreamResult {
    pub exit_ok: bool,
    pub stderr: String,
}

/// Spawn `program args` in `cwd`, invoking `on_line` for each stdout line. stderr is
/// captured in full and returned. stdin is closed.
pub async fn stream_command(
    program: &str,
    args: &[String],
    cwd: &Path,
    mut on_line: impl FnMut(&str),
) -> Result<StreamResult> {
    let mut child = Command::new(program)
        .args(args)
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .with_context(|| format!("failed to start `{program}` (is it installed and on PATH?)"))?;

    let stdout = child.stdout.take().expect("stdout piped");
    let stderr = child.stderr.take().expect("stderr piped");

    let stderr_task = tokio::spawn(async move {
        let mut buf = String::new();
        let mut reader = BufReader::new(stderr);
        let _ = reader.read_to_string(&mut buf).await;
        buf
    });

    let mut lines = BufReader::new(stdout).lines();
    while let Some(line) = lines.next_line().await? {
        on_line(&line);
    }

    let status = child
        .wait()
        .await
        .context("failed waiting for agent process")?;
    let stderr = stderr_task.await.unwrap_or_default();

    Ok(StreamResult {
        exit_ok: status.success(),
        stderr,
    })
}

/// A unique-enough temp file path with the given prefix/extension.
pub fn temp_path(prefix: &str, ext: &str) -> std::path::PathBuf {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let n = COUNTER.fetch_add(1, Ordering::Relaxed);
    std::env::temp_dir().join(format!("looper-{prefix}-{nanos}-{n}.{ext}"))
}

/// Some CLIs prefix JSONL with a timestamp like `[2024-...] {json}`. Strip it.
pub fn extract_json(line: &str) -> &str {
    let trimmed = line.trim();
    match trimmed.find('{') {
        Some(0) | None => trimmed,
        Some(idx) => &trimmed[idx..],
    }
}

/// Map a usage JSON object to [`TokenUsage`], accepting both the `*_tokens` and
/// `prompt/completion_tokens` spellings the CLIs use. The agent decides where the
/// usage object lives; this maps its fields.
pub fn token_usage_from(usage: &Value) -> TokenUsage {
    let field = |keys: &[&str]| -> u64 {
        for key in keys {
            if let Some(n) = usage.get(*key).and_then(Value::as_u64) {
                return n;
            }
        }
        0
    };
    TokenUsage {
        input: field(&["input_tokens", "prompt_tokens"]),
        output: field(&["output_tokens", "completion_tokens"]),
        total: field(&["total_tokens"]),
    }
}

/// Truncate to at most `max` characters on a char boundary, marking elision with `…`.
pub fn truncate_chars(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        return text.to_string();
    }
    if max == 0 {
        return String::new();
    }
    let mut out: String = text.chars().take(max - 1).collect();
    out.push('…');
    out
}

/// Keep the last `n` non-empty lines of text (used for error context).
pub fn tail(text: &str, n: usize) -> String {
    let lines: Vec<&str> = text.lines().filter(|l| !l.trim().is_empty()).collect();
    let start = lines.len().saturating_sub(n);
    lines[start..].join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn token_usage_accepts_both_field_spellings() {
        let codex = token_usage_from(&json!({
            "input_tokens": 10,
            "output_tokens": 4,
            "total_tokens": 14,
        }));
        assert_eq!(
            codex,
            TokenUsage {
                input: 10,
                output: 4,
                total: 14
            }
        );

        let openai = token_usage_from(&json!({
            "prompt_tokens": 7,
            "completion_tokens": 3,
        }));
        assert_eq!(
            openai,
            TokenUsage {
                input: 7,
                output: 3,
                total: 0
            }
        );
    }
}
