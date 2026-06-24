use std::fmt;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result, bail};

use crate::git;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReviewScope {
    HeadToWorkingTree,
}

impl ReviewScope {
    pub fn label(self) -> &'static str {
        match self {
            ReviewScope::HeadToWorkingTree => "HEAD -> working tree",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ReviewFileStatus {
    Added,
    Modified,
    Deleted,
    Renamed,
    Copied,
    TypeChanged,
    Untracked,
    Conflict,
}

impl ReviewFileStatus {
    pub fn label(self) -> &'static str {
        match self {
            ReviewFileStatus::Added => "added",
            ReviewFileStatus::Modified => "modified",
            ReviewFileStatus::Deleted => "deleted",
            ReviewFileStatus::Renamed => "renamed",
            ReviewFileStatus::Copied => "copied",
            ReviewFileStatus::TypeChanged => "type changed",
            ReviewFileStatus::Untracked => "untracked",
            ReviewFileStatus::Conflict => "conflict",
        }
    }

    pub fn short(self) -> &'static str {
        match self {
            ReviewFileStatus::Added => "A",
            ReviewFileStatus::Modified => "M",
            ReviewFileStatus::Deleted => "D",
            ReviewFileStatus::Renamed => "R",
            ReviewFileStatus::Copied => "C",
            ReviewFileStatus::TypeChanged => "T",
            ReviewFileStatus::Untracked => "?",
            ReviewFileStatus::Conflict => "U",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReviewFile {
    pub path: PathBuf,
    pub old_path: Option<PathBuf>,
    pub status: ReviewFileStatus,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct ReviewFileId {
    path: PathBuf,
    old_path: Option<PathBuf>,
    status: ReviewFileStatus,
}

impl ReviewFileId {
    pub fn new(path: PathBuf, old_path: Option<PathBuf>, status: ReviewFileStatus) -> Self {
        ReviewFileId {
            path,
            old_path,
            status,
        }
    }

    pub fn display_path(&self) -> String {
        match &self.old_path {
            Some(old_path) if old_path != &self.path => {
                format!("{} -> {}", old_path.display(), self.path.display())
            }
            _ => self.path.display().to_string(),
        }
    }
}

impl fmt::Display for ReviewFileId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{} {}", self.status.short(), self.display_path())
    }
}

impl ReviewFile {
    pub fn id(&self) -> ReviewFileId {
        ReviewFileId::new(self.path.clone(), self.old_path.clone(), self.status)
    }

    pub fn display_path(&self) -> String {
        match &self.old_path {
            Some(old_path) if old_path != &self.path => {
                format!("{} -> {}", old_path.display(), self.path.display())
            }
            _ => self.path.display().to_string(),
        }
    }
}

pub fn load_changed_files(cwd: &Path, scope: ReviewScope) -> Result<Vec<ReviewFile>> {
    match scope {
        ReviewScope::HeadToWorkingTree => load_head_to_working_tree(cwd),
    }
}

fn load_head_to_working_tree(cwd: &Path) -> Result<Vec<ReviewFile>> {
    let args = ["status", "--porcelain=v1", "-z", "--untracked-files=all"];
    let out = git::run_sync(cwd, &args)
        .with_context(|| format!("failed to inspect review files in {}", cwd.display()))?;
    if !out.ok {
        bail!(
            "git {} failed in {}: {}",
            args.join(" "),
            cwd.display(),
            git::detail(&out)
        );
    }
    parse_porcelain_z(out.stdout.as_bytes())
}

fn parse_porcelain_z(bytes: &[u8]) -> Result<Vec<ReviewFile>> {
    let mut files = Vec::new();
    let mut fields = bytes
        .split(|byte| *byte == 0)
        .filter(|field| !field.is_empty());

    while let Some(field) = fields.next() {
        if field.len() < 4 || field[2] != b' ' {
            bail!(
                "invalid git status --porcelain=v1 -z record: `{}`",
                String::from_utf8_lossy(field)
            );
        }

        let x = field[0] as char;
        let y = field[1] as char;
        if x == '!' && y == '!' {
            continue;
        }

        let path = decode_path(&field[3..])?;
        let status = status_from_xy(x, y);
        let old_path = if matches!(status, ReviewFileStatus::Renamed | ReviewFileStatus::Copied) {
            let Some(old_field) = fields.next() else {
                bail!(
                    "git status reported a rename/copy for `{}` without the old path",
                    path.display()
                );
            };
            Some(decode_path(old_field)?)
        } else {
            None
        };

        files.push(ReviewFile {
            path,
            old_path,
            status,
        });
    }

    files.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(files)
}

fn decode_path(bytes: &[u8]) -> Result<PathBuf> {
    let text = std::str::from_utf8(bytes)
        .with_context(|| "git status returned a non-UTF-8 path, which review mode cannot render")?;
    Ok(PathBuf::from(text))
}

fn status_from_xy(x: char, y: char) -> ReviewFileStatus {
    if x == '?' && y == '?' {
        return ReviewFileStatus::Untracked;
    }
    if is_unmerged(x, y) {
        return ReviewFileStatus::Conflict;
    }
    if x == 'R' || y == 'R' {
        return ReviewFileStatus::Renamed;
    }
    if x == 'C' || y == 'C' {
        return ReviewFileStatus::Copied;
    }
    if x == 'D' || y == 'D' {
        return ReviewFileStatus::Deleted;
    }
    if x == 'A' || y == 'A' {
        return ReviewFileStatus::Added;
    }
    if x == 'T' || y == 'T' {
        return ReviewFileStatus::TypeChanged;
    }
    ReviewFileStatus::Modified
}

fn is_unmerged(x: char, y: char) -> bool {
    matches!(
        (x, y),
        ('D', 'D') | ('A', 'U') | ('U', 'D') | ('U', 'A') | ('D', 'U') | ('A', 'A') | ('U', 'U')
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_porcelain_status_records() {
        let bytes =
            b" M src/lib.rs\0A  src/new.rs\0R  src/new_name.rs\0src/old_name.rs\0?? notes.txt\0";

        let files = parse_porcelain_z(bytes).unwrap();

        assert_eq!(
            files,
            vec![
                ReviewFile {
                    path: PathBuf::from("notes.txt"),
                    old_path: None,
                    status: ReviewFileStatus::Untracked,
                },
                ReviewFile {
                    path: PathBuf::from("src/lib.rs"),
                    old_path: None,
                    status: ReviewFileStatus::Modified,
                },
                ReviewFile {
                    path: PathBuf::from("src/new.rs"),
                    old_path: None,
                    status: ReviewFileStatus::Added,
                },
                ReviewFile {
                    path: PathBuf::from("src/new_name.rs"),
                    old_path: Some(PathBuf::from("src/old_name.rs")),
                    status: ReviewFileStatus::Renamed,
                },
            ]
        );
    }

    #[test]
    fn conflict_status_wins_over_delete_or_add() {
        assert_eq!(status_from_xy('U', 'U'), ReviewFileStatus::Conflict);
        assert_eq!(status_from_xy('A', 'A'), ReviewFileStatus::Conflict);
    }
}
