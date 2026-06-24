use std::path::PathBuf;
use std::sync::Arc;

use serde_json::{Value, json};

use crate::agent::Agent;
use crate::agent::structured::{StructuredError, StructuredRequest, run_structured};
use crate::review::files::{ReviewFile, ReviewFileId, ReviewScope};
use crate::review::ordering::decode_ai_order;
use crate::tree::SandboxMode;

#[derive(Debug, Clone)]
pub struct AiOrderFile {
    pub file: ReviewFile,
    pub diff_summary: Option<String>,
}

#[derive(Debug, Clone)]
pub struct AiOrderRequest {
    pub cwd: PathBuf,
    pub scope: ReviewScope,
    pub files: Vec<AiOrderFile>,
}

pub async fn request_ai_order(
    agent: Arc<dyn Agent>,
    req: AiOrderRequest,
) -> Result<Vec<ReviewFileId>, StructuredError> {
    let files = req
        .files
        .iter()
        .map(|item| item.file.clone())
        .collect::<Vec<_>>();
    let schema = ai_order_schema(files.len());
    let prompt = ai_order_prompt(req.scope, &req.files);

    run_structured(
        agent,
        StructuredRequest {
            cwd: req.cwd,
            sandbox: SandboxMode::ReadOnly,
            schema_name: "review_ai_order".to_string(),
            schema,
            prompt,
            max_attempts: 2,
        },
        move |value| decode_ai_order_value(&files, value),
    )
    .await
}

fn decode_ai_order_value(files: &[ReviewFile], value: Value) -> Result<Vec<ReviewFileId>, String> {
    let values = value
        .get("file_ids")
        .and_then(Value::as_array)
        .ok_or_else(|| "structured response is missing array `file_ids`".to_string())?;
    let mut ids = Vec::with_capacity(values.len());
    for value in values {
        let id = value
            .as_str()
            .ok_or_else(|| "every `file_ids` item must be a string".to_string())?;
        ids.push(id.to_string());
    }
    decode_ai_order(files, &ids).map_err(|error| error.to_string())
}

fn ai_order_schema(file_count: usize) -> Value {
    json!({
        "$schema": "https://json-schema.org/draft/2020-12/schema",
        "type": "object",
        "additionalProperties": false,
        "required": ["file_ids"],
        "properties": {
            "file_ids": {
                "type": "array",
                "minItems": file_count,
                "maxItems": file_count,
                "uniqueItems": true,
                "items": { "type": "string" }
            }
        }
    })
}

fn ai_order_prompt(scope: ReviewScope, files: &[AiOrderFile]) -> String {
    let mut sections = vec![
        "Choose the best order for reviewing the current code diff.".to_string(),
        format!("Review scope: {}", scope.label()),
        "Return every file id exactly once in the order a human reviewer should inspect them. Do not invent ids, omit files, or include duplicates.".to_string(),
        "File ids are exact strings. Use the `id` values below, not paths alone.".to_string(),
    ];

    let mut file_lines = Vec::new();
    for item in files {
        let file = &item.file;
        let old_path = file
            .old_path
            .as_ref()
            .map(|path| path.display().to_string())
            .unwrap_or_else(|| "-".to_string());
        let diff_summary = item
            .diff_summary
            .as_deref()
            .unwrap_or("diff summary unavailable");
        file_lines.push(format!(
            "- id: {:?}\n  path: {}\n  old_path: {}\n  status: {}\n  diff: {}",
            file.id().to_string(),
            file.path.display(),
            old_path,
            file.status.label(),
            diff_summary
        ));
    }
    sections.push(format!("Review files:\n{}", file_lines.join("\n")));
    sections.join("\n\n")
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use super::*;
    use crate::review::files::ReviewFileStatus;

    fn file(path: &str) -> ReviewFile {
        ReviewFile {
            path: PathBuf::from(path),
            old_path: None,
            status: ReviewFileStatus::Modified,
        }
    }

    #[test]
    fn decodes_complete_file_id_list() {
        let first = file("first.rs");
        let second = file("second.rs");
        let value = json!({
            "file_ids": [second.id().to_string(), first.id().to_string()]
        });

        assert_eq!(
            decode_ai_order_value(&[first.clone(), second.clone()], value).unwrap(),
            vec![second.id(), first.id()]
        );
    }

    #[test]
    fn prompt_uses_exact_file_ids_and_metadata() {
        let prompt = ai_order_prompt(
            ReviewScope::HeadToWorkingTree,
            &[AiOrderFile {
                file: file("src/lib.rs"),
                diff_summary: Some("text diff: 3 rows".to_string()),
            }],
        );

        assert!(prompt.contains("id: \"M src/lib.rs\""));
        assert!(prompt.contains("status: modified"));
        assert!(prompt.contains("text diff: 3 rows"));
        assert!(prompt.contains("Return every file id exactly once"));
    }
}
