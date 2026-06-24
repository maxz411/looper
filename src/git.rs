//! Shared git plumbing. The two edges that shell out to git differ only in their
//! runtime — the checkpoint runs synchronously, the worktree manager runs on the
//! async runtime — so they share one [`GitOut`] shape and a sibling pair of runners.

use std::path::Path;
use std::process::Output;

use anyhow::{Context, Result};

/// The captured result of one git invocation.
pub struct GitOut {
    pub ok: bool,
    pub status: Option<i32>,
    pub stdout: String,
    pub stderr: String,
}

impl GitOut {
    fn from_output(output: Output) -> GitOut {
        GitOut {
            ok: output.status.success(),
            status: output.status.code(),
            stdout: String::from_utf8_lossy(&output.stdout).into_owned(),
            stderr: String::from_utf8_lossy(&output.stderr).into_owned(),
        }
    }
}

/// A human-readable explanation of a git command, preferring stderr over stdout.
pub fn detail(out: &GitOut) -> String {
    let stderr = out.stderr.trim();
    if !stderr.is_empty() {
        return stderr.to_string();
    }
    let stdout = out.stdout.trim();
    if !stdout.is_empty() {
        return stdout.to_string();
    }
    "git command failed without output".to_string()
}

/// Run `git args` in `dir` synchronously.
pub fn run_sync(dir: &Path, args: &[&str]) -> Result<GitOut> {
    let output = std::process::Command::new("git")
        .args(args)
        .current_dir(dir)
        .output()
        .with_context(|| format!("failed to run git {}", args.join(" ")))?;
    Ok(GitOut::from_output(output))
}

/// Run `git args` in `dir` on the async runtime.
pub async fn run_async(dir: &Path, args: &[&str]) -> Result<GitOut> {
    let output = tokio::process::Command::new("git")
        .args(args)
        .current_dir(dir)
        .output()
        .await
        .with_context(|| format!("failed to run git {}", args.join(" ")))?;
    Ok(GitOut::from_output(output))
}
