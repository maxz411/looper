use std::path::Path;

use anyhow::{Context, Result, bail};

use crate::git;
use crate::review::files::{ReviewFile, ReviewFileStatus, ReviewScope};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileDiff {
    pub file: ReviewFile,
    pub scope: ReviewScope,
    pub kind: FileDiffKind,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FileDiffKind {
    Text {
        rows: Vec<SideBySideRow>,
        notice: Option<String>,
    },
    Binary {
        message: String,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DiffRowKind {
    Context,
    Added,
    Removed,
    Modified,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SideBySideRow {
    pub old_line: Option<u32>,
    pub new_line: Option<u32>,
    pub old_text: String,
    pub new_text: String,
    pub kind: DiffRowKind,
}

pub fn load_file_diff(cwd: &Path, scope: ReviewScope, file: &ReviewFile) -> Result<FileDiff> {
    match file.status {
        ReviewFileStatus::Untracked => load_untracked_diff(cwd, scope, file),
        _ => load_git_diff(cwd, scope, file),
    }
}

fn load_untracked_diff(cwd: &Path, scope: ReviewScope, file: &ReviewFile) -> Result<FileDiff> {
    let absolute = cwd.join(&file.path);
    let bytes = std::fs::read(&absolute)
        .with_context(|| format!("failed to read untracked file {}", absolute.display()))?;
    if bytes.contains(&0) {
        return Ok(FileDiff {
            file: file.clone(),
            scope,
            kind: FileDiffKind::Binary {
                message: format!(
                    "{} is untracked and appears to be binary",
                    file.path.display()
                ),
            },
        });
    }

    let text = match String::from_utf8(bytes) {
        Ok(text) => text,
        Err(_) => {
            return Ok(FileDiff {
                file: file.clone(),
                scope,
                kind: FileDiffKind::Binary {
                    message: format!(
                        "{} is untracked and is not valid UTF-8",
                        file.path.display()
                    ),
                },
            });
        }
    };

    let rows = text
        .lines()
        .enumerate()
        .map(|(index, line)| SideBySideRow {
            old_line: None,
            new_line: Some(index as u32 + 1),
            old_text: String::new(),
            new_text: line.to_string(),
            kind: DiffRowKind::Added,
        })
        .collect::<Vec<_>>();
    let notice = rows.is_empty().then(|| "untracked empty file".to_string());

    Ok(FileDiff {
        file: file.clone(),
        scope,
        kind: FileDiffKind::Text { rows, notice },
    })
}

fn load_git_diff(cwd: &Path, scope: ReviewScope, file: &ReviewFile) -> Result<FileDiff> {
    let mut args = vec![
        "diff".to_string(),
        "--no-ext-diff".to_string(),
        "--no-color".to_string(),
        "--find-renames".to_string(),
        "HEAD".to_string(),
        "--".to_string(),
    ];
    if let Some(old_path) = &file.old_path {
        args.push(old_path.to_string_lossy().into_owned());
    }
    args.push(file.path.to_string_lossy().into_owned());

    let refs = args.iter().map(String::as_str).collect::<Vec<_>>();
    let out = git::run_sync(cwd, &refs)
        .with_context(|| format!("failed to load diff for {}", file.path.display()))?;
    if !out.ok {
        bail!(
            "git {} failed in {}: {}",
            args.join(" "),
            cwd.display(),
            git::detail(&out)
        );
    }

    if out
        .stdout
        .lines()
        .any(|line| line.starts_with("Binary files "))
    {
        return Ok(FileDiff {
            file: file.clone(),
            scope,
            kind: FileDiffKind::Binary {
                message: out.stdout.trim().to_string(),
            },
        });
    }

    let rows = parse_unified_diff(&out.stdout)
        .with_context(|| format!("failed to parse git diff for {}", file.path.display()))?;
    let notice = rows
        .is_empty()
        .then(|| format!("no textual diff for {}", file.path.display()));

    Ok(FileDiff {
        file: file.clone(),
        scope,
        kind: FileDiffKind::Text { rows, notice },
    })
}

pub fn parse_unified_diff(text: &str) -> Result<Vec<SideBySideRow>> {
    let mut parser = DiffParser::default();
    for line in text.lines() {
        if line.starts_with("@@ ") {
            parser.flush_changes();
            let (old_start, new_start) = parse_hunk_header(line)?;
            parser.old_line = old_start;
            parser.new_line = new_start;
            parser.in_hunk = true;
            continue;
        }
        if !parser.in_hunk {
            continue;
        }

        match line.as_bytes().first().copied() {
            Some(b' ') => {
                parser.flush_changes();
                let text = line[1..].to_string();
                parser.rows.push(SideBySideRow {
                    old_line: nonzero_line(parser.old_line),
                    new_line: nonzero_line(parser.new_line),
                    old_text: text.clone(),
                    new_text: text,
                    kind: DiffRowKind::Context,
                });
                parser.old_line = parser.old_line.saturating_add(1);
                parser.new_line = parser.new_line.saturating_add(1);
            }
            Some(b'-') => {
                parser.pending_removed.push((
                    parser.old_line,
                    line.get(1..).unwrap_or_default().to_string(),
                ));
                parser.old_line = parser.old_line.saturating_add(1);
            }
            Some(b'+') => {
                parser.pending_added.push((
                    parser.new_line,
                    line.get(1..).unwrap_or_default().to_string(),
                ));
                parser.new_line = parser.new_line.saturating_add(1);
            }
            Some(b'\\') => {}
            _ => {
                parser.flush_changes();
                parser.in_hunk = false;
            }
        }
    }
    parser.flush_changes();
    Ok(parser.rows)
}

#[derive(Default)]
struct DiffParser {
    rows: Vec<SideBySideRow>,
    in_hunk: bool,
    old_line: u32,
    new_line: u32,
    pending_removed: Vec<(u32, String)>,
    pending_added: Vec<(u32, String)>,
}

impl DiffParser {
    fn flush_changes(&mut self) {
        let max = self.pending_removed.len().max(self.pending_added.len());
        for index in 0..max {
            let removed = self.pending_removed.get(index);
            let added = self.pending_added.get(index);
            let kind = match (removed, added) {
                (Some(_), Some(_)) => DiffRowKind::Modified,
                (Some(_), None) => DiffRowKind::Removed,
                (None, Some(_)) => DiffRowKind::Added,
                (None, None) => continue,
            };
            self.rows.push(SideBySideRow {
                old_line: removed.map(|(line, _)| *line).and_then(nonzero_line),
                new_line: added.map(|(line, _)| *line).and_then(nonzero_line),
                old_text: removed.map(|(_, text)| text.clone()).unwrap_or_default(),
                new_text: added.map(|(_, text)| text.clone()).unwrap_or_default(),
                kind,
            });
        }
        self.pending_removed.clear();
        self.pending_added.clear();
    }
}

fn nonzero_line(line: u32) -> Option<u32> {
    (line > 0).then_some(line)
}

fn parse_hunk_header(line: &str) -> Result<(u32, u32)> {
    let mut old_start = None;
    let mut new_start = None;
    for part in line.split_whitespace() {
        if let Some(range) = part.strip_prefix('-') {
            old_start = Some(parse_range_start(range, line)?);
        } else if let Some(range) = part.strip_prefix('+') {
            new_start = Some(parse_range_start(range, line)?);
        }
    }
    match (old_start, new_start) {
        (Some(old), Some(new)) => Ok((old, new)),
        _ => bail!("invalid unified diff hunk header `{line}`"),
    }
}

fn parse_range_start(range: &str, header: &str) -> Result<u32> {
    range
        .split(',')
        .next()
        .unwrap_or(range)
        .parse::<u32>()
        .with_context(|| format!("invalid line range in hunk header `{header}`"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_side_by_side_rows() {
        let diff = "\
diff --git a/src/lib.rs b/src/lib.rs
@@ -1,3 +1,4 @@
 fn main() {
-    old_call();
+    new_call();
+    extra();
 }
";

        let rows = parse_unified_diff(diff).unwrap();

        assert_eq!(
            rows,
            vec![
                SideBySideRow {
                    old_line: Some(1),
                    new_line: Some(1),
                    old_text: "fn main() {".to_string(),
                    new_text: "fn main() {".to_string(),
                    kind: DiffRowKind::Context,
                },
                SideBySideRow {
                    old_line: Some(2),
                    new_line: Some(2),
                    old_text: "    old_call();".to_string(),
                    new_text: "    new_call();".to_string(),
                    kind: DiffRowKind::Modified,
                },
                SideBySideRow {
                    old_line: None,
                    new_line: Some(3),
                    old_text: String::new(),
                    new_text: "    extra();".to_string(),
                    kind: DiffRowKind::Added,
                },
                SideBySideRow {
                    old_line: Some(3),
                    new_line: Some(4),
                    old_text: "}".to_string(),
                    new_text: "}".to_string(),
                    kind: DiffRowKind::Context,
                },
            ]
        );
    }

    #[test]
    fn parses_deleted_file_rows() {
        let diff = "\
diff --git a/old.txt b/old.txt
@@ -1,2 +0,0 @@
-one
-two
";

        let rows = parse_unified_diff(diff).unwrap();

        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].old_line, Some(1));
        assert_eq!(rows[0].new_line, None);
        assert_eq!(rows[0].kind, DiffRowKind::Removed);
    }
}
