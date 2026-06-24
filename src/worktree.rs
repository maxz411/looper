//! Git worktrees so parallel nodes edit in isolation. Each node gets its own
//! worktree on branch `looper/<run>/<id>`, based off its blockers' branches; a
//! join merges those branches (an agent resolves conflicts), and completed sink
//! branches merge back to the base branch at the end.
//!
//! All git invocations are serialized through one lock: per-worktree work happens
//! concurrently, but operations touching the shared repo stay safe.

use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::{Result, bail};
use tokio::sync::Mutex;

use crate::git::{detail, run_async};
use crate::tree::NodeId;

/// A checked-out worktree on its own branch.
#[derive(Debug, Clone)]
pub struct Worktree {
    pub path: PathBuf,
    pub branch: String,
}

/// The result of merging one branch into a worktree.
#[derive(Debug, Clone)]
pub struct MergeReport {
    pub branch: String,
    pub clean: bool,
    pub conflicts: Vec<String>,
}

pub struct WorktreeManager {
    repo: PathBuf,
    root: PathBuf,
    run_id: String,
    base_ref: String,
    base_branch: String,
    lock: Mutex<()>,
}

pub enum WorktreeInit {
    Ready(WorktreeManager),
    Unavailable(String),
}

impl WorktreeManager {
    /// Build a manager if `cwd` is a clean git repo with at least one commit;
    /// otherwise return a reason so the caller can run nodes directly in `cwd`.
    pub async fn try_new(cwd: &Path) -> Result<WorktreeInit> {
        let inside = run_async(cwd, &["rev-parse", "--is-inside-work-tree"]).await?;
        if !inside.ok || inside.stdout.trim() != "true" {
            return Ok(WorktreeInit::Unavailable(
                "not inside a git worktree".to_string(),
            ));
        }
        let repo = {
            let out = run_async(cwd, &["rev-parse", "--show-toplevel"]).await?;
            if !out.ok {
                return Ok(WorktreeInit::Unavailable(format!(
                    "could not determine git top-level: {}",
                    detail(&out)
                )));
            }
            PathBuf::from(out.stdout.trim())
        };
        let base_ref = {
            let out = run_async(&repo, &["rev-parse", "HEAD"]).await?;
            if !out.ok {
                return Ok(WorktreeInit::Unavailable(
                    "git repo has no commits yet".to_string(),
                ));
            }
            out.stdout.trim().to_string()
        };
        let dirty = !run_async(&repo, &["status", "--porcelain"])
            .await?
            .stdout
            .trim()
            .is_empty();
        if dirty {
            return Ok(WorktreeInit::Unavailable(
                "git repo has uncommitted changes; commit or stash before running with worktrees"
                    .to_string(),
            ));
        }
        let base_branch = {
            let out = run_async(&repo, &["rev-parse", "--abbrev-ref", "HEAD"]).await?;
            out.stdout.trim().to_string()
        };

        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        let run_id = format!("{nanos:x}");
        let root = std::env::temp_dir().join(format!("looper-worktrees/{run_id}"));

        Ok(WorktreeInit::Ready(WorktreeManager {
            repo,
            root,
            run_id,
            base_ref,
            base_branch,
            lock: Mutex::new(()),
        }))
    }

    pub fn base_branch(&self) -> &str {
        &self.base_branch
    }

    fn branch_name(&self, node: &NodeId) -> String {
        format!("looper/{}/{}", self.run_id, node)
    }

    /// Create a fresh worktree+branch for `node`, based off its first blocker
    /// branch (or the run's base commit when it has none).
    pub async fn prepare(&self, node: &NodeId, base_branches: &[String]) -> Result<Worktree> {
        let _guard = self.lock.lock().await;
        let branch = self.branch_name(node);
        let start = base_branches
            .first()
            .cloned()
            .unwrap_or_else(|| self.base_ref.clone());
        let path = self.root.join(node.as_str());
        let path_str = path.to_string_lossy().into_owned();

        // Replace any stale worktree/branch from a previous attempt.
        let _ = run_async(&self.repo, &["worktree", "remove", "--force", &path_str]).await;
        let _ = run_async(&self.repo, &["branch", "-D", &branch]).await;
        tokio::fs::create_dir_all(&self.root).await.ok();

        let out = run_async(
            &self.repo,
            &["worktree", "add", "-b", &branch, &path_str, &start],
        )
        .await?;
        if !out.ok {
            bail!("git worktree add failed: {}", out.stderr.trim());
        }
        Ok(Worktree { path, branch })
    }

    /// Merge `branch` into the worktree, reporting any conflicts.
    pub async fn merge(&self, worktree: &Worktree, branch: &str) -> Result<MergeReport> {
        let _guard = self.lock.lock().await;
        report_merge(&worktree.path, branch).await
    }

    /// Finish a conflicted merge after an agent has resolved the files.
    pub async fn complete_merge(&self, worktree: &Worktree) -> Result<()> {
        let _guard = self.lock.lock().await;
        let _ = run_async(&worktree.path, &["add", "-A"]).await?;
        let _ = run_async(&worktree.path, &["commit", "--no-edit"]).await;
        Ok(())
    }

