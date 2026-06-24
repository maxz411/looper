//! The self-improving task loop: a set of tasks compiled into a linear blocker
//! chain of `plan -> (exec + review)* -> final review`, all sharing one
//! conversation so context carries forward (compaction handles growth).

use anyhow::{Result, bail};
use serde::Deserialize;

use crate::engagement::EngagementStrategy;
use crate::tree::{
    AgentKind, Blocker, Node, NodeId, ReviewPolicy, SandboxMode, Tree, default_context_window,
    default_cwd, default_max_retries,
};

/// The `loop.toml` schema. Field defaults mirror [`Tree`] so a loop inherits the
/// same values a hand-written tree would.
#[derive(Debug, Clone, Deserialize)]
pub struct WorkflowSpec {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default = "default_cwd")]
    pub cwd: std::path::PathBuf,
    #[serde(default)]
    pub sandbox: SandboxMode,
    #[serde(default)]
    pub agent: AgentKind,
    #[serde(default = "default_context_window")]
    pub context_window: u32,
    #[serde(default)]
    pub engagement: EngagementStrategy,
    #[serde(default = "default_max_retries")]
    pub max_review_retries: u32,
    pub tasks: Vec<String>,
}

impl WorkflowSpec {
    pub fn from_toml(text: &str) -> Result<WorkflowSpec> {
        let spec: WorkflowSpec = toml::from_str(text)?;
        if spec.tasks.is_empty() {
            bail!("a workflow needs at least one task");
        }
        Ok(spec)
    }

    /// Compile the workflow into a runnable linear tree.
    pub fn into_tree(self) -> Tree {
        let mut tree = Tree {
            title: self.title.clone(),
            cwd: self.cwd,
            sandbox: self.sandbox,
            context_window: self.context_window,
            agent: self.agent,
            worktrees: true,
            nodes: Vec::new(),
            ..Tree::default()
        };

        let review = ReviewPolicy {
            max_retries: self.max_review_retries,
            instructions: Some(
                "Confirm the task is fully and correctly completed and is consistent with the \
                 other tasks."
                    .to_string(),
            ),
        };

        // 1. The planning pass sees every task and plans with neighbors in mind.
        let plan_id = NodeId("1".to_string());
        tree.nodes.push(Node {
            title: Some("plan".to_string()),
            prompt: plan_prompt(&self.tasks),
            engagement: self.engagement,
            ..Node::new(plan_id.clone(), Vec::new())
        });

        // 2. Sequential exec+review nodes, each blocked by the previous.
        let mut previous = plan_id;
        for (index, task) in self.tasks.iter().enumerate() {
            let id = tree.next_id();
            tree.nodes.push(Node {
                title: Some(format!("task {}", index + 1)),
                prompt: format!("Complete task {}:\n{}", index + 1, task),
                engagement: self.engagement,
                review: Some(review.clone()),
                ..Node::new(id.clone(), vec![Blocker::Node(previous.clone())])
            });
            previous = id;
        }

        // 3. A final review over the whole sequence.
        let final_id = tree.next_id();
        tree.nodes.push(Node {
            title: Some("final review".to_string()),
            prompt: "Review the entire sequence of completed tasks for overall correctness, \
                     consistency, and completeness. Fix any remaining issues."
                .to_string(),
            engagement: self.engagement,
            ..Node::new(final_id, vec![Blocker::Node(previous)])
        });

        tree
    }
}

fn plan_prompt(tasks: &[String]) -> String {
    let mut prompt = String::from(
        "You are about to complete the following tasks in order. Produce a short plan for each \
         task that takes into account the previous and next tasks, so the work stays consistent. \
         Then wait for each task to be requested individually.\n\nTasks:\n",
    );
    for (index, task) in tasks.iter().enumerate() {
        prompt.push_str(&format!("{}. {}\n", index + 1, task));
    }
    prompt
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tree::NodeId;

    #[test]
    fn example_loop_compiles_to_linear_chain() {
        let spec = WorkflowSpec::from_toml(include_str!("../examples/loop.toml")).unwrap();
        let tree = spec.into_tree();
        // plan + 2 tasks + final review.
        assert_eq!(tree.nodes.len(), 4);
        assert!(tree.is_acyclic());
        // Each node after the first is blocked by exactly the previous one.
        for window in tree.nodes.windows(2) {
            assert_eq!(
                window[1].blockers,
                vec![Blocker::Node(window[0].id.clone())]
            );
        }
        // The plan node is a root.
        assert_eq!(tree.nodes[0].id, NodeId::from("1"));
        assert!(tree.nodes[0].blockers.is_empty());
        // Exec nodes carry a review policy; plan and final review do not.
        assert!(tree.nodes[1].review.is_some());
        assert!(tree.nodes.last().unwrap().review.is_none());
    }
}
