use crate::review::files::{ReviewFile, ReviewScope};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReviewChatRole {
    User,
    Assistant,
    System,
}

impl ReviewChatRole {
    fn label(self) -> &'static str {
        match self {
            ReviewChatRole::User => "user",
            ReviewChatRole::Assistant => "assistant",
            ReviewChatRole::System => "system",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReviewChatMessage {
    pub role: ReviewChatRole,
    pub text: String,
}

pub struct ReviewChatPrompt<'a> {
    pub scope: ReviewScope,
    pub selected_file: Option<&'a ReviewFile>,
    pub recent_messages: &'a [ReviewChatMessage],
    pub user_message: &'a str,
    pub include_history: bool,
}

pub fn build_review_prompt(input: ReviewChatPrompt<'_>) -> String {
    let mut prompt = String::new();
    prompt.push_str("You are helping review a code diff from inside Looper review mode.\n");
    prompt.push_str(
        "You are in read-only mode. Inspect the repository if needed, but do not edit files.\n",
    );
    prompt.push_str("Keep answers concise, concrete, and grounded in the codebase.\n\n");
    prompt.push_str(&format!("Review scope: {}\n", input.scope.label()));
    match input.selected_file {
        Some(file) => {
            prompt.push_str(&format!("Selected file: {}\n", file.display_path()));
            prompt.push_str(&format!("Selected file status: {}\n", file.status.label()));
        }
        None => prompt.push_str("Selected file: none\n"),
    }

    if input.include_history {
        let history = input
            .recent_messages
            .iter()
            .rev()
            .take(8)
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
            .collect::<Vec<_>>();
        if !history.is_empty() {
            prompt.push_str("\nRecent review chat:\n");
            for message in history {
                prompt.push_str(message.role.label());
                prompt.push_str(": ");
                prompt.push_str(message.text.trim());
                prompt.push('\n');
            }
        }
    }

    prompt.push_str("\nUser question:\n");
    prompt.push_str(input.user_message.trim());
    prompt
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::review::files::{ReviewFileStatus, ReviewScope};
    use std::path::PathBuf;

    #[test]
    fn prompt_includes_scope_selected_file_and_history_when_requested() {
        let file = ReviewFile {
            path: PathBuf::from("src/lib.rs"),
            old_path: None,
            status: ReviewFileStatus::Modified,
        };
        let prompt = build_review_prompt(ReviewChatPrompt {
            scope: ReviewScope::HeadToWorkingTree,
            selected_file: Some(&file),
            recent_messages: &[ReviewChatMessage {
                role: ReviewChatRole::Assistant,
                text: "Earlier context".to_string(),
            }],
            user_message: "What should I look at first?",
            include_history: true,
        });

        assert!(prompt.contains("Review scope: HEAD -> working tree"));
        assert!(prompt.contains("Selected file: src/lib.rs"));
        assert!(prompt.contains("assistant: Earlier context"));
        assert!(prompt.contains("What should I look at first?"));
    }
}
