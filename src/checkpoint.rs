//! Git checkpoints around a tree run.
//!
//! The checkpoint records the repo HEAD and, when the worktree is dirty, creates
//! a stash that includes untracked files. The stash is immediately reapplied so
//! the run still sees the user's current worktree. Restoring is intentionally
//! destructive, but only called after the user confirms in the TUI modal.

use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::{Result, bail};

use crate::git::{GitOut, detail, run_sync};

#[derive(Debug, Clone)]
pub struct Checkpoint {
    pub repo: PathBuf,
    pub head: String,
    pub stash: Option<String>,
}

impl Checkpoint {
    pub fn summary(&self) -> String {
        let short = self.head.chars().take(8).collect::<String>();
        match &self.stash {
            Some(stash) => format!(
                "HEAD {short}, stash {}",
                stash.chars().take(8).collect::<String>()
            ),
            None => format!("HEAD {short}, clean tree"),
        }
    }
}

#[derive(Debug, Clone)]
pub enum CheckpointInit {
    Created(Checkpoint),
    Unavailable(String),
}

/// Create a checkpoint for `cwd` if it is inside a git repo with a commit.
/// Returns an explicit unavailable reason outside git or before the first commit.
pub fn create(cwd: &Path) -> Result<CheckpointInit> {
    let inside = run_sync(cwd, &["rev-parse", "--is-inside-work-tree"])?;
    if !inside.ok || inside.stdout.trim() != "true" {
        return Ok(CheckpointInit::Unavailable(
            "checkpoint off: not inside a git worktree".to_string(),
        ));
    }

    let repo = {
        let out = run_sync(cwd, &["rev-parse", "--show-toplevel"])?;
        if !out.ok {
            return Ok(CheckpointInit::Unavailable(format!(
                "checkpoint off: could not determine git top-level: {}",
                detail(&out)
            )));
        }
        PathBuf::from(out.stdout.trim())
    };

    let head = {
        let out = run_sync(&repo, &["rev-parse", "HEAD"])?;
        if !out.ok {
            return Ok(CheckpointInit::Unavailable(
                "checkpoint off: git repo has no commits yet".to_string(),
            ));
        }
        out.stdout.trim().to_string()
    };

    let dirty = !run_sync(&repo, &["status", "--porcelain"])?
        .stdout
        .trim()
        .is_empty();
    let stash = if dirty {
        Some(stash_checkpoint(&repo)?)
    } else {
        None
    };

    Ok(CheckpointInit::Created(Checkpoint { repo, head, stash }))
}

/// Restore the working tree to the checkpoint. This discards post-checkpoint
/// changes and reapplies the saved pre-run stash, if there was one.
pub fn restore(checkpoint: &Checkpoint) -> Result<()> {
    must_git(&checkpoint.repo, &["reset", "--hard", &checkpoint.head])?;
    must_git(&checkpoint.repo, &["clean", "-fd"])?;
    if let Some(stash) = &checkpoint.stash {
        must_git(&checkpoint.repo, &["stash", "apply", "--index", stash])?;
    }
    Ok(())
}

fn stash_checkpoint(repo: &Path) -> Result<String> {
    let message = format!(
        "looper checkpoint {}",
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0)
    );
    must_git(
        repo,
        &["stash", "push", "--include-untracked", "-m", &message],
    )?;
    let stash = must_git(repo, &["rev-parse", "-q", "--verify", "stash@{0}"])?
        .stdout
        .trim()
        .to_string();
    if stash.is_empty() {
        bail!("git did not create a stash checkpoint");
    }

    // Put the worktree back exactly where it was so the run sees the user's
    // in-progress files. The stash remains stored as the checkpoint.
    must_git(repo, &["stash", "apply", "--index", &stash])?;
    Ok(stash)
}

/// Run a git command that must succeed, surfacing a failure as an error.
fn must_git(dir: &Path, args: &[&str]) -> Result<GitOut> {
    let out = run_sync(dir, args)?;
    if !out.ok {
        bail!("git {} failed: {}", args.join(" "), out.stderr.trim());
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn temp_repo(name: &str) -> PathBuf {
        std::env::temp_dir().join(format!(
            "looper-checkpoint-{name}-{}",
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ))
    }

    fn run(dir: &Path, args: &[&str]) {
        must_git(dir, args).unwrap();
    }

    fn init_repo(dir: &Path) {
        fs::create_dir_all(dir).unwrap();
        run(dir, &["init", "-q"]);
        run(dir, &["config", "user.email", "t@t"]);
        run(dir, &["config", "user.name", "t"]);
        fs::write(dir.join("tracked.txt"), "base\n").unwrap();
        run(dir, &["add", "-A"]);
        run(dir, &["commit", "-q", "-m", "base"]);
    }

    #[test]
    fn create_reports_outside_git_worktree() {
        let dir = temp_repo("not-git");
        fs::create_dir_all(&dir).unwrap();

        let result = create(&dir).unwrap();

        match result {
            CheckpointInit::Created(_) => panic!("expected checkpoint to be unavailable"),
            CheckpointInit::Unavailable(reason) => {
                assert!(reason.contains("not inside a git worktree"));
            }
        }
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn create_reports_git_repo_without_commits() {
        let dir = temp_repo("no-commits");
        fs::create_dir_all(&dir).unwrap();
        run(&dir, &["init", "-q"]);

        let result = create(&dir).unwrap();

        match result {
            CheckpointInit::Created(_) => panic!("expected checkpoint to be unavailable"),
            CheckpointInit::Unavailable(reason) => {
                assert!(reason.contains("no commits"));
            }
        }
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn dirty_checkpoint_restores_pre_run_tracked_and_untracked_state() {
        let dir = temp_repo("dirty");
        init_repo(&dir);

        fs::write(dir.join("tracked.txt"), "before run\n").unwrap();
        fs::write(dir.join("scratch.txt"), "scratch\n").unwrap();
        let checkpoint = match create(&dir).unwrap() {
            CheckpointInit::Created(checkpoint) => checkpoint,
            CheckpointInit::Unavailable(reason) => panic!("expected checkpoint: {reason}"),
        };

        // Creating the checkpoint should not hide the user's current worktree.
        assert_eq!(
            fs::read_to_string(dir.join("tracked.txt")).unwrap(),
            "before run\n"
        );
        assert!(dir.join("scratch.txt").exists());

        fs::write(dir.join("tracked.txt"), "after run\n").unwrap();
        fs::write(dir.join("agent.txt"), "agent output\n").unwrap();
        restore(&checkpoint).unwrap();

        assert_eq!(
            fs::read_to_string(dir.join("tracked.txt")).unwrap(),
            "before run\n"
        );
        assert_eq!(
            fs::read_to_string(dir.join("scratch.txt")).unwrap(),
            "scratch\n"
        );
        assert!(!dir.join("agent.txt").exists());
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn clean_checkpoint_restores_head_and_removes_run_outputs() {
        let dir = temp_repo("clean");
        init_repo(&dir);
        let checkpoint = match create(&dir).unwrap() {
            CheckpointInit::Created(checkpoint) => checkpoint,
            CheckpointInit::Unavailable(reason) => panic!("expected checkpoint: {reason}"),
        };

        fs::write(dir.join("tracked.txt"), "after run\n").unwrap();
        fs::write(dir.join("agent.txt"), "agent output\n").unwrap();
        restore(&checkpoint).unwrap();

        assert_eq!(
            fs::read_to_string(dir.join("tracked.txt")).unwrap(),
            "base\n"
        );
        assert!(!dir.join("agent.txt").exists());
        let _ = fs::remove_dir_all(dir);
    }
}
