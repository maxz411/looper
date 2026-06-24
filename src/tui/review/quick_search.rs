use crate::review::files::ReviewFileId;
use crate::review::search::ReviewSearchResult;

use super::LoadState;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct QuickSearchState {
    pub query: String,
    pub results: LoadState<Vec<ReviewSearchResult>>,
    pub selected: usize,
    pub request_id: u64,
    pub opened_by_held_space: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum QuickSearchAccept {
    Select(ReviewFileId),
    EmptyQuery,
    NoResults,
    Pending,
    Failed(String),
}

impl QuickSearchState {
    pub fn new(request_id: u64, opened_by_held_space: bool) -> Self {
        QuickSearchState {
            query: String::new(),
            results: LoadState::Idle,
            selected: 0,
            request_id,
            opened_by_held_space,
        }
    }

    pub fn insert_char(&mut self, ch: char) {
        self.query.push(ch);
        self.selected = 0;
    }

    pub fn backspace(&mut self) {
        self.query.pop();
        self.selected = 0;
    }

    pub fn start_request(&mut self, request_id: u64) {
        self.request_id = request_id;
        self.selected = 0;
        self.results = if self.query.trim().is_empty() {
            LoadState::Idle
        } else {
            LoadState::Loading
        };
    }

    pub fn apply_results(
        &mut self,
        request_id: u64,
        result: Result<Vec<ReviewSearchResult>, String>,
    ) -> bool {
        if request_id != self.request_id {
            return false;
        }
        self.results = match result {
            Ok(results) => LoadState::Ready(results),
            Err(error) => LoadState::Failed(error),
        };
        self.selected = 0;
        true
    }

    pub fn move_selection(&mut self, delta: isize) {
        let count = match &self.results {
            LoadState::Ready(results) => results.len(),
            _ => 0,
        };
        if count == 0 {
            return;
        }
        let current = self.selected as isize;
        self.selected = (current + delta).clamp(0, count.saturating_sub(1) as isize) as usize;
    }

    pub fn accept(&self) -> QuickSearchAccept {
        if self.query.trim().is_empty() {
            return QuickSearchAccept::EmptyQuery;
        }
        match &self.results {
            LoadState::Ready(results) => results
                .get(self.selected)
                .map(|result| QuickSearchAccept::Select(result.file_id.clone()))
                .unwrap_or(QuickSearchAccept::NoResults),
            LoadState::Failed(error) => QuickSearchAccept::Failed(error.clone()),
            LoadState::Loading => QuickSearchAccept::Pending,
            LoadState::Idle => QuickSearchAccept::NoResults,
        }
    }
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use super::*;
    use crate::review::files::{ReviewFile, ReviewFileStatus};

    fn result(path: &str) -> ReviewSearchResult {
        let file = ReviewFile {
            path: PathBuf::from(path),
            old_path: None,
            status: ReviewFileStatus::Modified,
        };
        ReviewSearchResult {
            file_id: file.id(),
            path: PathBuf::from(path),
            line_number: Some(1),
            column: Some(1),
            preview: "match".to_string(),
            score: 0,
        }
    }

    #[test]
    fn edits_query_and_resets_selection() {
        let mut state = QuickSearchState::new(1, true);

        state.insert_char('r');
        state.insert_char('s');
        state.selected = 2;
        state.backspace();

        assert_eq!(state.query, "r");
        assert_eq!(state.selected, 0);
    }

    #[test]
    fn ignores_stale_results() {
        let mut state = QuickSearchState::new(1, true);
        state.insert_char('r');
        state.start_request(2);

        let applied = state.apply_results(1, Ok(vec![result("old.rs")]));

        assert!(!applied);
        assert_eq!(state.results, LoadState::Loading);
    }

    #[test]
    fn moves_and_accepts_selected_result() {
        let mut state = QuickSearchState::new(1, true);
        state.insert_char('r');
        state.apply_results(1, Ok(vec![result("a.rs"), result("b.rs")]));

        state.move_selection(1);

        assert_eq!(
            state.accept(),
            QuickSearchAccept::Select(
                ReviewFile {
                    path: PathBuf::from("b.rs"),
                    old_path: None,
                    status: ReviewFileStatus::Modified,
                }
                .id()
            )
        );
    }

    #[test]
    fn empty_release_does_not_select() {
        let state = QuickSearchState::new(1, true);

        assert_eq!(state.accept(), QuickSearchAccept::EmptyQuery);
    }

    #[test]
    fn release_without_results_does_not_select() {
        let mut state = QuickSearchState::new(1, true);
        state.insert_char('x');
        state.apply_results(1, Ok(Vec::new()));

        assert_eq!(state.accept(), QuickSearchAccept::NoResults);
    }
}
