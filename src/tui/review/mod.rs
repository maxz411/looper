use std::collections::HashMap;
use std::path::{Path, PathBuf};

use ratatui::Frame;
use ratatui::crossterm::event::{
    KeyCode, KeyEvent, KeyEventKind, KeyModifiers, MouseEvent, MouseEventKind,
};
use ratatui::layout::{Constraint, Layout, Rect};
use ratatui::style::{Color, Modifier, Style};
use ratatui::text::{Line, Span, Text};
use ratatui::widgets::{Block, Borders, Clear, List, ListItem, Paragraph, Widget, Wrap};
use tokio::sync::mpsc;

use crate::agent::{self, AgentEvent, AgentOutcome, Conversation, SessionId};
use crate::review::ai_order::{AiOrderFile, AiOrderRequest};
use crate::review::chat::{
    ReviewChatMessage, ReviewChatPrompt, ReviewChatRole, build_review_prompt,
};
use crate::review::diff::{DiffRowKind, FileDiff, FileDiffKind, SideBySideRow};
use crate::review::files::{ReviewFile, ReviewFileId, ReviewScope};
use crate::review::ordering::{self, ReviewOrder, ReviewOrderMode};
use crate::review::quick_access::{QuickAccessError, QuickAccessSlot, QuickAccessSlots};
use crate::review::search::{ReviewSearchResult, RgMatch};
use crate::tree::{AgentKind, SandboxMode};

use super::app::{App, Mode};

