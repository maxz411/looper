use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::process::Command;

use anyhow::{Context, Result, bail};
use serde_json::Value;

use crate::review::files::{ReviewFile, ReviewFileId};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RgMatch {
    pub path: PathBuf,
    pub line_number: u64,
    pub column: Option<u64>,
    pub preview: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReviewSearchResult {
    pub file_id: ReviewFileId,
    pub path: PathBuf,
    pub line_number: Option<u64>,
    pub column: Option<u64>,
    pub preview: String,
    pub score: usize,
}

pub fn search_review_files(
    cwd: &Path,
    files: &[ReviewFile],
    query: &str,
) -> Result<Vec<ReviewSearchResult>> {
    let matches = search_files(cwd, query, files)?;
    Ok(rank_review_matches(files, &matches, query))
}

pub fn search_files(cwd: &Path, query: &str, files: &[ReviewFile]) -> Result<Vec<RgMatch>> {
    let query = query.trim();
    if query.is_empty() {
        bail!("ripgrep query is empty");
    }
    let searchable = files
        .iter()
        .filter(|file| cwd.join(&file.path).is_file())
        .collect::<Vec<_>>();
    if searchable.is_empty() {
        return Ok(Vec::new());
    }

    let command_shape = format!(
        "rg --json --line-number --column -- {query} <{} review files>",
        searchable.len()
    );
    let mut command = Command::new("rg");
    command
        .arg("--json")
        .arg("--line-number")
        .arg("--column")
        .arg("--")
        .arg(query)
        .current_dir(cwd);
    for file in searchable {
        command.arg(&file.path);
    }

    let output = command
        .output()
        .with_context(|| format!("failed to run `{command_shape}` in {}", cwd.display()))?;
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);

    if !output.status.success() && output.status.code() != Some(1) {
        let status = output
            .status
            .code()
            .map_or_else(|| "signal".to_string(), |code| code.to_string());
        bail!(
            "`{}` failed in {} with status {}: {}",
            command_shape,
            cwd.display(),
            status,
            stderr.trim()
        );
    }

    parse_rg_json(&stdout, query)
}

fn rank_review_matches(
    files: &[ReviewFile],
    matches: &[RgMatch],
    query: &str,
) -> Vec<ReviewSearchResult> {
    let order = files
        .iter()
        .enumerate()
        .map(|(index, file)| (file.path.clone(), (file.id(), index)))
        .collect::<HashMap<_, _>>();
    let mut seen = HashSet::new();
    let mut results = Vec::new();

    for item in matches {
        if !seen.insert(item.path.clone()) {
            continue;
        }
        let Some((file_id, score)) = order.get(&item.path).cloned() else {
            continue;
        };
        results.push(ReviewSearchResult {
            file_id,
            path: item.path.clone(),
            line_number: Some(item.line_number),
            column: item.column,
            preview: item.preview.clone(),
            score,
        });
    }

    let query = query.trim();
    if !query.is_empty() {
        for (index, file) in files.iter().enumerate() {
            if seen.contains(&file.path) {
                continue;
            }
            let display = file.display_path();
            if display.contains(query) {
                seen.insert(file.path.clone());
                results.push(ReviewSearchResult {
                    file_id: file.id(),
                    path: file.path.clone(),
                    line_number: None,
                    column: None,
                    preview: format!("path: {display}"),
                    score: index,
                });
            }
        }
    }

    results
}

fn parse_rg_json(stdout: &str, query: &str) -> Result<Vec<RgMatch>> {
    let mut matches = Vec::new();
    for (index, line) in stdout.lines().enumerate() {
        if line.trim().is_empty() {
            continue;
        }
        let value: Value = serde_json::from_str(line).with_context(|| {
            format!(
                "failed to parse rg --json line {} for query `{}`: {}",
                index + 1,
                query,
                line
            )
        })?;
        if value.get("type").and_then(Value::as_str) != Some("match") {
            continue;
        }
        let data = value
            .get("data")
            .ok_or_else(|| anyhow::anyhow!("rg match event missing data: {line}"))?;
        let path = text_field(data, &["path", "text"])
            .ok_or_else(|| anyhow::anyhow!("rg match event missing path.text: {line}"))?;
        let preview = text_field(data, &["lines", "text"])
            .unwrap_or_default()
            .trim_end_matches(['\n', '\r'])
            .to_string();
        let line_number = data
            .get("line_number")
            .and_then(Value::as_u64)
            .ok_or_else(|| anyhow::anyhow!("rg match event missing line_number: {line}"))?;
        let column = data
            .get("submatches")
            .and_then(Value::as_array)
            .and_then(|items| items.first())
            .and_then(|item| item.get("start"))
            .and_then(Value::as_u64)
            .map(|zero_based| zero_based + 1);

        matches.push(RgMatch {
            path: PathBuf::from(path),
            line_number,
            column,
            preview,
        });
    }
    Ok(matches)
}

fn text_field<'a>(value: &'a Value, path: &[&str]) -> Option<&'a str> {
    let mut current = value;
    for segment in path {
        current = current.get(*segment)?;
    }
    current.as_str()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::review::files::ReviewFileStatus;

    #[test]
    fn parses_match_events_only() {
        let json = r#"{"type":"begin","data":{"path":{"text":"src/lib.rs"}}}
{"type":"match","data":{"path":{"text":"src/lib.rs"},"lines":{"text":"let review = true;\n"},"line_number":12,"submatches":[{"match":{"text":"review"},"start":4,"end":10}]}}
{"type":"end","data":{"path":{"text":"src/lib.rs"}}}"#;

        let matches = parse_rg_json(json, "review").unwrap();

        assert_eq!(
            matches,
            vec![RgMatch {
                path: PathBuf::from("src/lib.rs"),
                line_number: 12,
                column: Some(5),
                preview: "let review = true;".to_string(),
            }]
        );
    }

    #[test]
    fn ranks_first_match_per_file_and_adds_path_matches() {
        let files = vec![
            ReviewFile {
                path: PathBuf::from("src/first.rs"),
                old_path: None,
                status: ReviewFileStatus::Modified,
            },
            ReviewFile {
                path: PathBuf::from("deleted_target.rs"),
                old_path: None,
                status: ReviewFileStatus::Deleted,
            },
        ];
        let matches = vec![
            RgMatch {
                path: PathBuf::from("src/first.rs"),
                line_number: 3,
                column: Some(7),
                preview: "needle();".to_string(),
            },
            RgMatch {
                path: PathBuf::from("src/first.rs"),
                line_number: 8,
                column: Some(1),
                preview: "needle_again();".to_string(),
            },
        ];

        let results = rank_review_matches(&files, &matches, "target");

        assert_eq!(
            results,
            vec![
                ReviewSearchResult {
                    file_id: files[0].id(),
                    path: PathBuf::from("src/first.rs"),
                    line_number: Some(3),
                    column: Some(7),
                    preview: "needle();".to_string(),
                    score: 0,
                },
                ReviewSearchResult {
                    file_id: files[1].id(),
                    path: PathBuf::from("deleted_target.rs"),
                    line_number: None,
                    column: None,
                    preview: "path: deleted_target.rs".to_string(),
                    score: 1,
                },
            ]
        );
    }
}
