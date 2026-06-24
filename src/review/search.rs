use std::path::{Path, PathBuf};
use std::process::Command;

use anyhow::{Context, Result, bail};
use serde_json::Value;

use crate::review::files::ReviewFile;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RgMatch {
    pub path: PathBuf,
    pub line_number: u64,
    pub column: Option<u64>,
    pub preview: String,
}

pub fn search_files(cwd: &Path, query: &str, files: &[ReviewFile]) -> Result<Vec<RgMatch>> {
    let query = query.trim();
    if query.is_empty() {
        bail!("ripgrep query is empty");
    }
    if files.is_empty() {
        return Ok(Vec::new());
    }

    let mut command = Command::new("rg");
    command
        .arg("--json")
        .arg("--line-number")
        .arg("--column")
        .arg("--")
        .arg(query)
        .current_dir(cwd);
    for file in files {
        command.arg(&file.path);
    }

    let output = command
        .output()
        .with_context(|| format!("failed to run rg --json in {}", cwd.display()))?;
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);

    if !output.status.success() && output.status.code() != Some(1) {
        bail!(
            "rg --json failed in {} for query `{}`: {}",
            cwd.display(),
            query,
            stderr.trim()
        );
    }

    parse_rg_json(&stdout, query)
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
}
