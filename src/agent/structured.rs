use std::fmt;
use std::path::PathBuf;
use std::sync::Arc;

use serde_json::Value;

use super::{Agent, PlanRequest, ResponseRequest};
use crate::tree::SandboxMode;

#[derive(Debug, Clone)]
pub struct StructuredRequest {
    pub cwd: PathBuf,
    pub sandbox: SandboxMode,
    pub schema_name: String,
    pub schema: Value,
    pub prompt: String,
    pub max_attempts: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StructuredAttempt {
    pub raw_output_excerpt: String,
    pub error: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StructuredError {
    AgentFailed {
        agent_name: String,
        cwd: PathBuf,
        schema_name: String,
        attempt: usize,
        error: String,
    },
    Exhausted {
        agent_name: String,
        cwd: PathBuf,
        schema_name: String,
        attempts: usize,
        raw_output_excerpt: String,
        error: String,
        attempt_errors: Vec<StructuredAttempt>,
    },
}

impl fmt::Display for StructuredError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            StructuredError::AgentFailed {
                agent_name,
                cwd,
                schema_name,
                attempt,
                error,
            } => write!(
                f,
                "{agent_name} structured request `{schema_name}` failed on attempt {attempt} in {}: {error}",
                cwd.display()
            ),
            StructuredError::Exhausted {
                agent_name,
                cwd,
                schema_name,
                attempts,
                raw_output_excerpt,
                error,
                ..
            } => write!(
                f,
                "{agent_name} structured request `{schema_name}` failed after {attempts} attempt{} in {}: {error}; raw output excerpt: {}",
                plural(*attempts),
                cwd.display(),
                raw_output_excerpt
            ),
        }
    }
}

impl std::error::Error for StructuredError {}

pub async fn run_structured<T, F>(
    agent: Arc<dyn Agent>,
    req: StructuredRequest,
    validate: F,
) -> Result<T, StructuredError>
where
    F: Fn(Value) -> Result<T, String>,
{
    let attempts = req.max_attempts.max(1);
    let mut previous_error = None;
    let mut attempt_errors = Vec::new();

    for attempt in 1..=attempts {
        let prompt = prompt_for_attempt(&req, previous_error.as_deref());
        let (value, raw_output) = match run_attempt(agent.as_ref(), &req, prompt).await {
            AttemptResult::Ready { value, raw_output } => (value, raw_output),
            AttemptResult::Invalid { raw_output, error } => {
                previous_error = Some(error.clone());
                attempt_errors.push(StructuredAttempt {
                    raw_output_excerpt: excerpt(&raw_output),
                    error,
                });
                continue;
            }
            AttemptResult::AgentFailed { error } => {
                return Err(StructuredError::AgentFailed {
                    agent_name: agent.name().to_string(),
                    cwd: req.cwd,
                    schema_name: req.schema_name,
                    attempt,
                    error,
                });
            }
        };

        match validate(value) {
            Ok(decoded) => return Ok(decoded),
            Err(error) => {
                previous_error = Some(error.clone());
                attempt_errors.push(StructuredAttempt {
                    raw_output_excerpt: excerpt(&raw_output),
                    error,
                });
            }
        }
    }

    let last = attempt_errors.last().cloned().unwrap_or(StructuredAttempt {
        raw_output_excerpt: String::new(),
        error: "structured request produced no attempts".to_string(),
    });
    Err(StructuredError::Exhausted {
        agent_name: agent.name().to_string(),
        cwd: req.cwd,
        schema_name: req.schema_name,
        attempts,
        raw_output_excerpt: last.raw_output_excerpt,
        error: last.error,
        attempt_errors,
    })
}

enum AttemptResult {
    Ready { value: Value, raw_output: String },
    Invalid { raw_output: String, error: String },
    AgentFailed { error: String },
}

async fn run_attempt(agent: &dyn Agent, req: &StructuredRequest, prompt: String) -> AttemptResult {
    if agent.supports_plan() {
        match agent
            .plan(PlanRequest {
                cwd: req.cwd.clone(),
                sandbox: req.sandbox,
                prompt,
                schema: req.schema.clone(),
            })
            .await
        {
            Ok(value) => AttemptResult::Ready {
                raw_output: serde_json::to_string(&value).unwrap_or_else(|_| value.to_string()),
                value,
            },
            Err(error) => AttemptResult::AgentFailed {
                error: format!("{error:#}"),
            },
        }
    } else {
        match agent
            .respond(ResponseRequest {
                cwd: req.cwd.clone(),
                prompt,
            })
            .await
        {
            Ok(raw_output) => match parse_json_value(&raw_output) {
                Ok(value) => AttemptResult::Ready { value, raw_output },
                Err(error) => AttemptResult::Invalid { raw_output, error },
            },
            Err(error) => AttemptResult::AgentFailed {
                error: format!("{error:#}"),
            },
        }
    }
}

fn prompt_for_attempt(req: &StructuredRequest, previous_error: Option<&str>) -> String {
    let schema =
        serde_json::to_string_pretty(&req.schema).unwrap_or_else(|_| req.schema.to_string());
    let mut prompt = format!(
        "{}\n\nStructured output contract `{}`:\n{}\n\nReturn only valid JSON for this contract. Do not include markdown fences or prose.",
        req.prompt.trim(),
        req.schema_name,
        schema
    );
    if let Some(error) = previous_error {
        prompt.push_str(&format!(
            "\n\nThe previous structured response failed to parse or validate:\n{error}\n\nTry again with valid structured output only."
        ));
    }
    prompt
}