mod quick_search;
use quick_search::{QuickSearchAccept, QuickSearchState};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct ReviewScreenLayout {
    main: Rect,
    right: Rect,
    footer: Rect,
    status: Rect,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReviewRightPanel {
    Files,
    Chat,
}

impl ReviewRightPanel {
    fn toggle(self) -> Self {
        match self {
            ReviewRightPanel::Files => ReviewRightPanel::Chat,
            ReviewRightPanel::Chat => ReviewRightPanel::Files,
        }
    }

    fn label(self) -> &'static str {
        match self {
            ReviewRightPanel::Files => "file tree",
            ReviewRightPanel::Chat => "chat",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LoadState<T> {
    Idle,
    Loading,
    Ready(T),
    Failed(String),
}

impl<T> Default for LoadState<T> {
    fn default() -> Self {
        LoadState::Idle
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SearchMode {
    Idle,
    Input,
    Results,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReviewPendingCommand {
    Pin,
    Mode,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OrderingRequest {
    pub request_id: u64,
    pub mode: ReviewOrderMode,
    pub fingerprint: String,
}

#[derive(Debug, Clone)]
pub struct SearchState {
    pub mode: SearchMode,
    pub query: String,
    pub results: LoadState<Vec<RgMatch>>,
    pub selected: usize,
}

impl Default for SearchState {
    fn default() -> Self {
        SearchState {
            mode: SearchMode::Idle,
            query: String::new(),
            results: LoadState::Idle,
            selected: 0,
        }
    }
}

#[derive(Debug, Clone)]
pub struct ReviewChatState {
    pub agent: AgentKind,
    pub input: Option<String>,
    pub messages: Vec<ReviewChatMessage>,
    pub session: Option<SessionId>,
    pub running: bool,
}

impl ReviewChatState {
    fn new(agent: AgentKind) -> Self {
        ReviewChatState {
            agent,
            input: None,
            messages: Vec::new(),
            session: None,
            running: false,
        }
    }
}

#[derive(Debug, Clone)]
pub struct ReviewState {
    pub scope: ReviewScope,
    pub files: LoadState<Vec<ReviewFile>>,
    pub order: ReviewOrder,
    pub selected: Option<ReviewFileId>,
    pub diffs: HashMap<PathBuf, LoadState<FileDiff>>,
    pub diff_scroll: usize,
    pub diff_x_scroll: usize,
    pub right_panel: ReviewRightPanel,
    pub search: SearchState,
    pub quick_search: Option<QuickSearchState>,
    pub next_quick_search_request: u64,
    pub quick_access: QuickAccessSlots,
    pub pending: Option<ReviewPendingCommand>,
    pub ordering_request: Option<OrderingRequest>,
    pub next_order_request: u64,
    pub chat: ReviewChatState,
}

impl ReviewState {
    pub fn new(default_agent: AgentKind) -> Self {
        ReviewState {
            scope: ReviewScope::HeadToWorkingTree,
            files: LoadState::Idle,
            order: ReviewOrder::new(ReviewOrderMode::Smart, Vec::new()),
            selected: None,
            diffs: HashMap::new(),
            diff_scroll: 0,
            diff_x_scroll: 0,
            right_panel: ReviewRightPanel::Files,
            search: SearchState::default(),
            quick_search: None,
            next_quick_search_request: 0,
            quick_access: QuickAccessSlots::default(),
            pending: None,
            ordering_request: None,
            next_order_request: 0,
            chat: ReviewChatState::new(default_agent),
        }
    }
}

#[derive(Debug)]
pub enum ReviewEvent {
    FilesLoaded(Result<Vec<ReviewFile>, String>),
    DiffLoaded {
        path: PathBuf,
        result: Result<FileDiff, String>,
    },
    SearchLoaded {
        query: String,
        result: Result<Vec<RgMatch>, String>,
    },
    QuickSearchLoaded {
        request_id: u64,
        query: String,
        result: Result<Vec<ReviewSearchResult>, String>,
    },
    OrderingLoaded {
        request_id: u64,
        mode: ReviewOrderMode,
        fingerprint: String,
        result: Result<Vec<ReviewFileId>, String>,
    },
    ChatAgent(AgentEvent),
    ChatFinished(Result<ReviewChatFinished, String>),
}

#[derive(Debug)]
pub struct ReviewChatFinished {
    pub session_id: Option<SessionId>,
    pub final_message: String,
    pub failed: bool,
}

pub type ReviewEventSink = mpsc::UnboundedSender<ReviewEvent>;

pub fn enter(app: &mut App) {
    app.mode = Mode::Review;
    app.editor.pending = None;
    if matches!(app.review.files, LoadState::Idle | LoadState::Failed(_)) {
        reload_files(app);
    } else {
        ensure_selected_diff(app);
    }
}

pub fn on_key(app: &mut App, key: KeyEvent) {
    if app.review.quick_search.is_some() {
        quick_search_key(app, key);
        return;
    }
    if key.kind != KeyEventKind::Press {
        return;
    }
    if app.review.chat.input.is_some() {
        chat_input_key(app, key);
        return;
    }
    if app.review.search.mode == SearchMode::Input {
        search_input_key(app, key);
        return;
    }
    if app.review.search.mode == SearchMode::Results {
        search_results_key(app, key);
        return;
    }
    if app.review.pending.is_some() {
        pending_review_key(app, key);
        return;
    }

    match key.code {
        KeyCode::Char('q') => app.request_quit(),
        KeyCode::Esc | KeyCode::Char('e') => {
            app.mode = Mode::Editor;
            app.set_status("ready");
        }
        KeyCode::Tab | KeyCode::BackTab => toggle_right_panel(app),
        KeyCode::Char('u') => reload_files(app),
        KeyCode::Char(' ') => start_quick_search(app, true),
        KeyCode::Char('p') => start_pin_command(app),
        KeyCode::Char('m') => start_mode_command(app),
        KeyCode::Char(c) if QuickAccessSlot::from_digit(c).is_some() => {
            if let Some(slot) = QuickAccessSlot::from_digit(c) {
                jump_quick_access(app, slot);
            }
        }
        KeyCode::Char('/') | KeyCode::Char('s') => start_search(app),
        KeyCode::Enter => start_chat_input(app),
        KeyCode::Char('g') => cycle_chat_agent(app),
        KeyCode::Char('j') | KeyCode::Down => select_relative_file(app, 1),
        KeyCode::Char('k') | KeyCode::Up => select_relative_file(app, -1),
        KeyCode::PageDown => {
            let page = diff_page_len(app) as isize;
            scroll_diff(app, page);
        }
        KeyCode::PageUp => {
            let page = diff_page_len(app) as isize;
            scroll_diff(app, -page);
        }
        KeyCode::Home => app.review.diff_scroll = 0,
        KeyCode::End => app.review.diff_scroll = max_diff_scroll(app),
        KeyCode::Char('h') | KeyCode::Left => scroll_diff_x(app, -4),
        KeyCode::Char('l') | KeyCode::Right => scroll_diff_x(app, 4),
        _ => {}
    }
}

pub fn on_mouse(app: &mut App, mouse: MouseEvent, area: Rect) {
    if app.review.quick_search.is_some() {
        return;
    }
    let Some(diff_area) = review_diff_area(app, area) else {
        return;
    };
    if !contains(diff_area, mouse.column, mouse.row) {
        return;
    }

    match mouse.kind {
        MouseEventKind::ScrollUp => {
            if mouse.modifiers.contains(KeyModifiers::SHIFT) {
                scroll_diff_x(app, -6);
            } else {
                scroll_diff(app, -3);
            }
        }
        MouseEventKind::ScrollDown => {
            if mouse.modifiers.contains(KeyModifiers::SHIFT) {
                scroll_diff_x(app, 6);
            } else {
                scroll_diff(app, 3);
            }
        }
        MouseEventKind::ScrollLeft => scroll_diff_x(app, -6),
        MouseEventKind::ScrollRight => scroll_diff_x(app, 6),
        _ => {}
    }
}

pub fn on_paste(app: &mut App, text: String) {
    if app.review.quick_search.is_some() {
        if let Some(search) = &mut app.review.quick_search {
            for ch in text
                .trim_end_matches(['\n', '\r'])
                .chars()
                .filter(|ch| !ch.is_control())
            {
                search.insert_char(ch);
            }
        }
        queue_quick_search(app);
    } else if let Some(input) = &mut app.review.chat.input {
        input.push_str(text.trim_end_matches(['\n', '\r']));
    } else if app.review.search.mode == SearchMode::Input {
        app.review
            .search
            .query
            .push_str(text.trim_end_matches(['\n', '\r']));
    }
}

pub fn on_event(app: &mut App, event: ReviewEvent) {
    match event {
        ReviewEvent::FilesLoaded(result) => match result {
            Ok(files) => {
                let order = ordering::alphabetical_order(&files);
                app.review.files = LoadState::Ready(files);
                app.review.order = ReviewOrder::new(ReviewOrderMode::Alphabetical, order);
                select_existing_or_first(app);
                app.review.diff_scroll = 0;
                let count = file_count(app);
                if count == 0 {
                    app.set_status(format!(
                        "review: no changed files in {}",
                        app.review.scope.label()
                    ));
                } else {
                    app.set_status(format!(
                        "review: loaded {count} changed file{}",
                        plural(count)
                    ));
                    ensure_selected_diff(app);
                    start_smart_order(app);
                }
            }
            Err(error) => {
                app.review.files = LoadState::Failed(error.clone());
                app.review.order = ReviewOrder::new(ReviewOrderMode::Smart, Vec::new());
                app.review.selected = None;
                app.set_status(format!("review files failed: {error}"));
            }
        },
        ReviewEvent::DiffLoaded { path, result } => match result {
            Ok(diff) => {
                app.review.diffs.insert(path, LoadState::Ready(diff));
            }
            Err(error) => {
                app.review
                    .diffs
                    .insert(path.clone(), LoadState::Failed(error.clone()));
                app.set_status(format!("diff failed for {}: {error}", path.display()));
            }
        },
        ReviewEvent::SearchLoaded { query, result } => {
            if app.review.search.query != query {
                return;
            }
            match result {
                Ok(results) => {
                    let count = results.len();
                    app.review.search.results = LoadState::Ready(results);
                    app.review.search.selected = 0;
                    app.set_status(format!(
                        "rg `{query}` found {count} match{} in review files",
                        plural(count)
                    ));
                }
                Err(error) => {
                    app.review.search.results = LoadState::Failed(error.clone());
                    app.set_status(format!("rg `{query}` failed: {error}"));
                }
            }
        }
        ReviewEvent::QuickSearchLoaded {
            request_id,
            query,
            result,
        } => {
            let applied = app
                .review
                .quick_search
                .as_mut()
                .is_some_and(|search| search.apply_results(request_id, result));
            if !applied {
                return;
            }
            match app
                .review
                .quick_search
                .as_ref()
                .map(|search| &search.results)
            {
                Some(LoadState::Ready(results)) => app.set_status(format!(
                    "quick search `{query}` found {} file{}",
                    results.len(),
                    plural(results.len())
                )),
                Some(LoadState::Failed(error)) => {
                    app.set_status(format!("quick search `{query}` failed: {error}"));
                }
                _ => {}
            }
        }
        ReviewEvent::OrderingLoaded {
            request_id,
            mode,
            fingerprint,
            result,
        } => on_ordering_loaded(app, request_id, mode, &fingerprint, result),
        ReviewEvent::ChatAgent(event) => on_agent_event(app, event),
        ReviewEvent::ChatFinished(result) => {
            app.review.chat.running = false;
            match result {
                Ok(done) => {
                    if let Some(session_id) = done.session_id {
                        app.review.chat.session = Some(session_id);
                    }
                    push_final_message_if_new(app, done.final_message);
                    if done.failed {
                        app.review.chat.messages.push(ReviewChatMessage {
                            role: ReviewChatRole::System,
                            text: "agent finished with failure status".to_string(),
                        });
                        app.set_status("review chat failed; see chat panel");
                    } else {
                        app.set_status("review chat ready");
                    }
                }
                Err(error) => {
                    app.review.chat.messages.push(ReviewChatMessage {
                        role: ReviewChatRole::System,
                        text: error.clone(),
                    });
                    app.set_status(format!("review chat failed: {error}"));
                }
            }
        }
    }
}

pub fn draw(frame: &mut Frame, app: &App, area: Rect) {
    let layout = review_screen_layout(area);
    draw_main_panel(frame, app, layout.main);
    draw_right_panel(frame, app, layout.right);
    if app.review.quick_search.is_some() {
        draw_quick_search_popup(frame, app, layout.main);
    }
    draw_footer(frame, app, layout.footer);
    draw_status(frame, app, layout.status);
}

fn review_screen_layout(area: Rect) -> ReviewScreenLayout {
    let sections = Layout::vertical([
        Constraint::Min(1),
        Constraint::Length(1),
        Constraint::Length(1),
    ])
    .split(area);
    let body = Layout::horizontal([Constraint::Percentage(72), Constraint::Percentage(28)])
        .split(sections[0]);

    ReviewScreenLayout {
        main: body[0],
        right: body[1],
        footer: sections[1],
        status: sections[2],
    }
}

fn reload_files(app: &mut App) {
    app.review.files = LoadState::Loading;
    app.review.selected = None;
    app.review.order = ReviewOrder::new(ReviewOrderMode::Smart, Vec::new());
    app.review.ordering_request = None;
    app.review.diffs.clear();
    app.review.search = SearchState::default();
    app.review.quick_search = None;
    app.review.pending = None;
    app.review.diff_scroll = 0;
    app.review.diff_x_scroll = 0;
    let cwd = app.tree.cwd.clone();
    let scope = app.review.scope;
    let tx = app.review_tx.clone();
    tokio::spawn(async move {
        let result = tokio::task::spawn_blocking(move || {
            crate::review::files::load_changed_files(&cwd, scope)
        })
        .await
        .map_err(|error| format!("review file loader panicked: {error}"))
        .and_then(|result| result.map_err(|error| format!("{error:#}")));
        let _ = tx.send(ReviewEvent::FilesLoaded(result));
    });
    app.set_status(format!(
        "loading review files from {}",
        app.tree.cwd.display()
    ));
}

fn ensure_selected_diff(app: &mut App) {
    let Some(file) = selected_file(app) else {
        return;
    };
    let path = file.path.clone();
    if matches!(
        app.review.diffs.get(&path),
        Some(LoadState::Ready(_)) | Some(LoadState::Loading)
    ) {
        return;
    }
    app.review.diffs.insert(path.clone(), LoadState::Loading);

    let cwd = app.tree.cwd.clone();
    let scope = app.review.scope;
    let tx = app.review_tx.clone();
    tokio::spawn(async move {
        let result = tokio::task::spawn_blocking(move || {
            crate::review::diff::load_file_diff(&cwd, scope, &file)
        })
        .await
        .map_err(|error| format!("diff loader panicked for {}: {error}", path.display()))
        .and_then(|result| result.map_err(|error| format!("{error:#}")));
        let _ = tx.send(ReviewEvent::DiffLoaded { path, result });
    });
}

fn select_relative_file(app: &mut App, delta: isize) {
    let count = file_count(app);
    if count == 0 {
        app.set_status("review: no changed files");
        return;
    }
    let current = selected_index(app).unwrap_or(0) as isize;
    let next = (current + delta).clamp(0, count.saturating_sub(1) as isize) as usize;
    if Some(next) != selected_index(app) {
        select_file_index(app, next);
    }
}

fn select_file_index(app: &mut App, index: usize) {
    let Some(file_id) = ordered_files(app).and_then(|files| files.get(index).map(ReviewFile::id))
    else {
        app.review.selected = None;
        return;
    };
    select_file_by_id(app, &file_id).ok();
}

fn apply_alphabetical_order(app: &mut App) {
    let Some(files) = ready_files(app) else {
        app.set_status("alphabetical ordering blocked: review files are not loaded");
        return;
    };
    let order = ordering::alphabetical_order(files);
    apply_order(app, ReviewOrderMode::Alphabetical, order);
    app.review.ordering_request = None;
    app.set_status("ordering: alphabetical");
}

fn start_smart_order(app: &mut App) {
    let Some(files) = ready_files(app) else {
        app.set_status("smart ordering blocked: review files are not loaded");
        return;
    };
    if files.is_empty() {
        app.set_status("smart ordering blocked: no changed files");
        return;
    }
    let files = files.to_vec();
    let fingerprint = ordering::files_fingerprint(&files);
    let request_id = next_order_request(app);
    app.review.ordering_request = Some(OrderingRequest {
        request_id,
        mode: ReviewOrderMode::Smart,
        fingerprint: fingerprint.clone(),
    });
    let cwd = app.tree.cwd.clone();
    let scope = app.review.scope;
    let tx = app.review_tx.clone();
    tokio::spawn(async move {
        let result = tokio::task::spawn_blocking(move || {
            ordering::smart_order(&cwd, scope, &files).map_err(|error| error.to_string())
        })
        .await
        .map_err(|error| format!("smart ordering task panicked: {error}"))
        .and_then(|result| result);
        let _ = tx.send(ReviewEvent::OrderingLoaded {
            request_id,
            mode: ReviewOrderMode::Smart,
            fingerprint,
            result,
        });
    });
    app.set_status("ordering: smart loading");
}

fn start_ai_order(app: &mut App) {
    let Some(files) = ready_files(app) else {
        app.set_status("AI ordering blocked: review files are not loaded");
        return;
    };
    if files.is_empty() {
        app.set_status("AI ordering blocked: no changed files");
        return;
    }
    let contexts = files
        .iter()
        .map(|file| AiOrderFile {
            file: file.clone(),
            diff_summary: diff_summary_for_file(app, file),
        })
        .collect::<Vec<_>>();
    let fingerprint = ordering::files_fingerprint(files);
    let request_id = next_order_request(app);
    app.review.ordering_request = Some(OrderingRequest {
        request_id,
        mode: ReviewOrderMode::Ai,
        fingerprint: fingerprint.clone(),
    });

    let cwd = app.tree.cwd.clone();
    let scope = app.review.scope;
    let agent = agent::build_agent(app.review.chat.agent, &app.tree.agent_configs);
    let tx = app.review_tx.clone();
    tokio::spawn(async move {
        let result = crate::review::ai_order::request_ai_order(
            agent,
            AiOrderRequest {
                cwd,
                scope,
                files: contexts,
            },
        )
        .await
        .map_err(|error| error.to_string());
        let _ = tx.send(ReviewEvent::OrderingLoaded {
            request_id,
            mode: ReviewOrderMode::Ai,
            fingerprint,
            result,
        });
    });
    app.set_status(format!(
        "ordering: ai loading with {}",
        app.review.chat.agent.label()
    ));
}

fn on_ordering_loaded(
    app: &mut App,
    request_id: u64,
    mode: ReviewOrderMode,
    fingerprint: &str,
    result: Result<Vec<ReviewFileId>, String>,
) {
    let Some(request) = app.review.ordering_request.clone() else {
        return;
    };
    if request.request_id != request_id {
        return;
    }
    let current_fingerprint = current_files_fingerprint(app);
    app.review.ordering_request = None;
    if request.mode != mode || request.fingerprint != fingerprint {
        app.set_status(format!(
            "ignored stale {} ordering response for a superseded request",
            mode.label()
        ));
        return;
    }
    if current_fingerprint.as_deref() != Some(fingerprint) {
        app.set_status(format!(
            "ignored stale {} ordering response because the review file set changed",
            mode.label()
        ));
        return;
    }

    match result {
        Ok(order) => {
            apply_order(app, mode, order);
            app.set_status(format!("ordering: {}", mode.label()));
        }
        Err(error) => {
            eprintln!(
                "review {} ordering failed: {}; scope={}; selected_file={}; file_count={}",
                mode.label(),
                error,
                app.review.scope.label(),
                selected_file_id_for_log(app),
                file_count(app)
            );
            app.set_status(format!(
                "{} ordering failed: {}; press m{} to try again",
                mode_error_label(mode),
                error,
                mode_chord_digit(mode)
            ));
        }
    }
}

fn apply_order(app: &mut App, mode: ReviewOrderMode, file_ids: Vec<ReviewFileId>) {
    app.review.order = ReviewOrder::new(mode, file_ids);
    select_existing_or_first(app);
    ensure_selected_diff(app);
}

fn select_existing_or_first(app: &mut App) {
    let selected_still_present = app.review.selected.as_ref().is_some_and(|selected| {
        app.review
            .order
            .file_ids
            .iter()
            .any(|file_id| file_id == selected)
    });
    if selected_still_present {
        return;
    }
    app.review.selected = app.review.order.file_ids.first().cloned();
    app.review.diff_scroll = 0;
    app.review.diff_x_scroll = 0;
}

fn next_order_request(app: &mut App) -> u64 {
    app.review.next_order_request = app.review.next_order_request.wrapping_add(1);
    app.review.next_order_request
}

fn current_files_fingerprint(app: &App) -> Option<String> {
    ready_files(app).map(ordering::files_fingerprint)
}

fn diff_summary_for_file(app: &App, file: &ReviewFile) -> Option<String> {
    match app.review.diffs.get(&file.path)? {
        LoadState::Ready(diff) => match &diff.kind {
            FileDiffKind::Binary { message } => Some(format!("binary diff: {message}")),
            FileDiffKind::Text { rows, notice } => {
                let added = rows
                    .iter()
                    .filter(|row| matches!(row.kind, DiffRowKind::Added))
                    .count();
                let removed = rows
                    .iter()
                    .filter(|row| matches!(row.kind, DiffRowKind::Removed))
                    .count();
                let modified = rows
                    .iter()
                    .filter(|row| matches!(row.kind, DiffRowKind::Modified))
                    .count();
                let notice = notice.as_deref().unwrap_or("text diff");
                Some(format!(
                    "{notice}: {} rows, {added} added, {removed} removed, {modified} modified",
                    rows.len()
                ))
            }
        },
        LoadState::Loading => Some("diff loading".to_string()),
        LoadState::Failed(error) => Some(format!("diff load failed: {error}")),
        LoadState::Idle => None,
    }
}

fn mode_error_label(mode: ReviewOrderMode) -> &'static str {
    match mode {
        ReviewOrderMode::Ai => "AI",
        ReviewOrderMode::Smart => "smart",
        ReviewOrderMode::Alphabetical => "alphabetical",
    }
}

fn mode_chord_digit(mode: ReviewOrderMode) -> &'static str {
    match mode {
        ReviewOrderMode::Smart => "1",
        ReviewOrderMode::Alphabetical => "2",
        ReviewOrderMode::Ai => "3",
    }
}

fn start_pin_command(app: &mut App) {
    app.review.pending = Some(ReviewPendingCommand::Pin);
    app.set_status("pin quick access: press p1..p9 or Esc");
}

fn start_mode_command(app: &mut App) {
    app.review.pending = Some(ReviewPendingCommand::Mode);
    app.set_status("ordering mode: press m1 smart, m2 alphabetical, m3 ai, or Esc");
}

fn pending_review_key(app: &mut App, key: KeyEvent) {
    match app.review.pending {
        Some(ReviewPendingCommand::Pin) => pin_pending_key(app, key),
        Some(ReviewPendingCommand::Mode) => mode_pending_key(app, key),
        None => {}
    }
}

fn pin_pending_key(app: &mut App, key: KeyEvent) {
    app.review.pending = None;
    match key.code {
        KeyCode::Esc => app.set_status("pin quick access canceled"),
        KeyCode::Char(ch) => match QuickAccessSlot::from_digit(ch) {
            Some(slot) => pin_quick_access(app, slot),
            None => invalid_pin_chord(app, key.code),
        },
        _ => invalid_pin_chord(app, key.code),
    }
}

fn mode_pending_key(app: &mut App, key: KeyEvent) {
    app.review.pending = None;
    match key.code {
        KeyCode::Esc => app.set_status("ordering mode canceled"),
        KeyCode::Char('1') => start_smart_order(app),
        KeyCode::Char('2') => apply_alphabetical_order(app),
        KeyCode::Char('3') => start_ai_order(app),
        _ => invalid_mode_chord(app, key.code),
    }
}

fn invalid_mode_chord(app: &mut App, code: KeyCode) {
    let detail = format!(
        "invalid mode chord m{}; use m1 smart, m2 alphabetical, m3 ai",
        key_code_label(&code)
    );
    eprintln!(
        "review ordering mode chord failed: {detail}; scope={}; selected_file={}; file_count={}",
        app.review.scope.label(),
        selected_file_id_for_log(app),
        file_count(app)
    );
    app.set_status(detail);
}

fn pin_quick_access(app: &mut App, slot: QuickAccessSlot) {
    let Some(file_id) = selected_file(app).map(|file| file.id()) else {
        let error = QuickAccessError::NoSelectedFile {
            slot,
            scope: app.review.scope,
        };
        log_quick_access_failure(app, "pin", &error.to_string());
        app.set_status(error.to_string());
        return;
    };

    app.review.quick_access.pin(slot, file_id.clone());
    app.set_status(format!("quick access slot {slot}: pinned {file_id}"));
}

fn jump_quick_access(app: &mut App, slot: QuickAccessSlot) {
    let file_id = match ready_files(app) {
        Some(files) => match app.review.quick_access.resolve(slot, files) {
            Ok(file_id) => file_id,
            Err(error) => {
                log_quick_access_failure(app, "jump", &error.to_string());
                app.set_status(error.to_string());
                return;
            }
        },
        None => {
            let detail = quick_access_files_unready_status(app, slot);
            log_quick_access_failure(app, "jump", &detail);
            app.set_status(detail);
            return;
        }
    };

    match select_file_by_id(app, &file_id) {
        Ok(()) => app.set_status(format!("quick access slot {slot}: selected {file_id}")),
        Err(error) => {
            let detail = format!(
                "quick access slot {slot} resolved {file_id} but selection failed: {error}"
            );
            log_quick_access_failure(app, "jump", &detail);
            app.set_status(detail);
        }
    }
}

fn invalid_pin_chord(app: &mut App, code: KeyCode) {
    let detail = format!(
        "invalid pin chord p{}; use p1..p9 or Esc",
        key_code_label(&code)
    );
    log_quick_access_failure(app, "pin chord", &detail);
    app.set_status(detail);
}

fn quick_access_files_unready_status(app: &App, slot: QuickAccessSlot) -> String {
    match &app.review.files {
        LoadState::Idle => format!("quick access slot {slot} blocked: review files are not loaded"),
        LoadState::Loading => {
            format!("quick access slot {slot} blocked: review files are still loading")
        }
        LoadState::Failed(error) => {
            format!("quick access slot {slot} blocked: review file load failed: {error}")
        }
        LoadState::Ready(_) => {
            format!("quick access slot {slot} blocked: review files are unavailable")
        }
    }
}

fn log_quick_access_failure(app: &App, action: &str, detail: &str) {
    eprintln!(
        "review quick access {action} failed: {detail}; scope={}; selected_file={}; file_count={}",
        app.review.scope.label(),
        selected_file_id_for_log(app),
        file_count(app)
    );
}

fn selected_file_id_for_log(app: &App) -> String {
    selected_file(app)
        .map(|file| file.id().to_string())
        .unwrap_or_else(|| "-".to_string())
}

fn key_code_label(code: &KeyCode) -> String {
    match code {
        KeyCode::Char(ch) => ch.to_string(),
        KeyCode::Esc => "Esc".to_string(),
        KeyCode::Enter => "Enter".to_string(),
        KeyCode::Backspace => "Backspace".to_string(),
        KeyCode::Tab => "Tab".to_string(),
        KeyCode::BackTab => "BackTab".to_string(),
        KeyCode::Left => "Left".to_string(),
        KeyCode::Right => "Right".to_string(),
        KeyCode::Up => "Up".to_string(),
        KeyCode::Down => "Down".to_string(),
        KeyCode::Home => "Home".to_string(),
        KeyCode::End => "End".to_string(),
        KeyCode::PageUp => "PageUp".to_string(),
        KeyCode::PageDown => "PageDown".to_string(),
        KeyCode::Delete => "Delete".to_string(),
        KeyCode::Insert => "Insert".to_string(),
        KeyCode::F(number) => format!("F{number}"),
        KeyCode::Null => "Null".to_string(),
        KeyCode::CapsLock => "CapsLock".to_string(),
        KeyCode::ScrollLock => "ScrollLock".to_string(),
        KeyCode::NumLock => "NumLock".to_string(),
        KeyCode::PrintScreen => "PrintScreen".to_string(),
        KeyCode::Pause => "Pause".to_string(),
        KeyCode::Menu => "Menu".to_string(),
        KeyCode::KeypadBegin => "KeypadBegin".to_string(),
        KeyCode::Media(media) => format!("{media:?}"),
        KeyCode::Modifier(modifier) => format!("{modifier:?}"),
    }
}

fn scroll_diff(app: &mut App, delta: isize) {
    if delta >= 0 {
        app.review.diff_scroll = app.review.diff_scroll.saturating_add(delta as usize);
    } else {
        app.review.diff_scroll = app.review.diff_scroll.saturating_sub(delta.unsigned_abs());
    }
    app.review.diff_scroll = app.review.diff_scroll.min(max_diff_scroll(app));
}

fn scroll_diff_x(app: &mut App, delta: isize) {
    if delta >= 0 {
        app.review.diff_x_scroll = app.review.diff_x_scroll.saturating_add(delta as usize);
    } else {
        app.review.diff_x_scroll = app
            .review
            .diff_x_scroll
            .saturating_sub(delta.unsigned_abs());
    }
    app.review.diff_x_scroll = app.review.diff_x_scroll.min(max_diff_x_scroll(app));
}

fn toggle_right_panel(app: &mut App) {
    app.review.right_panel = app.review.right_panel.toggle();
    app.set_status(format!(
        "review right pane: {}",
        app.review.right_panel.label()
    ));
}

fn start_quick_search(app: &mut App, opened_by_held_space: bool) {
    let request_id = next_quick_search_request(app);
    app.review.quick_search = Some(QuickSearchState::new(request_id, opened_by_held_space));
    app.set_status("quick search: type to search review files");
}

fn quick_search_key(app: &mut App, key: KeyEvent) {
    let release_accepts = key.kind == KeyEventKind::Release
        && key.code == KeyCode::Char(' ')
        && app
            .review
            .quick_search
            .as_ref()
            .is_some_and(|search| search.opened_by_held_space);
    if release_accepts {
        accept_quick_search(app, "release");
        return;
    }
    if key.kind != KeyEventKind::Press {
        return;
    }

    match key.code {
        KeyCode::Esc => cancel_quick_search(app, "quick search canceled"),
        KeyCode::Enter => accept_quick_search(app, "enter"),
        KeyCode::Backspace => {
            if let Some(search) = &mut app.review.quick_search {
                search.backspace();
            }
            queue_quick_search(app);
        }
        KeyCode::Up => move_quick_search_result(app, -1),
        KeyCode::Down => move_quick_search_result(app, 1),
        KeyCode::Char(' ') => {}
        KeyCode::Char(c) if plain_text_key(key) => {
            if let Some(search) = &mut app.review.quick_search {
                search.insert_char(c);
            }
            queue_quick_search(app);
        }
        _ => {}
    }
}

fn queue_quick_search(app: &mut App) {
    let request_id = next_quick_search_request(app);
    let query = {
        let Some(search) = &mut app.review.quick_search else {
            return;
        };
        search.start_request(request_id);
        search.query.trim().to_string()
    };
    if query.is_empty() {
        app.set_status("quick search: type to search review files");
        return;
    }

    let files = match &app.review.files {
        LoadState::Ready(files) => files.clone(),
        LoadState::Loading => {
            if let Some(search) = &mut app.review.quick_search {
                search.apply_results(
                    request_id,
                    Err("review files are still loading".to_string()),
                );
            }
            app.set_status("quick search blocked: review files are still loading");
            return;
        }
        LoadState::Failed(error) => {
            if let Some(search) = &mut app.review.quick_search {
                search.apply_results(request_id, Err(format!("review file load failed: {error}")));
            }
            app.set_status(format!(
                "quick search blocked: review file load failed: {error}"
            ));
            return;
        }
        LoadState::Idle => {
            if let Some(search) = &mut app.review.quick_search {
                search.apply_results(request_id, Err("review files are not loaded".to_string()));
            }
            app.set_status("quick search blocked: review files are not loaded");
            return;
        }
    };

    let cwd = app.tree.cwd.clone();
    let tx = app.review_tx.clone();
    let query_for_task = query.clone();
    tokio::spawn(async move {
        let result = tokio::task::spawn_blocking(move || {
            crate::review::search::search_review_files(&cwd, &files, &query_for_task)
        })
        .await
        .map_err(|error| format!("quick search rg task panicked: {error}"))
        .and_then(|result| result.map_err(|error| format!("{error:#}")));
        let _ = tx.send(ReviewEvent::QuickSearchLoaded {
            request_id,
            query,
            result,
        });
    });
}

fn accept_quick_search(app: &mut App, source: &str) {
    let outcome = app
        .review
        .quick_search
        .as_ref()
        .map(QuickSearchState::accept)
        .unwrap_or(QuickSearchAccept::EmptyQuery);
    match outcome {
        QuickSearchAccept::Select(file_id) => match select_file_by_id(app, &file_id) {
            Ok(()) => {
                app.review.quick_search = None;
                app.set_status(format!(
                    "quick search {source}: selected {}",
                    file_id.display_path()
                ));
            }
            Err(error) => app.set_status(format!("quick search {source} failed: {error}")),
        },
        QuickSearchAccept::EmptyQuery => {
            app.review.quick_search = None;
            app.set_status("quick search closed: query was empty");
        }
        QuickSearchAccept::NoResults => {
            app.review.quick_search = None;
            app.set_status("quick search closed: no results");
        }
        QuickSearchAccept::Pending => {
            app.set_status("quick search still loading; Enter selects when results are ready");
        }
        QuickSearchAccept::Failed(error) => {
            app.set_status(format!("quick search failed: {error}"));
        }
    }
}

fn cancel_quick_search(app: &mut App, status: &str) {
    app.review.quick_search = None;
    app.set_status(status);
}

fn move_quick_search_result(app: &mut App, delta: isize) {
    if let Some(search) = &mut app.review.quick_search {
        search.move_selection(delta);
    }
}

fn next_quick_search_request(app: &mut App) -> u64 {
    app.review.next_quick_search_request = app.review.next_quick_search_request.wrapping_add(1);
    app.review.next_quick_search_request
}

fn start_search(app: &mut App) {
    app.review.right_panel = ReviewRightPanel::Files;
    app.review.search.mode = SearchMode::Input;
    app.review.search.query.clear();
    app.review.search.results = LoadState::Idle;
    app.review.search.selected = 0;
    app.set_status("review search: type an rg query");
}

fn search_input_key(app: &mut App, key: KeyEvent) {
    match key.code {
        KeyCode::Esc => {
            app.review.search = SearchState::default();
            app.set_status("review search canceled");
        }
        KeyCode::Enter => submit_search(app),
        KeyCode::Backspace => {
            app.review.search.query.pop();
        }
        KeyCode::Char(c) if plain_text_key(key) => app.review.search.query.push(c),
        _ => {}
    }
}

fn submit_search(app: &mut App) {
    let query = app.review.search.query.trim().to_string();
    if query.is_empty() {
        app.set_status("review search failed: query is empty");
        return;
    }
    let files = match &app.review.files {
        LoadState::Ready(files) => files.clone(),
        LoadState::Loading => {
            app.set_status("review search blocked: files are still loading");
            return;
        }
        LoadState::Failed(error) => {
            app.set_status(format!("review search blocked: file load failed: {error}"));
            return;
        }
        LoadState::Idle => {
            app.set_status("review search blocked: files are not loaded");
            return;
        }
    };

    app.review.search.mode = SearchMode::Results;
    app.review.search.results = LoadState::Loading;
    app.review.search.selected = 0;
    let cwd = app.tree.cwd.clone();
    let tx = app.review_tx.clone();
    let query_for_task = query.clone();
    tokio::spawn(async move {
        let result = tokio::task::spawn_blocking(move || {
            crate::review::search::search_files(&cwd, &query_for_task, &files)
        })
        .await
        .map_err(|error| format!("rg task panicked: {error}"))
        .and_then(|result| result.map_err(|error| format!("{error:#}")));
        let _ = tx.send(ReviewEvent::SearchLoaded { query, result });
    });
    app.set_status("running rg --json for review files");
}

fn search_results_key(app: &mut App, key: KeyEvent) {
    match key.code {
        KeyCode::Esc => {
            app.review.search = SearchState::default();
            app.set_status("review search closed");
        }
        KeyCode::Enter => select_search_result(app),
        KeyCode::Char('j') | KeyCode::Down => move_search_result(app, 1),
        KeyCode::Char('k') | KeyCode::Up => move_search_result(app, -1),
        KeyCode::Char('/') | KeyCode::Char('s') => start_search(app),
        _ => {}
    }
}

fn move_search_result(app: &mut App, delta: isize) {
    let count = match &app.review.search.results {
        LoadState::Ready(results) => results.len(),
        _ => 0,
    };
    if count == 0 {
        return;
    }
    let current = app.review.search.selected as isize;
    app.review.search.selected =
        (current + delta).clamp(0, count.saturating_sub(1) as isize) as usize;
}

fn select_search_result(app: &mut App) {
    let Some(path) = current_search_result(app).map(|result| result.path.clone()) else {
        app.set_status("review search has no result to select");
        return;
    };
    match select_file_path(app, &path) {
        Ok(()) => {
            app.review.search.mode = SearchMode::Idle;
            app.set_status(format!("selected {}", path.display()));
        }
        Err(error) => app.set_status(format!("review search cannot select: {error}")),
    }
}

fn select_file_path(app: &mut App, path: &Path) -> Result<(), String> {
    let files = ready_files(app).ok_or_else(|| "file list is not ready".to_string())?;
    let file_id = files
        .iter()
        .find(|file| file.path == path)
        .map(ReviewFile::id)
        .ok_or_else(|| {
            format!(
                "result {} is not in the current review file list",
                path.display()
            )
        })?;
    select_file_by_id(app, &file_id)
}

fn select_file_by_id(app: &mut App, file_id: &ReviewFileId) -> Result<(), String> {
    let files = ready_files(app).ok_or_else(|| "file list is not ready".to_string())?;
    files
        .iter()
        .find(|file| file.id() == *file_id)
        .ok_or_else(|| format!("file {file_id} is not in the current review file list"))?;
    let changed = app.review.selected.as_ref() != Some(file_id);
    app.review.selected = Some(file_id.clone());
    if changed {
        app.review.diff_scroll = 0;
        app.review.diff_x_scroll = 0;
    }
    ensure_selected_diff(app);
    Ok(())
}

fn start_chat_input(app: &mut App) {
    if app.review.chat.running {
        app.set_status("review chat is already waiting for the agent");
        return;
    }
    app.review.right_panel = ReviewRightPanel::Chat;
    app.review.chat.input = Some(String::new());
    app.set_status(format!(
        "review chat: composing message for {}",
        app.review.chat.agent.label()
    ));
}

fn chat_input_key(app: &mut App, key: KeyEvent) {
    match key.code {
        KeyCode::Esc => {
            app.review.chat.input = None;
            app.set_status("review chat canceled");
        }
        KeyCode::Enter => submit_chat(app),
        KeyCode::Backspace => {
            if let Some(input) = &mut app.review.chat.input {
                input.pop();
            }
        }
        KeyCode::Char(c) if plain_text_key(key) => {
            if let Some(input) = &mut app.review.chat.input {
                input.push(c);
            }
        }
        _ => {}
    }
}

fn submit_chat(app: &mut App) {
    let Some(input) = app.review.chat.input.take() else {
        return;
    };
    let user_message = input.trim().to_string();
    if user_message.is_empty() {
        app.set_status("review chat canceled: empty message");
        return;
    }

    let kind = app.review.chat.agent;
    let agent = agent::build_agent(kind, &app.tree.agent_configs);
    let supports_resume = agent.supports_resume();
    let conversation = match (supports_resume, app.review.chat.session.clone()) {
        (true, Some(session)) => Conversation::Resume(session),
        _ => Conversation::New,
    };
    let include_history = !matches!(conversation, Conversation::Resume(_));
    let selected = selected_file(app);
    let prompt = build_review_prompt(ReviewChatPrompt {
        scope: app.review.scope,
        selected_file: selected.as_ref(),
        recent_messages: &app.review.chat.messages,
        user_message: &user_message,
        include_history,
    });

    app.review.chat.messages.push(ReviewChatMessage {
        role: ReviewChatRole::User,
        text: user_message,
    });
    app.review.chat.running = true;

    let cwd = app.tree.cwd.clone();
    let tx = app.review_tx.clone();
    tokio::spawn(async move {
        let (agent_tx, mut agent_rx) = mpsc::unbounded_channel::<AgentEvent>();
        let forward_tx = tx.clone();
        let forward = tokio::spawn(async move {
            while let Some(event) = agent_rx.recv().await {
                let _ = forward_tx.send(ReviewEvent::ChatAgent(event));
            }
        });

        let result = agent
            .engage(
                crate::agent::AgentRequest {
                    cwd,
                    sandbox: SandboxMode::ReadOnly,
                    conversation,
                    prompt,
                },
                agent_tx,
            )
            .await
            .map(chat_finished)
            .map_err(|error| format!("{error:#}"));
        let _ = forward.await;
        let _ = tx.send(ReviewEvent::ChatFinished(result));
    });
    app.set_status(format!("review chat sent to {}", kind.label()));
}

fn chat_finished(outcome: AgentOutcome) -> ReviewChatFinished {
    ReviewChatFinished {
        session_id: outcome.session_id,
        final_message: outcome.final_message,
        failed: outcome.failed,
    }
}

fn cycle_chat_agent(app: &mut App) {
    if app.review.chat.running {
        app.set_status("cannot switch agent while review chat is running");
        return;
    }
    app.review.right_panel = ReviewRightPanel::Chat;
    app.review.chat.agent = app.review.chat.agent.next();
    app.review.chat.session = None;
    app.set_status(format!(
        "review chat agent: {} (new conversation)",
        app.review.chat.agent.label()
    ));
}

fn on_agent_event(app: &mut App, event: AgentEvent) {
    match event {
        AgentEvent::SessionStarted(session) => {
            app.review.chat.session = Some(session.clone());
            app.review.chat.messages.push(ReviewChatMessage {
                role: ReviewChatRole::System,
                text: format!("session {session}"),
            });
        }
        AgentEvent::Assistant(text) => app.review.chat.messages.push(ReviewChatMessage {
            role: ReviewChatRole::Assistant,
            text,
        }),
        AgentEvent::Activity(text) => app.review.chat.messages.push(ReviewChatMessage {
            role: ReviewChatRole::System,
            text: format!("activity: {text}"),
        }),
        AgentEvent::Todos(items) => {
            let done = items.iter().filter(|item| item.completed).count();
            app.review.chat.messages.push(ReviewChatMessage {
                role: ReviewChatRole::System,
                text: format!("plan: {done}/{} done", items.len()),
            });
        }
        AgentEvent::SystemMsg(text) | AgentEvent::Error(text) => {
            app.review.chat.messages.push(ReviewChatMessage {
                role: ReviewChatRole::System,
                text,
            });
        }
    }
}

fn push_final_message_if_new(app: &mut App, final_message: String) {
    let final_message = final_message.trim();
    if final_message.is_empty() {
        return;
    }
    let already_seen = app.review.chat.messages.last().is_some_and(|message| {
        message.role == ReviewChatRole::Assistant && message.text.trim() == final_message
    });
    if !already_seen {
        app.review.chat.messages.push(ReviewChatMessage {
            role: ReviewChatRole::Assistant,
            text: final_message.to_string(),
        });
    }
}

fn draw_main_panel(frame: &mut Frame, app: &App, area: Rect) {
    let block = Block::default().borders(Borders::ALL);
    let inner = block.inner(area);
    frame.render_widget(block, area);
    if inner.width == 0 || inner.height == 0 {
        return;
    }

    draw_diff(frame, app, inner);
}

fn draw_right_panel(frame: &mut Frame, app: &App, area: Rect) {
    match app.review.right_panel {
        ReviewRightPanel::Files => draw_file_or_search(frame, app, area),
        ReviewRightPanel::Chat => draw_chat_panel(frame, app, area),
    }
}

fn draw_file_or_search(frame: &mut Frame, app: &App, area: Rect) {
    if app.review.search.mode != SearchMode::Idle {
        draw_search(frame, app, area);
    } else {
        draw_file_list(frame, app, area);
    }
}

fn draw_file_list(frame: &mut Frame, app: &App, area: Rect) {
    let block = Block::default().borders(Borders::ALL).title(" file tree ");
    let inner = block.inner(area);
    frame.render_widget(block, area);

    match &app.review.files {
        LoadState::Idle => draw_dim(frame, inner, "review files are not loaded"),
        LoadState::Loading => draw_dim(frame, inner, "loading changed files..."),
        LoadState::Failed(error) => draw_error(frame, inner, error),
        LoadState::Ready(files) if files.is_empty() => draw_dim(frame, inner, "no changed files"),
        LoadState::Ready(_) => {
            let Some(files) = ordered_files(app) else {
                draw_dim(frame, inner, "review files are not loaded");
                return;
            };
            let height = inner.height as usize;
            let selected_index = selected_index(app);
            let start = selected_index.unwrap_or(0).saturating_sub(height / 2);
            let end = (start + height).min(files.len());
            let items = files[start..end]
                .iter()
                .enumerate()
                .map(|(offset, file)| {
                    let index = start + offset;
                    let selected = Some(index) == selected_index;
                    let badge = slot_badge_for_file(app, file);
                    let style = if selected {
                        Style::default()
                            .fg(Color::Cyan)
                            .add_modifier(Modifier::BOLD | Modifier::REVERSED)
                    } else {
                        Style::default()
                    };
                    ListItem::new(Line::from(vec![
                        Span::styled(
                            format!("{:>2} ", index + 1),
                            Style::default().fg(Color::DarkGray),
                        ),
                        Span::styled(
                            format!("{} ", file.status.short()),
                            status_style(file.status),
                        ),
                        slot_badge_span(badge),
                        Span::styled(file.display_path(), style),
                    ]))
                })
                .collect::<Vec<_>>();
            frame.render_widget(List::new(items), inner);
        }
    }
}

fn draw_search(frame: &mut Frame, app: &App, area: Rect) {
    let title = match app.review.search.mode {
        SearchMode::Input => format!(" rg query: {} ", app.review.search.query),
        SearchMode::Results | SearchMode::Idle => {
            format!(" rg results: {} ", app.review.search.query)
        }
    };
    let block = Block::default().borders(Borders::ALL).title(title);
    let inner = block.inner(area);
    frame.render_widget(block, area);

    match &app.review.search.results {
        LoadState::Idle if app.review.search.mode == SearchMode::Input => {
            let cursor = Span::styled(" ", Style::default().bg(Color::Cyan));
            frame.render_widget(
                Paragraph::new(Line::from(vec![
                    Span::raw(app.review.search.query.clone()),
                    cursor,
                ])),
                inner,
            );
        }
        LoadState::Idle => draw_dim(frame, inner, "type a query and press Enter"),
        LoadState::Loading => draw_dim(frame, inner, "running rg --json..."),
        LoadState::Failed(error) => draw_error(frame, inner, error),
        LoadState::Ready(results) if results.is_empty() => draw_dim(frame, inner, "no matches"),
        LoadState::Ready(results) => {
            let height = inner.height as usize;
            let start = app.review.search.selected.saturating_sub(height / 2);
            let end = (start + height).min(results.len());
            let items = results[start..end]
                .iter()
                .enumerate()
                .map(|(offset, result)| {
                    let index = start + offset;
                    let selected = index == app.review.search.selected;
                    let style = if selected {
                        Style::default()
                            .fg(Color::Cyan)
                            .add_modifier(Modifier::BOLD | Modifier::REVERSED)
                    } else {
                        Style::default()
                    };
                    let column = result.column.map(|c| format!(":{c}")).unwrap_or_default();
                    ListItem::new(Line::from(vec![
                        Span::styled(
                            format!(
                                "{}:{}{} ",
                                result.path.display(),
                                result.line_number,
                                column
                            ),
                            style,
                        ),
                        Span::raw(result.preview.clone()),
                    ]))
                })
                .collect::<Vec<_>>();
            frame.render_widget(List::new(items), inner);
        }
    }
}

fn draw_quick_search_popup(frame: &mut Frame, app: &App, area: Rect) {
    let Some(search) = &app.review.quick_search else {
        return;
    };
    let popup = centered_rect(78, 58, area);
    frame.render_widget(Clear, popup);

    let block = Block::default()
        .borders(Borders::ALL)
        .border_style(Style::default().fg(Color::Cyan))
        .title(format!(" quick search: {} ", search.query));
    let inner = block.inner(popup);
    frame.render_widget(block, popup);
    if inner.width == 0 || inner.height == 0 {
        return;
    }

    let sections = Layout::vertical([Constraint::Min(1), Constraint::Length(1)]).split(inner);
    match &search.results {
        LoadState::Idle if search.query.trim().is_empty() => {
            draw_dim(frame, sections[0], "type to search review files");
        }
        LoadState::Idle => draw_dim(frame, sections[0], "no search has run yet"),
        LoadState::Loading => draw_dim(frame, sections[0], "running rg --json..."),
        LoadState::Failed(error) => draw_error(frame, sections[0], error),
        LoadState::Ready(results) if results.is_empty() => {
            draw_dim(frame, sections[0], "no file results");
        }
        LoadState::Ready(results) => {
            draw_quick_search_results(frame, search, results, sections[0]);
        }
    }
    let hint = "type query  Up/Down result  release Space select  Enter select  Esc cancel";
    frame.render_widget(
        Paragraph::new(hint).style(Style::default().fg(Color::DarkGray)),
        sections[1],
    );
}

fn draw_quick_search_results(
    frame: &mut Frame,
    search: &QuickSearchState,
    results: &[ReviewSearchResult],
    area: Rect,
) {
    let height = area.height as usize;
    let start = search.selected.saturating_sub(height / 2);
    let end = (start + height).min(results.len());
    let items = results[start..end]
        .iter()
        .enumerate()
        .map(|(offset, result)| {
            let index = start + offset;
            let selected = index == search.selected;
            let style = if selected {
                Style::default()
                    .fg(Color::Cyan)
                    .add_modifier(Modifier::BOLD | Modifier::REVERSED)
            } else {
                Style::default()
            };
            let location = result
                .line_number
                .map(|line| {
                    let column = result.column.map(|c| format!(":{c}")).unwrap_or_default();
                    format!(":{line}{column}")
                })
                .unwrap_or_default();
            ListItem::new(Line::from(vec![
                Span::styled(format!("{}{} ", result.path.display(), location), style),
                Span::styled(result.preview.clone(), Style::default().fg(Color::DarkGray)),
            ]))
        })
        .collect::<Vec<_>>();
    frame.render_widget(List::new(items), area);
}

fn draw_diff(frame: &mut Frame, app: &App, area: Rect) {
    let Some(file) = selected_file(app) else {
        draw_dim(frame, area, "select a changed file");
        return;
    };
    let state = app.review.diffs.get(&file.path).unwrap_or(&LoadState::Idle);
    match state {
        LoadState::Idle => draw_dim(frame, area, "diff is not loaded"),
        LoadState::Loading => draw_dim(frame, area, "loading diff..."),
        LoadState::Failed(error) => draw_error(frame, area, error),
        LoadState::Ready(diff) => match &diff.kind {
            FileDiffKind::Binary { message } => draw_error(frame, area, message),
            FileDiffKind::Text { rows, notice } if rows.is_empty() => {
                draw_dim(frame, area, notice.as_deref().unwrap_or("no textual diff"));
            }
            FileDiffKind::Text { rows, .. } => draw_side_by_side(frame, app, area, rows),
        },
    }
}

fn review_diff_area(_app: &App, area: Rect) -> Option<Rect> {
    let layout = review_screen_layout(area);
    let inner = Block::default().borders(Borders::ALL).inner(layout.main);
    (inner.width > 0 && inner.height > 0).then_some(inner)
}

fn visible_diff_rows(app: &App) -> usize {
    review_diff_area(app, app.viewport())
        .map(side_by_side_rows)
        .unwrap_or(0)
}

fn side_by_side_rows(area: Rect) -> usize {
    let panes =
        Layout::horizontal([Constraint::Percentage(50), Constraint::Percentage(50)]).split(area);
    let block = Block::default().borders(Borders::ALL);
    block
        .inner(panes[0])
        .height
        .max(block.inner(panes[1]).height) as usize
}

fn visible_diff_text_width(app: &App) -> usize {
    review_diff_area(app, app.viewport())
        .map(side_by_side_text_width)
        .unwrap_or(0)
}

fn side_by_side_text_width(area: Rect) -> usize {
    let panes =
        Layout::horizontal([Constraint::Percentage(50), Constraint::Percentage(50)]).split(area);
    let block = Block::default().borders(Borders::ALL);
    let old_width = block.inner(panes[0]).width.saturating_sub(7);
    let new_width = block.inner(panes[1]).width.saturating_sub(7);
    old_width.min(new_width) as usize
}

fn draw_side_by_side(frame: &mut Frame, app: &App, area: Rect, rows: &[SideBySideRow]) {
    let panes =
        Layout::horizontal([Constraint::Percentage(50), Constraint::Percentage(50)]).split(area);
    let badge = selected_file(app)
        .as_ref()
        .and_then(|file| slot_badge_for_file(app, file))
        .map(|slot| format!(" [{slot}]"))
        .unwrap_or_default();
    let (added, removed, modified) = count_changes(rows);
    let old_block = Block::default().borders(Borders::ALL).title(pane_title(
        "old",
        &badge,
        '-',
        removed + modified,
        Color::Red,
    ));
    let new_block = Block::default().borders(Borders::ALL).title(pane_title(
        "new",
        &badge,
        '+',
        added + modified,
        Color::Green,
    ));
    let old_inner = old_block.inner(panes[0]);
    let new_inner = new_block.inner(panes[1]);
    frame.render_widget(old_block, panes[0]);
    frame.render_widget(new_block, panes[1]);

    let visible = rows
        .iter()
        .skip(app.review.diff_scroll)
        .take(old_inner.height.max(new_inner.height) as usize)
        .collect::<Vec<_>>();
    let old_lines = visible
        .iter()
        .map(|row| {
            diff_line(
                row.old_line,
                &row.old_text,
                row.kind,
                true,
                old_inner.width,
                app.review.diff_x_scroll,
            )
        })
        .collect::<Vec<_>>();
    let new_lines = visible
        .iter()
        .map(|row| {
            diff_line(
                row.new_line,
                &row.new_text,
                row.kind,
                false,
                new_inner.width,
                app.review.diff_x_scroll,
            )
        })
        .collect::<Vec<_>>();
    frame.render_widget(Paragraph::new(Text::from(old_lines)), old_inner);
    frame.render_widget(Paragraph::new(Text::from(new_lines)), new_inner);
}

/// One side of a single diff row: a line number, a change sign, then the text,
/// tinted across the full pane width so additions and removals read at a glance.
/// The absent side of an add/remove is drawn as faint filler, so the eye lands
/// on which side actually carries the line.
fn diff_line(
    line_number: Option<u32>,
    text: &str,
    kind: DiffRowKind,
    old_side: bool,
    width: u16,
    x_scroll: usize,
) -> Line<'static> {
    let face = RowFace::resolve(kind, old_side);
    if face == RowFace::Filler {
        return Line::from(Span::styled(
            " ".repeat(width as usize),
            Style::default().bg(FILLER_BG),
        ));
    }

    let (sign, fg, bg) = face.style();
    let with_bg = |style: Style| match bg {
        Some(color) => style.bg(color),
        None => style,
    };

    let number = line_number
        .map(|line| format!("{line:>4}"))
        .unwrap_or_else(|| "    ".to_string());
    let text_width = width.saturating_sub(7) as usize;
    let clipped = clip_text(text, text_width, x_scroll);
    let padded = format!("{clipped:<text_width$}");

    let gutter = with_bg(Style::default().fg(Color::DarkGray));
    Line::from(vec![
        Span::styled(number, gutter),
        Span::styled(" ", gutter),
        Span::styled(
            sign.to_string(),
            with_bg(Style::default().fg(fg).add_modifier(Modifier::BOLD)),
        ),
        Span::styled(" ", gutter),
        Span::styled(padded, with_bg(Style::default().fg(fg))),
    ])
}

/// Subtle row backgrounds: enough to group a change at a glance without shouting.
const ADDED_BG: Color = Color::Indexed(22);
const REMOVED_BG: Color = Color::Indexed(52);
const FILLER_BG: Color = Color::Indexed(235);

/// How one side of a row should read: an unchanged line, the added/removed half
/// of a change, or filler for the side that has no line at all.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RowFace {
    Context,
    Added,
    Removed,
    Filler,
}

impl RowFace {
    fn resolve(kind: DiffRowKind, old_side: bool) -> Self {
        match (kind, old_side) {
            (DiffRowKind::Context, _) => RowFace::Context,
            (DiffRowKind::Added, true) => RowFace::Filler,
            (DiffRowKind::Added, false) => RowFace::Added,
            (DiffRowKind::Removed, true) => RowFace::Removed,
            (DiffRowKind::Removed, false) => RowFace::Filler,
            // A modification is a removed line paired with an added line, so each
            // side wears the matching colour instead of a separate "modified" hue.
            (DiffRowKind::Modified, true) => RowFace::Removed,
            (DiffRowKind::Modified, false) => RowFace::Added,
        }
    }

    /// The gutter sign, text colour, and optional row background for this face.
    fn style(self) -> (char, Color, Option<Color>) {
        match self {
            RowFace::Context => (' ', Color::Reset, None),
            RowFace::Added => ('+', Color::LightGreen, Some(ADDED_BG)),
            RowFace::Removed => ('-', Color::LightRed, Some(REMOVED_BG)),
            RowFace::Filler => (' ', Color::DarkGray, Some(FILLER_BG)),
        }
    }
}

fn count_changes(rows: &[SideBySideRow]) -> (usize, usize, usize) {
    let mut added = 0;
    let mut removed = 0;
    let mut modified = 0;
    for row in rows {
        match row.kind {
            DiffRowKind::Added => added += 1,
            DiffRowKind::Removed => removed += 1,
            DiffRowKind::Modified => modified += 1,
            DiffRowKind::Context => {}
        }
    }
    (added, removed, modified)
}

/// A diff pane heading: name, optional quick-access badge, and a coloured change
/// count (e.g. `+18` / `-7`) so the size of the change is visible up front.
fn pane_title(name: &str, badge: &str, sign: char, count: usize, color: Color) -> Line<'static> {
    let mut spans = vec![Span::raw(format!(" {name}{badge} "))];
    if count > 0 {
        spans.push(Span::styled(
            format!("{sign}{count} "),
            Style::default().fg(color).add_modifier(Modifier::BOLD),
        ));
    }
    Line::from(spans)
}

fn draw_chat_panel(frame: &mut Frame, app: &App, area: Rect) {
    let running = if app.review.chat.running {
        " | running"
    } else {
        ""
    };
    let block = Block::default().borders(Borders::ALL).title(format!(
        " ai chat | {} | read-only{} ",
        app.review.chat.agent.label(),
        running
    ));
    let inner = block.inner(area);
    frame.render_widget(block, area);
    if inner.width == 0 || inner.height == 0 {
        return;
    }

    let input_height = 3.min(inner.height);
    let sections =
        Layout::vertical([Constraint::Min(1), Constraint::Length(input_height)]).split(inner);
    draw_chat_messages(frame, app, sections[0]);
    draw_chat_input(frame, app, sections[1]);
}

fn draw_chat_messages(frame: &mut Frame, app: &App, area: Rect) {
    if app.review.chat.messages.is_empty() {
        draw_dim(frame, area, "no review chat yet");
        return;
    }
    let mut lines = Vec::new();
    for message in &app.review.chat.messages {
        let style = match message.role {
            ReviewChatRole::User => Style::default().fg(Color::Cyan),
            ReviewChatRole::Assistant => Style::default(),
            ReviewChatRole::System => Style::default().fg(Color::DarkGray),
        };
        lines.push(Line::from(Span::styled(
            format!("{}: {}", chat_role_label(message.role), message.text),
            style,
        )));
    }
    let height = area.height as usize;
    let start = lines.len().saturating_sub(height);
    frame.render_widget(
        Paragraph::new(Text::from(lines[start..].to_vec())).wrap(Wrap { trim: false }),
        area,
    );
}

fn draw_chat_input(frame: &mut Frame, app: &App, area: Rect) {
    let active = app.review.chat.input.is_some();
    let border_style = if active {
        Style::default()
            .fg(Color::Cyan)
            .add_modifier(Modifier::BOLD)
    } else {
        Style::default().fg(Color::DarkGray)
    };
    let block = Block::default()
        .borders(Borders::ALL)
        .border_style(border_style)
        .title(" message ");
    let inner = block.inner(area);
    frame.render_widget(block, area);

    let line = match &app.review.chat.input {
        Some(input) => Line::from(vec![
            Span::raw("> "),
            Span::raw(input.clone()),
            Span::styled(" ", Style::default().bg(Color::Cyan)),
        ]),
        None => Line::from(Span::styled("> ", Style::default().fg(Color::DarkGray))),
    };
    frame.render_widget(Paragraph::new(line), inner);
}

fn draw_footer(frame: &mut Frame, app: &App, area: Rect) {
    let hint = if app.review.quick_search.is_some() {
        "QUICK SEARCH  type query  Up/Down:result  release Space/Enter:select  Esc:cancel"
    } else if app.review.chat.input.is_some() {
        "CHAT  Enter:send  Esc:cancel"
    } else if app.review.search.mode == SearchMode::Input {
        "SEARCH  type query  Enter:rg  Esc:cancel"
    } else if app.review.search.mode == SearchMode::Results {
        "SEARCH RESULTS  j/k:result  Enter:open  /:new search  Esc:close"
    } else if app.review.pending == Some(ReviewPendingCommand::Pin) {
        "PIN  assign:p1..p9  Esc:cancel"
    } else if app.review.pending == Some(ReviewPendingCommand::Mode) {
        "MODE  smart:m1  alphabetical:m2  ai:m3  Esc:cancel"
    } else {
        "Tab:file tree/chat  hold Space:quick search  m*:mode  p*:pin  1..9:jump  j/k:files  wheel/PgUp/PgDn:diff  Shift-wheel/h/l:wide  / or s:search  Enter:chat  g:agent cli  u:refresh  e/Esc:edit"
    };
    frame.render_widget(
        Paragraph::new(hint).style(Style::default().fg(Color::DarkGray)),
        area,
    );
}

fn slot_badge_for_file(app: &App, file: &ReviewFile) -> Option<QuickAccessSlot> {
    app.review.quick_access.slot_for(&file.id())
}

fn slot_badge_span(slot: Option<QuickAccessSlot>) -> Span<'static> {
    match slot {
        Some(slot) => Span::styled(format!("[{slot}] "), Style::default().fg(Color::Magenta)),
        None => Span::raw(""),
    }
}

fn draw_status(frame: &mut Frame, app: &App, area: Rect) {
    let file = selected_file(app)
        .map(|file| file.display_path())
        .unwrap_or_else(|| "-".to_string());
    let text = format!(
        " REVIEW  {}  file {}  |  {}",
        app.review.scope.label(),
        file,
        app.status
    );
    frame.render_widget(
        Paragraph::new(text).style(Style::default().bg(Color::Indexed(236)).fg(Color::White)),
        area,
    );
}

fn draw_dim(frame: &mut Frame, area: Rect, text: &str) {
    frame.render_widget(
        Paragraph::new(text)
            .style(Style::default().fg(Color::DarkGray))
            .wrap(Wrap { trim: false }),
        area,
    );
}

fn draw_error(frame: &mut Frame, area: Rect, text: &str) {
    Clear.render(area, frame.buffer_mut());
    frame.render_widget(
        Paragraph::new(text)
            .style(Style::default().fg(Color::Red))
            .wrap(Wrap { trim: false }),
        area,
    );
}

fn selected_file(app: &App) -> Option<ReviewFile> {
    let selected = app.review.selected.as_ref()?;
    ready_files(app)?
        .iter()
        .find(|file| file.id() == *selected)
        .cloned()
}

fn ready_files(app: &App) -> Option<&[ReviewFile]> {
    match &app.review.files {
        LoadState::Ready(files) => Some(files),
        _ => None,
    }
}

fn ordered_files(app: &App) -> Option<Vec<ReviewFile>> {
    ready_files(app).map(|files| ordering::files_in_order(files, &app.review.order.file_ids))
}

fn selected_index(app: &App) -> Option<usize> {
    let selected = app.review.selected.as_ref()?;
    app.review
        .order
        .file_ids
        .iter()
        .position(|file_id| file_id == selected)
}

fn file_count(app: &App) -> usize {
    ordered_files(app).map_or(0, |files| files.len())
}

fn max_diff_scroll(app: &App) -> usize {
    let Some(file) = selected_file(app) else {
        return 0;
    };
    match app.review.diffs.get(&file.path) {
        Some(LoadState::Ready(FileDiff {
            kind: FileDiffKind::Text { rows, .. },
            ..
        })) => rows.len().saturating_sub(visible_diff_rows(app).max(1)),
        _ => 0,
    }
}

fn max_diff_x_scroll(app: &App) -> usize {
    let Some(file) = selected_file(app) else {
        return 0;
    };
    match app.review.diffs.get(&file.path) {
        Some(LoadState::Ready(FileDiff {
            kind: FileDiffKind::Text { rows, .. },
            ..
        })) => rows
            .iter()
            .map(|row| {
                row.old_text
                    .chars()
                    .count()
                    .max(row.new_text.chars().count())
            })
            .max()
            .unwrap_or(0)
            .saturating_sub(visible_diff_text_width(app)),
        _ => 0,
    }
}

fn diff_page_len(app: &App) -> usize {
    visible_diff_rows(app).saturating_sub(1).max(1)
}

fn current_search_result(app: &App) -> Option<&RgMatch> {
    match &app.review.search.results {
        LoadState::Ready(results) => results.get(app.review.search.selected),
        _ => None,
    }
}

fn clip_text(text: &str, width: usize, x_scroll: usize) -> String {
    if width == 0 {
        return String::new();
    }
    text.chars().skip(x_scroll).take(width).collect()
}

fn status_style(status: crate::review::files::ReviewFileStatus) -> Style {
    use crate::review::files::ReviewFileStatus;
    match status {
        ReviewFileStatus::Added | ReviewFileStatus::Untracked => Style::default().fg(Color::Green),
        ReviewFileStatus::Deleted => Style::default().fg(Color::Red),
        ReviewFileStatus::Renamed | ReviewFileStatus::Copied => Style::default().fg(Color::Blue),
        ReviewFileStatus::Conflict => Style::default().fg(Color::Red).add_modifier(Modifier::BOLD),
        ReviewFileStatus::Modified | ReviewFileStatus::TypeChanged => {
            Style::default().fg(Color::Yellow)
        }
    }
}

fn chat_role_label(role: ReviewChatRole) -> &'static str {
    match role {
        ReviewChatRole::User => "you",
        ReviewChatRole::Assistant => "agent",
        ReviewChatRole::System => "system",
    }
}