    /// Stage and commit everything in the worktree. Returns whether a commit was made.
    pub async fn commit_all(&self, worktree: &Worktree, message: &str) -> Result<bool> {
        let _guard = self.lock.lock().await;
        run_async(&worktree.path, &["add", "-A"]).await?;
        let dirty = !run_async(&worktree.path, &["status", "--porcelain"])
            .await?
            .stdout
            .trim()
            .is_empty();
        if !dirty {
            return Ok(false);
        }
        let out = run_async(&worktree.path, &["commit", "-m", message]).await?;
        Ok(out.ok)
    }

    /// Remove the worktree directory (the branch stays).
    pub async fn remove(&self, worktree: &Worktree) -> Result<()> {
        let _guard = self.lock.lock().await;
        let path_str = worktree.path.to_string_lossy().into_owned();
        let _ = run_async(&self.repo, &["worktree", "remove", "--force", &path_str]).await;
        Ok(())
    }

    /// Merge a finished branch into the base branch in the main repo.
    pub async fn merge_to_base(&self, branch: &str) -> Result<MergeReport> {
        let _guard = self.lock.lock().await;
        run_async(&self.repo, &["checkout", &self.base_branch]).await?;
        report_merge(&self.repo, branch).await
    }
}

/// Merge `branch` in `dir`, reporting whether it was clean and which paths
/// conflicted. The caller holds the repo lock, so this never re-locks.
async fn report_merge(dir: &Path, branch: &str) -> Result<MergeReport> {
    let out = run_async(dir, &["merge", "--no-ff", "--no-edit", branch]).await?;
    if out.ok {
        return Ok(MergeReport {
            branch: branch.to_string(),
            clean: true,
            conflicts: Vec::new(),
        });
    }
    let conflicts = run_async(dir, &["diff", "--name-only", "--diff-filter=U"])
        .await?
        .stdout
        .lines()
        .map(str::to_string)
        .collect();
    Ok(MergeReport {
        branch: branch.to_string(),
        clean: false,
        conflicts,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        std::env::temp_dir().join(format!(
            "looper-wt-test-{name}-{}",
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ))
    }

    async fn git(dir: &Path, args: &[&str]) {
        let out = run_async(dir, args).await.unwrap();
        assert!(out.ok, "git {:?} failed: {}", args, out.stderr);
    }

    #[tokio::test]
    async fn try_new_reports_outside_git_worktree() {
        let dir = temp_dir("not-git");
        tokio::fs::create_dir_all(&dir).await.unwrap();

        let result = WorktreeManager::try_new(&dir).await.unwrap();

        match result {
            WorktreeInit::Ready(_) => panic!("expected worktrees to be unavailable"),
            WorktreeInit::Unavailable(reason) => {
                assert!(reason.contains("not inside a git worktree"));
            }
        }
        let _ = tokio::fs::remove_dir_all(&dir).await;
    }

    #[tokio::test]
    async fn try_new_reports_git_repo_without_commits() {
        let dir = temp_dir("no-commits");
        tokio::fs::create_dir_all(&dir).await.unwrap();
        git(&dir, &["init", "-q"]).await;

        let result = WorktreeManager::try_new(&dir).await.unwrap();

        match result {
            WorktreeInit::Ready(_) => panic!("expected worktrees to be unavailable"),
            WorktreeInit::Unavailable(reason) => {
                assert!(reason.contains("no commits"));
            }
        }
        let _ = tokio::fs::remove_dir_all(&dir).await;
    }

    #[tokio::test]
    async fn fan_out_join_merges_cleanly() {
        let dir = temp_dir("fan-out");
        tokio::fs::create_dir_all(&dir).await.unwrap();

        git(&dir, &["init", "-q"]).await;
        git(&dir, &["config", "user.email", "t@t"]).await;
        git(&dir, &["config", "user.name", "t"]).await;
        tokio::fs::write(dir.join("base.txt"), "base\n")
            .await
            .unwrap();
        git(&dir, &["add", "-A"]).await;
        git(&dir, &["commit", "-q", "-m", "base"]).await;

        let manager = match WorktreeManager::try_new(&dir).await.unwrap() {
            WorktreeInit::Ready(manager) => manager,
            WorktreeInit::Unavailable(reason) => panic!("expected worktrees: {reason}"),
        };
        let one = NodeId::from("1");
        let two = NodeId::from("2");
        let join = NodeId::from("3");

        // Two parallel branches edit different files (no conflict).
        let wt1 = manager.prepare(&one, &[]).await.unwrap();
        tokio::fs::write(wt1.path.join("a.txt"), "a\n")
            .await
            .unwrap();
        assert!(manager.commit_all(&wt1, "node 1").await.unwrap());

        let wt2 = manager.prepare(&two, &[]).await.unwrap();
        tokio::fs::write(wt2.path.join("b.txt"), "b\n")
            .await
            .unwrap();
        assert!(manager.commit_all(&wt2, "node 2").await.unwrap());

        // The join branches off 1 and merges 2.
        let wtj = manager
            .prepare(&join, &[wt1.branch.clone(), wt2.branch.clone()])
            .await
            .unwrap();
        let report = manager.merge(&wtj, &wt2.branch).await.unwrap();
        assert!(
            report.clean,
            "expected clean merge, conflicts: {:?}",
            report.conflicts
        );
        assert!(wtj.path.join("a.txt").exists());
        assert!(wtj.path.join("b.txt").exists());

        // Cleanup.
        let _ = manager.remove(&wt1).await;
        let _ = manager.remove(&wt2).await;
        let _ = manager.remove(&wtj).await;
        let _ = tokio::fs::remove_dir_all(&dir).await;
    }
}