fn parse_json_value(raw: &str) -> Result<Value, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("empty structured output".to_string());
    }
    if let Ok(value) = serde_json::from_str(trimmed) {
        return Ok(value);
    }
    for (open, close) in [('{', '}'), ('[', ']')] {
        if let (Some(start), Some(end)) = (trimmed.find(open), trimmed.rfind(close)) {
            if start <= end {
                let candidate = &trimmed[start..=end];
                return serde_json::from_str(candidate).map_err(|error| {
                    format!("invalid JSON for extracted structured output: {error}")
                });
            }
        }
    }
    Err("structured response did not contain a JSON object or array".to_string())
}

fn excerpt(text: &str) -> String {
    const MAX: usize = 800;
    let trimmed = text.trim();
    if trimmed.chars().count() <= MAX {
        return trimmed.to_string();
    }
    let mut out = trimmed.chars().take(MAX - 3).collect::<String>();
    out.push_str("...");
    out
}

fn plural(count: usize) -> &'static str {
    if count == 1 { "" } else { "s" }
}

#[cfg(test)]
mod tests {
    use std::collections::VecDeque;
    use std::sync::Mutex;

    use anyhow::{Result, anyhow};
    use serde_json::json;

    use super::*;
    use crate::agent::{AgentOutcome, AgentRequest, EventSink};

    struct MockAgent {
        supports_plan: bool,
        responses: Mutex<VecDeque<Result<String>>>,
        plans: Mutex<VecDeque<Result<Value>>>,
        prompts: Mutex<Vec<String>>,
    }

    impl MockAgent {
        fn responses(items: Vec<Result<String>>) -> Arc<Self> {
            Arc::new(MockAgent {
                supports_plan: false,
                responses: Mutex::new(items.into()),
                plans: Mutex::new(VecDeque::new()),
                prompts: Mutex::new(Vec::new()),
            })
        }

        fn plans(items: Vec<Result<Value>>) -> Arc<Self> {
            Arc::new(MockAgent {
                supports_plan: true,
                responses: Mutex::new(VecDeque::new()),
                plans: Mutex::new(items.into()),
                prompts: Mutex::new(Vec::new()),
            })
        }

        fn prompts(&self) -> Vec<String> {
            self.prompts.lock().unwrap().clone()
        }
    }

    #[async_trait::async_trait]
    impl Agent for MockAgent {
        fn name(&self) -> &'static str {
            "mock"
        }

        fn supports_resume(&self) -> bool {
            false
        }

        fn supports_plan(&self) -> bool {
            self.supports_plan
        }

        async fn engage(&self, _req: AgentRequest, _sink: EventSink) -> Result<AgentOutcome> {
            unreachable!("structured tests call plan/respond directly")
        }

        async fn plan(&self, req: PlanRequest) -> Result<Value> {
            self.prompts.lock().unwrap().push(req.prompt);
            self.plans
                .lock()
                .unwrap()
                .pop_front()
                .unwrap_or_else(|| Err(anyhow!("no planned response")))
        }

        async fn respond(&self, req: ResponseRequest) -> Result<String> {
            self.prompts.lock().unwrap().push(req.prompt);
            self.responses
                .lock()
                .unwrap()
                .pop_front()
                .unwrap_or_else(|| Err(anyhow!("no text response")))
        }
    }

    fn request(max_attempts: usize) -> StructuredRequest {
        StructuredRequest {
            cwd: PathBuf::from("/repo"),
            sandbox: SandboxMode::ReadOnly,
            schema_name: "test_schema".to_string(),
            schema: json!({
                "type": "object",
                "required": ["value"],
                "properties": {
                    "value": { "type": "integer" }
                }
            }),
            prompt: "Return the value.".to_string(),
            max_attempts,
        }
    }

    fn value_validator(value: Value) -> Result<i64, String> {
        value
            .get("value")
            .and_then(Value::as_i64)
            .ok_or_else(|| "missing integer `value`".to_string())
    }

    #[tokio::test]
    async fn parses_valid_json_response() {
        let agent = MockAgent::responses(vec![Ok("{\"value\": 7}".to_string())]);

        let value = run_structured(agent, request(1), value_validator)
            .await
            .unwrap();

        assert_eq!(value, 7);
    }

    #[tokio::test]
    async fn retries_parse_and_validation_failures_with_the_error() {
        let agent = MockAgent::responses(vec![
            Ok("not json".to_string()),
            Ok("{\"value\": 9}".to_string()),
        ]);

        let value = run_structured(agent.clone(), request(2), value_validator)
            .await
            .unwrap();

        let prompts = agent.prompts();
        assert_eq!(value, 9);
        assert_eq!(prompts.len(), 2);
        assert!(prompts[1].contains("failed to parse or validate"));
        assert!(prompts[1].contains("structured response did not contain"));
        assert!(prompts[1].contains("Try again with valid structured output only"));
    }

    #[tokio::test]
    async fn uses_plan_when_supported() {
        let agent = MockAgent::plans(vec![Ok(json!({ "value": 11 }))]);

        let value = run_structured(agent, request(1), value_validator)
            .await
            .unwrap();

        assert_eq!(value, 11);
    }

    #[tokio::test]
    async fn exhausted_error_includes_last_error_and_raw_excerpt() {
        let agent = MockAgent::responses(vec![Ok("{\"wrong\": true}".to_string())]);

        let error = run_structured(agent, request(1), value_validator)
            .await
            .unwrap_err();

        assert!(error.to_string().contains("missing integer `value`"));
        assert!(error.to_string().contains("{\"wrong\": true}"));
    }
}