fn plain_text_key(key: KeyEvent) -> bool {
    !(key.modifiers.contains(KeyModifiers::CONTROL) || key.modifiers.contains(KeyModifiers::SUPER))
}

fn plural(count: usize) -> &'static str {
    if count == 1 { "" } else { "s" }
}

fn contains(area: Rect, x: u16, y: u16) -> bool {
    x >= area.x
        && x < area.x.saturating_add(area.width)
        && y >= area.y
        && y < area.y.saturating_add(area.height)
}

fn centered_rect(percent_x: u16, percent_y: u16, area: Rect) -> Rect {
    let vertical = Layout::vertical([
        Constraint::Percentage((100 - percent_y) / 2),
        Constraint::Percentage(percent_y),
        Constraint::Percentage((100 - percent_y) / 2),
    ])
    .split(area);
    Layout::horizontal([
        Constraint::Percentage((100 - percent_x) / 2),
        Constraint::Percentage(percent_x),
        Constraint::Percentage((100 - percent_x) / 2),
    ])
    .split(vertical[1])[1]
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::review::files::ReviewFileStatus;
    use crate::tree::{AgentKind, Tree};
    use std::path::PathBuf;

    #[test]
    fn clip_text_applies_horizontal_scroll() {
        assert_eq!(clip_text("abcdef", 3, 0), "abc");
        assert_eq!(clip_text("abcdef", 3, 2), "cde");
    }

    #[test]
    fn review_state_starts_with_default_agent_and_files_panel() {
        let state = ReviewState::new(AgentKind::Claude);

        assert_eq!(state.scope, ReviewScope::HeadToWorkingTree);
        assert_eq!(state.chat.agent, AgentKind::Claude);
        assert_eq!(state.right_panel, ReviewRightPanel::Files);
    }

    #[test]
    fn tab_toggles_review_right_panel() {
        let mut app = app_in_review();

        on_key(&mut app, key(KeyCode::Tab, KeyEventKind::Press));
        assert_eq!(app.review.right_panel, ReviewRightPanel::Chat);
        assert_eq!(app.status, "review right pane: chat");

        on_key(&mut app, key(KeyCode::Tab, KeyEventKind::Press));
        assert_eq!(app.review.right_panel, ReviewRightPanel::Files);
        assert_eq!(app.status, "review right pane: file tree");
    }

    #[test]
    fn chat_entry_switches_review_right_panel_to_chat() {
        let mut app = app_in_review();

        on_key(&mut app, key(KeyCode::Enter, KeyEventKind::Press));

        assert_eq!(app.review.right_panel, ReviewRightPanel::Chat);
        assert!(app.review.chat.input.is_some());
    }

    #[test]
    fn search_entry_switches_review_right_panel_to_files() {
        let mut app = app_in_review();
        app.review.right_panel = ReviewRightPanel::Chat;

        on_key(&mut app, key(KeyCode::Char('/'), KeyEventKind::Press));

        assert_eq!(app.review.right_panel, ReviewRightPanel::Files);
        assert_eq!(app.review.search.mode, SearchMode::Input);
    }

    #[test]
    fn g_cycles_review_chat_agent_like_editor_agent_shortcut() {
        let mut app = app_in_review();

        on_key(&mut app, key(KeyCode::Char('g'), KeyEventKind::Press));

        assert_eq!(app.review.chat.agent, AgentKind::Cursor);
        assert_eq!(app.review.right_panel, ReviewRightPanel::Chat);
        assert!(app.status.contains("cursor"));
    }

    #[test]
    fn space_press_opens_quick_search_in_review() {
        let mut app = app_in_review();

        on_key(&mut app, key(KeyCode::Char(' '), KeyEventKind::Press));

        assert!(app.review.quick_search.is_some());
    }

    #[test]
    fn space_repeat_does_not_add_to_quick_search_query() {
        let mut app = app_in_review();

        on_key(&mut app, key(KeyCode::Char(' '), KeyEventKind::Press));
        on_key(&mut app, key(KeyCode::Char(' '), KeyEventKind::Repeat));

        assert_eq!(
            app.review
                .quick_search
                .as_ref()
                .map(|search| search.query.as_str()),
            Some("")
        );
    }

    #[test]
    fn chat_input_keeps_space_as_text() {
        let mut app = app_in_review();
        app.review.chat.input = Some(String::new());

        on_key(&mut app, key(KeyCode::Char(' '), KeyEventKind::Press));

        assert!(app.review.quick_search.is_none());
        assert_eq!(app.review.chat.input.as_deref(), Some(" "));
    }

    #[test]
    fn pin_chord_assigns_selected_file_to_slot() {
        let mut app = app_in_review();
        let files = vec![review_file("src/first.rs"), review_file("src/second.rs")];
        let first_id = files[0].id();
        set_review_files(&mut app, files);

        on_key(&mut app, key(KeyCode::Char('p'), KeyEventKind::Press));
        on_key(&mut app, key(KeyCode::Char('1'), KeyEventKind::Press));

        assert_eq!(app.review.pending, None);
        assert_eq!(
            app.review.quick_access.slot_for(&first_id),
            QuickAccessSlot::from_digit('1')
        );
        assert_eq!(app.status, "quick access slot 1: pinned M src/first.rs");
    }

    #[test]
    fn bare_digit_jumps_to_pinned_slot() {
        let mut app = app_in_review();
        let files = vec![review_file("src/first.rs"), review_file("src/second.rs")];
        let first_id = files[0].id();
        let second_id = files[1].id();
        set_review_files(&mut app, files);
        app.review.selected = Some(second_id);
        app.review
            .diffs
            .insert(PathBuf::from("src/first.rs"), LoadState::Loading);
        app.review
            .quick_access
            .pin(QuickAccessSlot::from_digit('1').unwrap(), first_id.clone());

        on_key(&mut app, key(KeyCode::Char('1'), KeyEventKind::Press));

        assert_eq!(app.review.selected, Some(first_id));
        assert_eq!(app.status, "quick access slot 1: selected M src/first.rs");
    }

    #[test]
    fn bare_digit_reports_empty_slot() {
        let mut app = app_in_review();
        set_review_files(&mut app, vec![review_file("src/first.rs")]);

        on_key(&mut app, key(KeyCode::Char('1'), KeyEventKind::Press));

        assert_eq!(app.status, "quick access slot 1 is empty");
    }

    #[test]
    fn invalid_pin_chord_clears_pending() {
        let mut app = app_in_review();

        on_key(&mut app, key(KeyCode::Char('p'), KeyEventKind::Press));
        on_key(&mut app, key(KeyCode::Char('x'), KeyEventKind::Press));

        assert_eq!(app.review.pending, None);
        assert_eq!(app.status, "invalid pin chord px; use p1..p9 or Esc");
    }

    #[test]
    fn digit_inside_chat_input_is_text_not_jump() {
        let mut app = app_in_review();
        let first = review_file("src/first.rs");
        let first_id = first.id();
        set_review_files(&mut app, vec![first]);
        app.review.chat.input = Some(String::new());

        on_key(&mut app, key(KeyCode::Char('1'), KeyEventKind::Press));

        assert_eq!(app.review.chat.input.as_deref(), Some("1"));
        assert_eq!(app.review.selected, Some(first_id));
    }

    #[test]
    fn digit_inside_quick_search_is_query_text_not_jump() {
        let mut app = app_in_review();
        app.review.files = LoadState::Loading;

        on_key(&mut app, key(KeyCode::Char(' '), KeyEventKind::Press));
        on_key(&mut app, key(KeyCode::Char('1'), KeyEventKind::Press));

        assert_eq!(
            app.review
                .quick_search
                .as_ref()
                .map(|search| search.query.as_str()),
            Some("1")
        );
    }

    #[test]
    fn mode_chord_m2_applies_alphabetical_order_and_keeps_selection() {
        let mut app = app_in_review();
        let zed = review_file("z.rs");
        let alpha = review_file("a.rs");
        let zed_id = zed.id();
        set_review_files(&mut app, vec![zed.clone(), alpha.clone()]);
        app.review.order = ReviewOrder::new(ReviewOrderMode::Smart, vec![zed.id(), alpha.id()]);
        app.review.selected = Some(zed_id.clone());
        app.review
            .diffs
            .insert(zed.path.clone(), LoadState::Loading);

        on_key(&mut app, key(KeyCode::Char('m'), KeyEventKind::Press));
        on_key(&mut app, key(KeyCode::Char('2'), KeyEventKind::Press));

        assert_eq!(app.review.pending, None);
        assert_eq!(app.review.order.mode, ReviewOrderMode::Alphabetical);
        assert_eq!(app.review.order.file_ids, vec![alpha.id(), zed.id()]);
        assert_eq!(app.review.selected, Some(zed_id));
    }

    #[test]
    fn pending_mode_digit_wins_over_quick_access_jump() {
        let mut app = app_in_review();
        let zed = review_file("z.rs");
        let alpha = review_file("a.rs");
        let zed_id = zed.id();
        set_review_files(&mut app, vec![zed.clone(), alpha.clone()]);
        app.review.order = ReviewOrder::new(ReviewOrderMode::Smart, vec![zed.id(), alpha.id()]);
        app.review.selected = Some(zed_id.clone());
        app.review
            .diffs
            .insert(zed.path.clone(), LoadState::Loading);
        app.review
            .quick_access
            .pin(QuickAccessSlot::from_digit('2').unwrap(), alpha.id());

        on_key(&mut app, key(KeyCode::Char('m'), KeyEventKind::Press));
        on_key(&mut app, key(KeyCode::Char('2'), KeyEventKind::Press));

        assert_eq!(app.review.order.mode, ReviewOrderMode::Alphabetical);
        assert_eq!(app.review.selected, Some(zed_id));
    }

    #[test]
    fn ordering_loaded_keeps_selected_file_when_present() {
        let mut app = app_in_review();
        let first = review_file("first.rs");
        let second = review_file("second.rs");
        let second_id = second.id();
        set_review_files(&mut app, vec![first.clone(), second.clone()]);
        app.review.selected = Some(second_id.clone());
        app.review
            .diffs
            .insert(second.path.clone(), LoadState::Loading);
        let fingerprint = current_files_fingerprint(&app).unwrap();
        app.review.ordering_request = Some(OrderingRequest {
            request_id: 7,
            mode: ReviewOrderMode::Smart,
            fingerprint: fingerprint.clone(),
        });

        on_ordering_loaded(
            &mut app,
            7,
            ReviewOrderMode::Smart,
            &fingerprint,
            Ok(vec![second.id(), first.id()]),
        );

        assert_eq!(app.review.order.mode, ReviewOrderMode::Smart);
        assert_eq!(app.review.selected, Some(second_id));
        assert_eq!(app.status, "ordering: smart");
    }

    #[test]
    fn ai_ordering_failure_keeps_previous_order() {
        let mut app = app_in_review();
        let first = review_file("first.rs");
        set_review_files(&mut app, vec![first.clone()]);
        let previous_order = app.review.order.clone();
        let fingerprint = current_files_fingerprint(&app).unwrap();
        app.review.ordering_request = Some(OrderingRequest {
            request_id: 3,
            mode: ReviewOrderMode::Ai,
            fingerprint: fingerprint.clone(),
        });

        on_ordering_loaded(
            &mut app,
            3,
            ReviewOrderMode::Ai,
            &fingerprint,
            Err("duplicate file id M first.rs in structured response".to_string()),
        );

        assert_eq!(app.review.order, previous_order);
        assert!(app.status.contains("AI ordering failed"));
        assert!(app.status.contains("press m3 to try again"));
    }

    #[test]
    fn modified_row_reads_as_removed_then_added() {
        assert_eq!(
            RowFace::resolve(DiffRowKind::Modified, true),
            RowFace::Removed
        );
        assert_eq!(
            RowFace::resolve(DiffRowKind::Modified, false),
            RowFace::Added
        );
    }

    #[test]
    fn pure_add_remove_show_filler_on_the_empty_side() {
        assert_eq!(RowFace::resolve(DiffRowKind::Added, true), RowFace::Filler);
        assert_eq!(RowFace::resolve(DiffRowKind::Added, false), RowFace::Added);
        assert_eq!(
            RowFace::resolve(DiffRowKind::Removed, false),
            RowFace::Filler
        );
        assert_eq!(
            RowFace::resolve(DiffRowKind::Removed, true),
            RowFace::Removed
        );
    }

    #[test]
    fn count_changes_tallies_each_kind() {
        let rows = vec![
            side_row(DiffRowKind::Context),
            side_row(DiffRowKind::Added),
            side_row(DiffRowKind::Added),
            side_row(DiffRowKind::Removed),
            side_row(DiffRowKind::Modified),
        ];

        assert_eq!(count_changes(&rows), (2, 1, 1));
    }

    #[test]
    fn diff_line_carries_change_sign_and_fills_pane_width() {
        let added = diff_line(Some(3), "hi", DiffRowKind::Added, false, 20, 0);
        let signs: String = added
            .spans
            .iter()
            .map(|span| span.content.as_ref())
            .collect();
        assert!(signs.contains('+'), "added line should show a + sign");

        // The filler side of an add is one full-width blank span, so the absent
        // line reads as empty rather than as a stray gutter.
        let filler = diff_line(None, "", DiffRowKind::Added, true, 20, 0);
        assert_eq!(filler.spans.len(), 1);
        assert_eq!(filler.spans[0].content.chars().count(), 20);
    }

    #[test]
    fn max_diff_scroll_leaves_full_viewport_at_bottom() {
        let mut app = app_in_review();
        app.set_viewport(Rect::new(0, 0, 100, 40));
        let file = review_file("src/long.rs");
        let path = file.path.clone();
        set_review_files(&mut app, vec![file.clone()]);
        app.review
            .diffs
            .insert(path, LoadState::Ready(text_diff(file, 40)));

        assert_eq!(
            max_diff_scroll(&app),
            40usize.saturating_sub(visible_diff_rows(&app))
        );
    }

    #[test]
    fn page_down_scrolls_by_visible_diff_page() {
        let mut app = app_in_review();
        app.set_viewport(Rect::new(0, 0, 100, 40));
        let file = review_file("src/long.rs");
        let path = file.path.clone();
        set_review_files(&mut app, vec![file.clone()]);
        app.review
            .diffs
            .insert(path, LoadState::Ready(text_diff(file, 80)));

        on_key(&mut app, key(KeyCode::PageDown, KeyEventKind::Press));

        assert_eq!(app.review.diff_scroll, diff_page_len(&app));
    }

    #[test]
    fn mouse_wheel_scrolls_diff_only_inside_diff_area() {
        let mut app = app_in_review();
        app.set_viewport(Rect::new(0, 0, 100, 40));
        let file = review_file("src/long.rs");
        let path = file.path.clone();
        set_review_files(&mut app, vec![file.clone()]);
        app.review
            .diffs
            .insert(path, LoadState::Ready(text_diff(file, 80)));

        let area = app.viewport();
        let diff = review_diff_area(&app, area).expect("diff area");
        on_mouse(
            &mut app,
            mouse(
                MouseEventKind::ScrollDown,
                diff.x,
                diff.y,
                KeyModifiers::NONE,
            ),
            area,
        );
        assert_eq!(app.review.diff_scroll, 3);

        on_mouse(
            &mut app,
            mouse(MouseEventKind::ScrollDown, 0, 0, KeyModifiers::NONE),
            area,
        );
        assert_eq!(app.review.diff_scroll, 3);
    }

    #[test]
    fn horizontal_diff_scroll_clamps_to_longest_visible_line() {
        let mut app = app_in_review();
        app.set_viewport(Rect::new(0, 0, 100, 40));
        let file = review_file("src/long.rs");
        let path = file.path.clone();
        set_review_files(&mut app, vec![file.clone()]);
        let mut diff = text_diff(file, 1);
        if let FileDiffKind::Text { rows, .. } = &mut diff.kind {
            rows[0].new_text = "x".repeat(120);
        }
        app.review.diffs.insert(path, LoadState::Ready(diff));

        scroll_diff_x(&mut app, 10_000);

        assert_eq!(app.review.diff_x_scroll, max_diff_x_scroll(&app));
    }

    fn side_row(kind: DiffRowKind) -> SideBySideRow {
        SideBySideRow {
            old_line: Some(1),
            new_line: Some(1),
            old_text: "x".to_string(),
            new_text: "x".to_string(),
            kind,
        }
    }

    fn text_diff(file: ReviewFile, row_count: usize) -> FileDiff {
        FileDiff {
            file,
            scope: ReviewScope::HeadToWorkingTree,
            kind: FileDiffKind::Text {
                rows: (0..row_count)
                    .map(|index| SideBySideRow {
                        old_line: Some(index as u32 + 1),
                        new_line: Some(index as u32 + 1),
                        old_text: format!("old line {index}"),
                        new_text: format!("new line {index}"),
                        kind: DiffRowKind::Modified,
                    })
                    .collect(),
                notice: None,
            },
        }
    }

    fn app_in_review() -> App {
        let (run_tx, _run_rx) = mpsc::unbounded_channel();
        let (review_tx, _review_rx) = mpsc::unbounded_channel();
        let mut app = App::new(
            Tree::default(),
            None,
            AgentKind::Codex,
            run_tx,
            review_tx,
            false,
        );
        app.mode = Mode::Review;
        app.review.files = LoadState::Ready(Vec::new());
        app
    }

    fn set_review_files(app: &mut App, files: Vec<ReviewFile>) {
        let order = ordering::alphabetical_order(&files);
        app.review.selected = order.first().cloned();
        app.review.order = ReviewOrder::new(ReviewOrderMode::Alphabetical, order);
        app.review.files = LoadState::Ready(files);
    }

    fn review_file(path: &str) -> ReviewFile {
        ReviewFile {
            path: PathBuf::from(path),
            old_path: None,
            status: ReviewFileStatus::Modified,
        }
    }

    fn key(code: KeyCode, kind: KeyEventKind) -> KeyEvent {
        KeyEvent::new_with_kind(code, KeyModifiers::NONE, kind)
    }

    fn mouse(kind: MouseEventKind, column: u16, row: u16, modifiers: KeyModifiers) -> MouseEvent {
        MouseEvent {
            kind,
            column,
            row,
            modifiers,
        }
    }
}
