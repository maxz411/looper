use std::collections::{HashMap, HashSet};
use std::fmt;
use std::path::{Path, PathBuf};

use crate::git;
use crate::review::files::{ReviewFile, ReviewFileId, ReviewFileStatus, ReviewScope};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReviewOrderMode {
    Smart,
    Alphabetical,
    Ai,
}

impl ReviewOrderMode {
    pub fn label(self) -> &'static str {
        match self {
            ReviewOrderMode::Smart => "smart",
            ReviewOrderMode::Alphabetical => "alphabetical",
            ReviewOrderMode::Ai => "ai",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReviewOrder {
    pub mode: ReviewOrderMode,
    pub file_ids: Vec<ReviewFileId>,
}

impl ReviewOrder {
    pub fn new(mode: ReviewOrderMode, file_ids: Vec<ReviewFileId>) -> Self {
        ReviewOrder { mode, file_ids }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GitFileAge {
    pub file_id: ReviewFileId,
    pub path: PathBuf,
    pub oldest_commit_unix: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ReviewOrderingError {
    GitFailed {
        cwd: PathBuf,
        scope: ReviewScope,
        path: PathBuf,
        command: String,
        status: String,
        stdout: String,
        stderr: String,
    },
    InvalidGitTimestamp {
        cwd: PathBuf,
        path: PathBuf,
        command: String,
        line: String,
    },
    DuplicateFile {
        file_id: String,
    },
    UnknownFile {
        file_id: String,
    },
    IncompleteOrder {
        missing: Vec<String>,
    },
}

impl fmt::Display for ReviewOrderingError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            ReviewOrderingError::GitFailed {
                cwd,
                scope,
                path,
                command,
                status,
                stdout,
                stderr,
            } => write!(
                f,
                "git history failed for {} in {} review scope at {} using `{}` with status {}: {}{}",
                path.display(),
                scope.label(),
                cwd.display(),
                command,
                status,
                stderr.trim(),
                stdout_detail(stdout, stderr)
            ),
            ReviewOrderingError::InvalidGitTimestamp {
                cwd,
                path,
                command,
                line,
            } => write!(
                f,
                "git history for {} in {} returned invalid timestamp `{}` from `{}`",
                path.display(),
                cwd.display(),
                line,
                command
            ),
            ReviewOrderingError::DuplicateFile { file_id } => {
                write!(f, "duplicate file id {file_id} in structured response")
            }
            ReviewOrderingError::UnknownFile { file_id } => {
                write!(f, "unknown file id {file_id} in structured response")
            }
            ReviewOrderingError::IncompleteOrder { missing } => write!(
                f,
                "structured response omitted {} review file{}: {}",
                missing.len(),
                plural(missing.len()),
                missing.join(", ")
            ),
        }
    }
}

impl std::error::Error for ReviewOrderingError {}

pub fn alphabetical_order(files: &[ReviewFile]) -> Vec<ReviewFileId> {
    let mut ordered = files.iter().collect::<Vec<_>>();
    ordered.sort_by(|left, right| {
        left.display_path()
            .cmp(&right.display_path())
            .then_with(|| left.id().to_string().cmp(&right.id().to_string()))
    });
    ordered.into_iter().map(ReviewFile::id).collect()
}

pub fn smart_order(
    cwd: &Path,
    scope: ReviewScope,
    files: &[ReviewFile],
) -> Result<Vec<ReviewFileId>, ReviewOrderingError> {
    let mut ages = Vec::with_capacity(files.len());
    for file in files {
        let path = history_path(file).to_path_buf();
        let oldest_commit_unix = oldest_commit_unix(cwd, scope, file, &path)?;
        ages.push(GitFileAge {
            file_id: file.id(),
            path,
            oldest_commit_unix,
        });
    }
    Ok(order_by_file_ages(files, &ages))
}

pub fn order_by_file_ages(files: &[ReviewFile], ages: &[GitFileAge]) -> Vec<ReviewFileId> {
    let display_paths = files
        .iter()
        .map(|file| (file.id(), file.display_path()))
        .collect::<HashMap<_, _>>();
    let mut ordered = ages.to_vec();
    ordered.sort_by(|left, right| {
        match (left.oldest_commit_unix, right.oldest_commit_unix) {
            (Some(left_ts), Some(right_ts)) => left_ts.cmp(&right_ts),
            (Some(_), None) => std::cmp::Ordering::Less,
            (None, Some(_)) => std::cmp::Ordering::Greater,
            (None, None) => std::cmp::Ordering::Equal,
        }
        .then_with(|| {
            display_paths
                .get(&left.file_id)
                .cmp(&display_paths.get(&right.file_id))
        })
        .then_with(|| left.file_id.to_string().cmp(&right.file_id.to_string()))
    });
    ordered.into_iter().map(|age| age.file_id).collect()
}

pub fn validate_ai_order(
    files: &[ReviewFile],
    proposed: &[ReviewFileId],
) -> Result<Vec<ReviewFileId>, ReviewOrderingError> {
    let expected = files.iter().map(ReviewFile::id).collect::<HashSet<_>>();
    let mut seen = HashSet::new();

    for file_id in proposed {
        if !expected.contains(file_id) {
            return Err(ReviewOrderingError::UnknownFile {
                file_id: file_id.to_string(),
            });
        }
        if !seen.insert(file_id.clone()) {
            return Err(ReviewOrderingError::DuplicateFile {
                file_id: file_id.to_string(),
            });
        }
    }

    let mut missing = expected
        .iter()
        .filter(|file_id| !seen.contains(*file_id))
        .map(ToString::to_string)
        .collect::<Vec<_>>();
    missing.sort();
    if !missing.is_empty() {
        return Err(ReviewOrderingError::IncompleteOrder { missing });
    }
    Ok(proposed.to_vec())
}

pub fn decode_ai_order(
    files: &[ReviewFile],
    proposed_ids: &[String],
) -> Result<Vec<ReviewFileId>, ReviewOrderingError> {
    let by_text = files
        .iter()
        .map(|file| (file.id().to_string(), file.id()))
        .collect::<HashMap<_, _>>();
    let mut proposed = Vec::with_capacity(proposed_ids.len());
    for text in proposed_ids {
        let Some(file_id) = by_text.get(text) else {
            return Err(ReviewOrderingError::UnknownFile {
                file_id: text.clone(),
            });
        };
        proposed.push(file_id.clone());
    }
    validate_ai_order(files, &proposed)
}

pub fn files_fingerprint(files: &[ReviewFile]) -> String {
    let mut ids = files
        .iter()
        .map(|file| file.id().to_string())
        .collect::<Vec<_>>();
    ids.sort();
    let mut hash = 0xcbf29ce484222325_u64;
    for byte in ids.join("\n").as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    format!("{hash:016x}")
}

pub fn files_in_order(files: &[ReviewFile], order: &[ReviewFileId]) -> Vec<ReviewFile> {
    let by_id = files
        .iter()
        .map(|file| (file.id(), file.clone()))
        .collect::<HashMap<_, _>>();
    let ordered = order
        .iter()
        .filter_map(|file_id| by_id.get(file_id).cloned())
        .collect::<Vec<_>>();
    if ordered.len() == files.len() {
        ordered
    } else {
        files.to_vec()
    }
}

fn oldest_commit_unix(
    cwd: &Path,
    scope: ReviewScope,
    file: &ReviewFile,
    path: &Path,
) -> Result<Option<i64>, ReviewOrderingError> {
    if matches!(file.status, ReviewFileStatus::Untracked) {
        return Ok(None);
    }
    let path_text = path.to_string_lossy().to_string();
    let args = ["log", "--follow", "--format=%ct", "--", &path_text];
    let command = format!("git {}", args.join(" "));
    let out = git::run_sync(cwd, &args).map_err(|error| ReviewOrderingError::GitFailed {
        cwd: cwd.to_path_buf(),
        scope,
        path: path.to_path_buf(),
        command: command.clone(),
        status: "spawn failed".to_string(),
        stdout: String::new(),
        stderr: format!("{error:#}"),
    })?;
    if !out.ok {
        return Err(ReviewOrderingError::GitFailed {
            cwd: cwd.to_path_buf(),
            scope,
            path: path.to_path_buf(),
            command,
            status: out
                .status
                .map_or_else(|| "signal".to_string(), |status| status.to_string()),
            stdout: out.stdout,
            stderr: out.stderr,
        });
    }

    let mut oldest = None;
    for line in out
        .stdout
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
    {
        let timestamp =
            line.parse::<i64>()
                .map_err(|_| ReviewOrderingError::InvalidGitTimestamp {
                    cwd: cwd.to_path_buf(),
                    path: path.to_path_buf(),
                    command: command.clone(),
                    line: line.to_string(),
                })?;
        oldest = Some(oldest.map_or(timestamp, |current: i64| current.min(timestamp)));
    }
    Ok(oldest)
}

fn history_path(file: &ReviewFile) -> &Path {
    match file.status {
        ReviewFileStatus::Renamed | ReviewFileStatus::Copied => {
            file.old_path.as_deref().unwrap_or(&file.path)
        }
        _ => &file.path,
    }
}

fn stdout_detail(stdout: &str, stderr: &str) -> String {
    if stdout.trim().is_empty() {
        String::new()
    } else if stderr.trim().is_empty() {
        stdout.trim().to_string()
    } else {
        format!("; stdout: {}", stdout.trim())
    }
}

fn plural(count: usize) -> &'static str {
    if count == 1 { "" } else { "s" }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn file(path: &str, status: ReviewFileStatus) -> ReviewFile {
        ReviewFile {
            path: PathBuf::from(path),
            old_path: None,
            status,
        }
    }

    fn renamed(old_path: &str, path: &str) -> ReviewFile {
        ReviewFile {
            path: PathBuf::from(path),
            old_path: Some(PathBuf::from(old_path)),
            status: ReviewFileStatus::Renamed,
        }
    }

    #[test]
    fn alphabetical_order_includes_every_review_file_kind() {
        let files = vec![
            file("z_untracked.rs", ReviewFileStatus::Untracked),
            renamed("old_name.rs", "new_name.rs"),
            file("deleted.rs", ReviewFileStatus::Deleted),
            file("src/lib.rs", ReviewFileStatus::Modified),
        ];

        let order = alphabetical_order(&files);

        assert_eq!(
            order,
            vec![files[2].id(), files[1].id(), files[3].id(), files[0].id()]
        );
    }

    #[test]
    fn smart_age_order_puts_unknown_history_after_known_history() {
        let old = file("old.rs", ReviewFileStatus::Modified);
        let young = file("young.rs", ReviewFileStatus::Modified);
        let new_file = file("new.rs", ReviewFileStatus::Added);
        let files = vec![new_file.clone(), young.clone(), old.clone()];
        let ages = vec![
            GitFileAge {
                file_id: new_file.id(),
                path: new_file.path.clone(),
                oldest_commit_unix: None,
            },
            GitFileAge {
                file_id: young.id(),
                path: young.path.clone(),
                oldest_commit_unix: Some(200),
            },
            GitFileAge {
                file_id: old.id(),
                path: old.path.clone(),
                oldest_commit_unix: Some(100),
            },
        ];

        assert_eq!(
            order_by_file_ages(&files, &ages),
            vec![old.id(), young.id(), new_file.id()]
        );
    }

    #[test]
    fn ai_order_validation_rejects_missing_duplicate_and_unknown_files() {
        let first = file("first.rs", ReviewFileStatus::Modified);
        let second = file("second.rs", ReviewFileStatus::Deleted);
        let files = vec![first.clone(), second.clone()];

        assert_eq!(
            validate_ai_order(&files, &[second.id(), first.id()]).unwrap(),
            vec![second.id(), first.id()]
        );
        assert!(matches!(
            validate_ai_order(&files, &[first.id()]).unwrap_err(),
            ReviewOrderingError::IncompleteOrder { .. }
        ));
        assert!(matches!(
            validate_ai_order(&files, &[first.id(), first.id()]).unwrap_err(),
            ReviewOrderingError::DuplicateFile { .. }
        ));
        assert!(matches!(
            decode_ai_order(&files, &["M missing.rs".to_string()]).unwrap_err(),
            ReviewOrderingError::UnknownFile { .. }
        ));
    }

    #[test]
    fn git_failure_display_includes_debugging_context() {
        let error = ReviewOrderingError::GitFailed {
            cwd: PathBuf::from("/repo"),
            scope: ReviewScope::HeadToWorkingTree,
            path: PathBuf::from("src/lib.rs"),
            command: "git log --follow --format=%ct -- src/lib.rs".to_string(),
            status: "128".to_string(),
            stdout: "stdout detail".to_string(),
            stderr: "stderr detail".to_string(),
        };
        let text = error.to_string();

        assert!(text.contains("src/lib.rs"));
        assert!(text.contains("HEAD -> working tree"));
        assert!(text.contains("/repo"));
        assert!(text.contains("status 128"));
        assert!(text.contains("stderr detail"));
        assert!(text.contains("stdout detail"));
    }
}
