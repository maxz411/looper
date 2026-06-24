//! Agent-agnostic structured planning: ask the agent (via its JSON-schema output)
//! to turn a single prompt into a runnable graph. Backed by `Agent::plan`.

use std::path::PathBuf;

use anyhow::{Context, Result, bail};
use serde_json::{Value, json};

use crate::agent::{Agent, PlanRequest};
use crate::tree::{AgentKind, Blocker, Node, NodeId, SandboxMode, Tree};

/// Generate a tree from a freeform prompt using the agent's structured planner.
pub async fn plan_tree(
    agent: &dyn Agent,
    prompt: &str,
    cwd: PathBuf,
    sandbox: SandboxMode,
    agent_kind: AgentKind,
) -> Result<Tree> {
    if !agent.supports_plan() {
        bail!(
            "the `{}` agent cannot generate plans; use --agent codex",
            agent.name()
        );
    }

    let req = PlanRequest {
        cwd: cwd.clone(),
        sandbox,
        prompt: planner_prompt(prompt),
        schema: planner_schema(),
    };
    let value = agent.plan(req).await.context("planning failed")?;
    let mut tree = tree_from_plan(&value)?;
    tree.cwd = cwd;
    tree.sandbox = sandbox;
    tree.agent = agent_kind;
    if !tree.is_acyclic() {
        bail!("the generated plan contains a dependency cycle");
    }
    Ok(tree)
}

fn planner_prompt(user_prompt: &str) -> String {
    [
        "Plan a dependency-safe graph of prompts for coding agents working in this repository.",
        "Each node's prompt will be executed by a separate agent in this same repo.",
        "Use `blockers` to express ordering; nodes with no shared dependency may run in parallel.",
        "Prefer extracting shared contracts before parallel implementation, and include a final",
        "integration node when there is parallel work. Keep prompts direct and copy-pastable.",
        "Keep the graph compact (2 to 6 nodes). Do not emit prose outside the structured output.",
        "",
        "User request:",
        user_prompt.trim(),
    ]
    .join("\n")
}

/// Build a [`Tree`] from the planner's JSON output.
fn tree_from_plan(value: &Value) -> Result<Tree> {
    let nodes_json = value
        .get("nodes")
        .and_then(Value::as_array)
        .context("plan is missing `nodes`")?;
    if nodes_json.is_empty() {
        bail!("plan contains no nodes");
    }

    let mut tree = Tree {
        title: value
            .get("title")
            .and_then(Value::as_str)
            .map(str::to_string),
        ..Tree::default()
    };

    for node in nodes_json {
        let id = node
            .get("id")
            .and_then(Value::as_str)
            .context("plan node is missing `id`")?;
        let prompt = node
            .get("prompt")
            .and_then(Value::as_str)
            .context("plan node is missing `prompt`")?;
        let blockers = node
            .get("blockers")
            .and_then(Value::as_array)
            .map(|deps| {
                deps.iter()
                    .filter_map(|d| d.as_str().map(NodeId::from))
                    .map(Blocker::Node)
                    .collect()
            })
            .unwrap_or_default();
        tree.nodes.push(Node {
            title: node
                .get("title")
                .and_then(Value::as_str)
                .map(str::to_string),
            prompt: prompt.to_string(),
            ..Node::new(NodeId::from(id), blockers)
        });
    }

    tree.validate().context("invalid planned tree")?;
    Ok(tree)
}

/// JSON Schema constraining the planner output.
fn planner_schema() -> Value {
    json!({
        "$schema": "https://json-schema.org/draft/2020-12/schema",
        "type": "object",
        "additionalProperties": false,
        "required": ["title", "nodes"],
        "properties": {
            "title": { "type": "string", "minLength": 1, "maxLength": 80 },
            "nodes": {
                "type": "array",
                "minItems": 1,
                "maxItems": 8,
                "items": {
                    "type": "object",
                    "additionalProperties": false,
                    "required": ["id", "title", "prompt", "blockers"],
                    "properties": {
                        "id": { "type": "string", "pattern": "^[a-z0-9][a-z0-9-]{0,31}$" },
                        "title": { "type": "string", "minLength": 1, "maxLength": 80 },
                        "prompt": { "type": "string", "minLength": 1, "maxLength": 4000 },
                        "blockers": {
                            "type": "array",
                            "items": { "type": "string", "pattern": "^[a-z0-9][a-z0-9-]{0,31}$" }
                        }
                    }
                }
            }
        }
    })
}
