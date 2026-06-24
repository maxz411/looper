//! Vim-like modal editing. Pure tree mutations live in `tree.rs`; this file only
//! maps keystrokes to those ops and to the small editor state machine.

use ratatui::crossterm::event::{KeyCode, KeyEvent, KeyModifiers};

use crate::tree::{BlockType, Blocker, Node, NodeId, is_variable_name};

use super::app::{
    App, Dir, EditMode, EditorState, Field, PendingCommand, Picker, PickerItem, PickerKind,
};
use super::review;
use super::shortcuts;

pub fn on_key(app: &mut App, key: KeyEvent) {
    if app.editor.picker.is_some() {
        picker_key(app, key);
        return;
    }
    match app.editor.mode {
        EditMode::Normal => normal_key(app, key),
        EditMode::Insert => insert_key(app, key),
    }
}

fn normal_key(app: &mut App, key: KeyEvent) {
    if app.live_editing() {
        live_normal_key(app, key);
        return;
    }
    if app.editor.grabbed.is_some() {
        grabbed_key(app, key);
        return;
    }
    if run_pending_command(app, key) {
        return;
    }

    match key.code {
        KeyCode::Char('q') => app.request_quit(),
        KeyCode::Char('.') => review::enter(app),
        KeyCode::Char('r') => start_run_chord(app),
        KeyCode::Char('s') => app.save(),
        KeyCode::Char('t') => {
            app.show_titles = !app.show_titles;
        }
        KeyCode::Char('j') | KeyCode::Down => app.move_selection(Dir::Down),
        KeyCode::Char('k') | KeyCode::Up => app.move_selection(Dir::Up),
        KeyCode::Char('h') | KeyCode::Left => app.move_selection(Dir::Left),
        KeyCode::Char('l') | KeyCode::Right => app.move_selection(Dir::Right),
        KeyCode::Char('a') => start_add_chord(app),
        KeyCode::Char('v') => start_variable_chord(app),
        KeyCode::Char('u') => app.undo(),
        KeyCode::Char('b') => open_picker(app),
        KeyCode::Char('B') => pop_blocker(app),
        KeyCode::Char('d') => start_delete_chord(app),
        KeyCode::Char('c') => app.enter_select_mode(),
        KeyCode::Char('m') => start_grab(app),
        KeyCode::Char('e') => cycle_engagement(app),
        KeyCode::Char('g') => cycle_agent(app),
        KeyCode::Char('i') | KeyCode::Enter => enter_insert(app),
        KeyCode::Tab => app.editor.field = app.editor.field.toggle(),
        _ => {}
    }
}

fn live_normal_key(app: &mut App, key: KeyEvent) {
    if app.editor.grabbed.take().is_some() {
        app.set_status("released grab: live edits cannot move running graphs");
    }
    if run_live_pending_command(app, key) {
        return;
    }

    match key.code {
        KeyCode::Char('q') => app.request_quit(),
        KeyCode::Char('e') => {
            app.mode = super::app::Mode::Runner;
            app.set_status("runner");
        }
        KeyCode::Char('s') => app.save(),
        KeyCode::Char('t') => {
            app.show_titles = !app.show_titles;
        }
        KeyCode::Char('j') | KeyCode::Down => app.move_selection(Dir::Down),
        KeyCode::Char('k') | KeyCode::Up => app.move_selection(Dir::Up),
        KeyCode::Char('h') | KeyCode::Left => app.move_selection(Dir::Left),
        KeyCode::Char('l') | KeyCode::Right => app.move_selection(Dir::Right),
        KeyCode::Char('a') => start_add_chord(app),
        KeyCode::Char('c') => app.enter_select_mode(),
        KeyCode::Char('i') | KeyCode::Enter => enter_insert(app),
        KeyCode::Tab => {
            if app.selected_node_live_editable() {
                app.editor.field = match app.editor.field {
                    Field::Prompt | Field::Title => app.editor.field.toggle(),
                    Field::VariableName | Field::VariablePrompt => Field::Prompt,
                };
            } else {
                app.set_status("live edit: selected node already started");
            }
        }
        _ => {}
    }
}

fn run_live_pending_command(app: &mut App, key: KeyEvent) -> bool {
    let Some(pending) = app.editor.pending else {
        return false;
    };
    if pending != PendingCommand::Add {
        app.editor.pending = None;
        app.set_status("live edit: only add and pending-node prompt edits are allowed");
        return true;
    }
    app.editor.pending = None;
    run_add_chord(app, key);
    true
}

fn start_grab(app: &mut App) {
    let Some(selected) = app.selected.clone() else {
        app.set_status("select a node to grab");
        return;
    };
    if app.tree.get(&selected).is_none() {
        app.set_status(format!("cannot grab missing node {selected}"));
        return;
    }
    app.editor.pending = None;
    app.editor.grabbed = Some(selected.clone());
    if app.editor.field.is_variable() {
        app.editor.field = Field::Prompt;
    }
    app.set_status(format!("grabbed {selected}: arrows move · m/Esc release"));
}

fn grabbed_key(app: &mut App, key: KeyEvent) {
    match key.code {
        KeyCode::Esc | KeyCode::Char('m') => release_grab(app),
        KeyCode::Char('j') | KeyCode::Down => move_grabbed_node(app, Dir::Down),
        KeyCode::Char('k') | KeyCode::Up => move_grabbed_node(app, Dir::Up),
        KeyCode::Char('h') | KeyCode::Left => move_grabbed_node(app, Dir::Left),
        KeyCode::Char('l') | KeyCode::Right => move_grabbed_node(app, Dir::Right),
        _ => {}
    }
}

fn release_grab(app: &mut App) {
    let released = app.editor.grabbed.take();
    match released {
        Some(id) => app.set_status(format!("released {id}")),
        None => app.set_status("ready"),
    }
}

fn move_grabbed_node(app: &mut App, dir: Dir) {
    let Some(grabbed) = app.editor.grabbed.clone() else {
        return;
    };
    if app.tree.get(&grabbed).is_none() {
        app.editor.grabbed = None;
        app.set_status(format!("released missing node {grabbed}"));
        return;
    }

    let mut edited = app.tree.clone();
    let result = match dir {
        Dir::Up => Ok(edited.move_node_up(&grabbed)),
        Dir::Down => Ok(edited.move_node_down(&grabbed)),
        Dir::Left => edited.move_node_left(&grabbed),
        Dir::Right => edited.move_node_right(&grabbed),
    };

    match result {
        Ok(true) => {
            app.record_undo();
            app.tree = edited;
            app.selected = Some(grabbed.clone());
            app.follow = false;
            app.editor.field = Field::Prompt;
            prune_runtime_state(app);
            app.scroll_to_selected();
            app.set_status(format!(
                "grabbed {grabbed}: moved {} · arrows move · m/Esc release",
                dir_label(dir)
            ));
        }
        Ok(false) => {
            app.set_status(format!("grabbed {grabbed}: cannot move {}", dir_label(dir)));
        }
        Err(error) => {
            app.set_status(format!(
                "grabbed {grabbed}: cannot move {}: {error}",
                dir_label(dir)
            ));
        }
    }
}

fn dir_label(dir: Dir) -> &'static str {
    match dir {
        Dir::Up => "up",
        Dir::Down => "down",
        Dir::Left => "left",
        Dir::Right => "right",
    }
}

fn run_pending_command(app: &mut App, key: KeyEvent) -> bool {
    let Some(pending) = app.editor.pending.take() else {
        return false;
    };

    match pending {
        PendingCommand::Add => run_add_chord(app, key),
        PendingCommand::Delete => run_delete_chord(app, key),
        PendingCommand::Run => run_run_chord(app, key),
        PendingCommand::Variable => run_variable_chord(app, key),
    }
    true
}

fn start_add_chord(app: &mut App) {
    app.editor.pending = Some(PendingCommand::Add);
    app.set_status(shortcuts::chord_status_message(PendingCommand::Add));
}

fn run_add_chord(app: &mut App, key: KeyEvent) {
    match key.code {
        KeyCode::Char('a') | KeyCode::Char('c') => add_child(app),
        KeyCode::Char('s') => add_sibling(app),
        KeyCode::Char('p') => add_parent(app),
        KeyCode::Char('g') => add_goto(app),
        KeyCode::Char('i') => add_if(app),
        KeyCode::Char('w') => add_switch(app),
        KeyCode::Esc => app.set_status("add canceled"),
        code => app.set_status(shortcuts::invalid_chord_message(
            PendingCommand::Add,
            &key_label(&code),
        )),
    }
}

fn start_delete_chord(app: &mut App) {
    app.editor.pending = Some(PendingCommand::Delete);
    app.set_status(shortcuts::chord_status_message(PendingCommand::Delete));
}

fn run_delete_chord(app: &mut App, key: KeyEvent) {
    match key.code {
        KeyCode::Char('d') => delete_node(app),
        KeyCode::Char('a') => delete_all(app),
        KeyCode::Char('c') => delete_children(app),
        KeyCode::Esc => app.set_status("delete canceled"),
        code => app.set_status(shortcuts::invalid_chord_message(
            PendingCommand::Delete,
            &key_label(&code),
        )),
    }
}

fn start_run_chord(app: &mut App) {
    app.editor.pending = Some(PendingCommand::Run);
    app.set_status(shortcuts::chord_status_message(PendingCommand::Run));
}

fn run_run_chord(app: &mut App, key: KeyEvent) {
    match key.code {
        KeyCode::Char('r') => app.start_run(),
        KeyCode::Char('n') => app.start_run_now(),
        KeyCode::Char('h') => app.start_run_here(),
        KeyCode::Esc => app.set_status("run canceled"),
        code => app.set_status(shortcuts::invalid_chord_message(
            PendingCommand::Run,
            &key_label(&code),
        )),
    }
}

fn start_variable_chord(app: &mut App) {
    app.editor.pending = Some(PendingCommand::Variable);
    app.set_status(shortcuts::chord_status_message(PendingCommand::Variable));
}

fn run_variable_chord(app: &mut App, key: KeyEvent) {
    match key.code {
        KeyCode::Char('a') => add_variable(app),
        KeyCode::Char('d') => delete_variable(app),
        KeyCode::Char('t') => cycle_variable_type(app),
        KeyCode::Char('n') => edit_variable_name(app),
        KeyCode::Char('p') => edit_variable_prompt(app),
        KeyCode::Char('j') | KeyCode::Down => move_variable_selection(app, 1),
        KeyCode::Char('k') | KeyCode::Up => move_variable_selection(app, -1),
        KeyCode::Esc => app.set_status("variable canceled"),
        code => app.set_status(shortcuts::invalid_chord_message(
            PendingCommand::Variable,
            &key_label(&code),
        )),
    }
}

fn key_label(code: &KeyCode) -> String {
    match code {
        KeyCode::Backspace => "Backspace".to_string(),
        KeyCode::Enter => "Enter".to_string(),
        KeyCode::Left => "Left".to_string(),
        KeyCode::Right => "Right".to_string(),
        KeyCode::Up => "Up".to_string(),
        KeyCode::Down => "Down".to_string(),
        KeyCode::Home => "Home".to_string(),
        KeyCode::End => "End".to_string(),
        KeyCode::PageUp => "PageUp".to_string(),
        KeyCode::PageDown => "PageDown".to_string(),
        KeyCode::Tab => "Tab".to_string(),
        KeyCode::BackTab => "BackTab".to_string(),
        KeyCode::Delete => "Delete".to_string(),
        KeyCode::Insert => "Insert".to_string(),
        KeyCode::F(n) => format!("F{n}"),
        KeyCode::Char(c) => c.to_string(),
        KeyCode::Null => "Null".to_string(),
        KeyCode::Esc => "Esc".to_string(),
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

fn insert_key(app: &mut App, key: KeyEvent) {
    let command = key.modifiers.contains(KeyModifiers::SUPER);
    let alt = key.modifiers.contains(KeyModifiers::ALT);
    let control = key.modifiers.contains(KeyModifiers::CONTROL);

    match key.code {
        KeyCode::Esc => commit_insert(app),
        KeyCode::Left if command => move_to_line_start(&mut app.editor),
        KeyCode::Right if command => move_to_line_end(&mut app.editor),
        KeyCode::Up if command => move_to_buffer_start(&mut app.editor),
        KeyCode::Down if command => move_to_buffer_end(&mut app.editor),
        KeyCode::Left if alt => move_word_left(&mut app.editor),
        KeyCode::Right if alt => move_word_right(&mut app.editor),
        KeyCode::Left => move_left(&mut app.editor),
        KeyCode::Right => move_right(&mut app.editor),
        KeyCode::Up => move_up(&mut app.editor),
        KeyCode::Down => move_down(&mut app.editor),
        KeyCode::Home => move_to_line_start(&mut app.editor),
        KeyCode::End => move_to_line_end(&mut app.editor),
        KeyCode::Backspace | KeyCode::Delete if command => delete_current_line(&mut app.editor),
        KeyCode::Backspace if alt => delete_word_before(&mut app.editor),
        KeyCode::Delete if alt => delete_word_after(&mut app.editor),
        KeyCode::Backspace => delete_before(&mut app.editor),
        KeyCode::Delete => delete_after(&mut app.editor),
        KeyCode::Enter => insert_char(&mut app.editor, '\n'),
        KeyCode::Tab | KeyCode::BackTab => switch_insert_field(app),
        KeyCode::Char('a') if control => move_to_line_start(&mut app.editor),
        KeyCode::Char('e') if control => move_to_line_end(&mut app.editor),
        KeyCode::Char('u') if control => delete_to_line_start(&mut app.editor),
        KeyCode::Char('k') if control => delete_to_line_end(&mut app.editor),
        KeyCode::Char('w') if control => delete_word_before(&mut app.editor),
        KeyCode::Char('d') if control => delete_after(&mut app.editor),
        KeyCode::Char('%') if !control && !command => {
            insert_char(&mut app.editor, '%');
            open_variable_picker_at_cursor(app);
        }
        KeyCode::Char(c) if !control && !command => insert_char(&mut app.editor, c),
        _ => {}
    }
}

fn picker_key(app: &mut App, key: KeyEvent) {
    let kind = app.editor.picker.as_ref().map(|picker| picker.kind);
    match key.code {
        KeyCode::Esc => app.editor.picker = None,
        KeyCode::Enter => confirm_picker(app),
        KeyCode::Backspace => match kind {
            Some(PickerKind::Variable { .. }) => variable_picker_backspace(app),
            _ => {
                if let Some(picker) = &mut app.editor.picker {
                    picker.query.pop();
                }
                refresh_matches(app);
            }
        },
        KeyCode::Up => {
            if let Some(picker) = &mut app.editor.picker {
                picker.index = picker.index.saturating_sub(1);
            }
        }
        KeyCode::Down => {
            if let Some(picker) = &mut app.editor.picker {
                if picker.index + 1 < picker.matches.len() {
                    picker.index += 1;
                }
            }
        }
        KeyCode::Char(c) => match kind {
            Some(PickerKind::Variable { .. }) if is_variable_query_char(c) => {
                variable_picker_insert(app, c);
            }
            Some(PickerKind::Variable { .. }) => {}
            _ => {
                if let Some(picker) = &mut app.editor.picker {
                    picker.query.push(c);
                }
                refresh_matches(app);
            }
        },
        _ => {}
    }
}

// --- structural ops --------------------------------------------------------

fn add_child(app: &mut App) {
    app.record_undo();
    let new_id = match app.selected.clone() {
        Some(selected) => app.tree.add_child(&selected),
        None => add_root(app),
    };
    select_and_insert(app, new_id);
}

fn add_parent(app: &mut App) {
    let Some(selected) = app.selected.clone() else {
        app.record_undo();
        let id = add_root(app);
        select_and_insert(app, id);
        return;
    };
    if app.live_editing() && app.node_started(&selected) {
        app.set_status(format!(
            "live edit: cannot insert a parent before started node {selected}"
        ));
        return;
    }
    app.record_undo();
    if let Some(new_id) = app.tree.add_parent(&selected) {
        select_and_insert(app, new_id);
    }
}

fn add_sibling(app: &mut App) {
    app.record_undo();
    let new_id = match app.selected.clone() {
        Some(selected) => app.tree.add_sibling(&selected),
        None => add_root(app),
    };
    select_and_insert(app, new_id);
}

fn add_goto(app: &mut App) {
    let Some(target) = app.selected.clone() else {
        app.set_status("select a target node before adding goto");
        return;
    };
    app.record_undo();
    let Some(new_id) = app.tree.add_goto_child(&target) else {
        app.set_status(format!("cannot add goto: node `{target}` no longer exists"));
        return;
    };
    app.selected = Some(new_id.clone());
    app.editor.field = Field::Title;
    app.editor.mode = EditMode::Normal;
    app.sync_live_run_tree();
    app.set_status(format!("added goto node {new_id} -> {target}"));
}

fn add_if(app: &mut App) {
    let Some(target) = app.selected.clone() else {
        app.set_status("select a target node before adding if");
        return;
    };
    app.record_undo();
    let Some(new_id) = app.tree.add_if_child(&target) else {
        app.set_status(format!("cannot add if: node `{target}` no longer exists"));
        return;
    };
    app.selected = Some(new_id.clone());
    app.editor.field = Field::Prompt;
    enter_insert(app);
    open_variable_picker_at_cursor(app);
    app.set_status(format!(
        "added if node {new_id}; true branch targets {target}"
    ));
}

fn add_switch(app: &mut App) {
    let Some(target) = app.selected.clone() else {
        app.set_status("select a blocker before adding switch");
        return;
    };
    app.record_undo();
    let Some(new_id) = app.tree.add_switch_child(&target) else {
        app.set_status(format!(
            "cannot add switch: node `{target}` no longer exists"
        ));
        return;
    };
    app.selected = Some(new_id.clone());
    app.editor.field = Field::Prompt;
    enter_insert(app);
    open_variable_picker_at_cursor(app);
    app.set_status(format!(
        "added switch node {new_id}; add switch_cases/default_target in TOML"
    ));
}

fn add_root(app: &mut App) -> NodeId {
    app.tree.add_root()
}

fn delete_node(app: &mut App) {
    let Some(selected) = app.selected.clone() else {
        return;
    };
    let pos = app.tree.nodes.iter().position(|n| n.id == selected);
    app.record_undo();
    app.tree.delete_nodes(&[selected.clone()]);
    app.selected = match pos {
        Some(i) => app
            .tree
            .nodes
            .get(i)
            .or_else(|| app.tree.nodes.get(i.saturating_sub(1)))
            .map(|n| n.id.clone()),
        None => app.tree.nodes.first().map(|n| n.id.clone()),
    };
    prune_runtime_state(app);
    app.set_status(format!("deleted node {selected}"));
}

fn delete_all(app: &mut App) {
    if app.tree.nodes.is_empty() {
        app.set_status("nothing to delete");
        return;
    }
    let count = app.tree.nodes.len();
    app.record_undo();
    app.tree.nodes.clear();
    app.selected = None;
    prune_runtime_state(app);
    app.set_status(format!("deleted {count} nodes"));
}

fn delete_children(app: &mut App) {
    let Some(selected) = app.selected.clone() else {
        return;
    };
    let descendants = app.tree.descendants_of(&selected);
    if descendants.is_empty() {
        app.set_status("no children to delete");
        return;
    }
    let count = descendants.len();
    app.record_undo();
    app.tree.delete_nodes(&descendants);
    prune_runtime_state(app);
    app.set_status(format!("deleted {count} children"));
}

fn cycle_engagement(app: &mut App) {
    if app.selected.is_none() {
        return;
    }
    app.record_undo();
    let Some(label) = (match selected_node_mut(app) {
        Some(node) => {
            node.engagement = node.engagement.next();
            Some(node.engagement.label())
        }
        None => None,
    }) else {
        return;
    };
    app.set_status(format!("engagement: {label}"));
}

fn cycle_agent(app: &mut App) {
    if app.selected.is_none() {
        return;
    }
    app.record_undo();
    use crate::tree::AgentKind;
    let Some(label) = (match selected_node_mut(app) {
        Some(node) => {
            // Cycle inherit -> codex -> cursor -> claude -> inherit; `next` covers
            // the agent-to-agent steps, the None edges express "inherit".
            node.agent = match node.agent {
                None => Some(AgentKind::Codex),
                Some(AgentKind::Claude) => None,
                Some(other) => Some(other.next()),
            };
            Some(
                node.agent
                    .map(|a| a.label().to_string())
                    .unwrap_or_else(|| "inherit".to_string()),
            )
        }
        None => None,
    }) else {
        return;
    };
    app.set_status(format!("agent: {label}"));
}

fn pop_blocker(app: &mut App) {
    let Some(selected) = app.selected.clone() else {
        return;
    };
    let Some(blocker) = app
        .tree
        .get(&selected)
        .and_then(|node| node.blockers.last().cloned())
    else {
        app.set_status("no blockers to remove");
        return;
    };
    app.record_undo();
    app.tree.remove_blocker(&selected, &blocker);
    app.set_status(format!("removed blocker {blocker}"));
}

// --- field editing ---------------------------------------------------------

fn enter_insert(app: &mut App) {
    if app.live_editing() {
        if app.editor.field.is_variable() {
            app.editor.field = Field::Prompt;
        }
        if !app.selected_node_live_editable() {
            app.set_status("live edit: selected node already started");
            return;
        }
    }
    if load_editor_buffer(app) {
        app.editor.mode = EditMode::Insert;
    }
}

fn load_editor_buffer(app: &mut App) -> bool {
    let field = app.editor.field;
    let value = {
        match field {
            Field::Prompt | Field::Title => {
                let Some(node) = app.selected_node() else {
                    return false;
                };
                editable_field_value(node, field)
            }
            Field::VariableName => {
                let Some(variable) = app.selected_variable() else {
                    return false;
                };
                variable.name.clone()
            }
            Field::VariablePrompt => {
                let Some(variable) = app.selected_variable() else {
                    return false;
                };
                variable.prompt.clone()
            }
        }
    };
    app.editor.buffer = value;
    app.editor.cursor = app.editor.buffer.len();
    app.editor.preferred_column = None;
    true
}

fn commit_insert(app: &mut App) {
    if save_editor_buffer(app) {
        app.editor.mode = EditMode::Normal;
        app.sync_live_run_tree();
    }
}

fn switch_insert_field(app: &mut App) {
    if !save_editor_buffer(app) {
        return;
    }
    app.editor.field = app.editor.field.toggle();
    if app.live_editing() && app.editor.field.is_variable() {
        app.editor.field = Field::Prompt;
    }
    if !load_editor_buffer(app) {
        app.editor.mode = EditMode::Normal;
    }
}

/// Persist the edit buffer back into the selected node/variable. Returns false
/// only when an invalid variable name blocks the save; an unchanged buffer or a
/// missing target is a successful no-op. Each field owns its own
/// change-check -> validate -> record-undo -> write sequence.
fn save_editor_buffer(app: &mut App) -> bool {
    let buffer = app.editor.buffer.clone();
    match app.editor.field {
        Field::Prompt => {
            if app.live_editing() && !app.selected_node_live_editable() {
                app.set_status("live edit: selected node already started");
                return false;
            }
            let Some(node) = app.selected_node() else {
                return true;
            };
            if editable_field_value(node, Field::Prompt) == buffer {
                return true;
            }
            app.record_undo();
            if let Some(node) = selected_node_mut(app) {
                set_editable_prompt_field(node, buffer);
            }
        }
        Field::Title => {
            if app.live_editing() && !app.selected_node_live_editable() {
                app.set_status("live edit: selected node already started");
                return false;
            }
            let Some(node) = app.selected_node() else {
                return true;
            };
            if node.title.as_deref() == title_value(&buffer).as_deref() {
                return true;
            }
            app.record_undo();
            if let Some(node) = selected_node_mut(app) {
                node.title = title_value(&buffer);
            }
        }
        Field::VariableName => {
            if app.live_editing() {
                app.set_status("live edit: variables cannot change while work is running");
                return false;
            }
            let Some(variable) = app.selected_variable() else {
                return true;
            };
            if variable.name == buffer.trim() {
                return true;
            }
            if !validate_variable_name_edit(app, &buffer) {
                return false;
            }
            app.record_undo();
            if let Some(variable) = app.selected_variable_mut() {
                variable.name = buffer.trim().to_string();
            }
            app.reset_variable_evaluations();
        }
        Field::VariablePrompt => {
            if app.live_editing() {
                app.set_status("live edit: variables cannot change while work is running");
                return false;
            }
            let Some(variable) = app.selected_variable() else {
                return true;
            };
            if variable.prompt == buffer {
                return true;
            }
            app.record_undo();
            if let Some(variable) = app.selected_variable_mut() {
                variable.prompt = buffer;
            }
            app.reset_variable_evaluations();
        }
    }
    true
}

fn validate_variable_name_edit(app: &mut App, buffer: &str) -> bool {
    let name = buffer.trim();
    if !is_variable_name(name) {
        app.set_status(format!(
            "invalid variable name `{name}`: use letters, numbers, and _, starting with a letter or _"
        ));
        return false;
    }
    let selected = app.selected_variable;
    let duplicate = app
        .tree
        .variables
        .iter()
        .enumerate()
        .any(|(index, variable)| Some(index) != selected && variable.name == name);
    if duplicate {
        app.set_status(format!("duplicate variable `%{name}`"));
        return false;
    }
    true
}

fn editable_field_value(node: &Node, field: Field) -> String {
    match field {
        Field::Title => node.title.clone().unwrap_or_default(),
        Field::Prompt => match node.block_type {
            BlockType::If => node.condition.clone().unwrap_or_default(),
            BlockType::Switch => node.switch_ref.clone().unwrap_or_default(),
            BlockType::Prompt | BlockType::Goto => node.prompt.clone(),
        },
        Field::VariableName | Field::VariablePrompt => String::new(),
    }
}

fn set_editable_prompt_field(node: &mut Node, buffer: String) {
    match node.block_type {
        BlockType::If => node.condition = non_empty_field(buffer),
        BlockType::Switch => node.switch_ref = non_empty_field(buffer),
        BlockType::Prompt | BlockType::Goto => node.prompt = buffer,
    }
}

fn add_variable(app: &mut App) {
    app.record_undo();
    let index = app.tree.add_variable();
    app.selected_variable = Some(index);
    app.editor.field = Field::VariableName;
    app.reset_variable_evaluations();
    enter_insert(app);
    let name = app
        .selected_variable()
        .map(|variable| variable.name.clone())
        .unwrap_or_else(|| "?".to_string());
    app.set_status(format!("added variable %{name}"));
}

fn delete_variable(app: &mut App) {
    let Some(index) = app.selected_variable else {
        app.set_status("no variable selected");
        return;
    };
    app.record_undo();
    let Some(variable) = app.tree.delete_variable(index) else {
        app.clamp_selected_variable();
        app.set_status("no variable selected");
        return;
    };
    app.clamp_selected_variable();
    app.reset_variable_evaluations();
    app.set_status(format!("deleted variable %{}", variable.name));
}

fn cycle_variable_type(app: &mut App) {
    let Some(index) = app.selected_variable else {
        app.set_status("no variable selected");
        return;
    };
    app.record_undo();
    let Some(kind) = app.tree.cycle_variable_type(index) else {
        app.clamp_selected_variable();
        app.set_status("no variable selected");
        return;
    };
    app.reset_variable_evaluations();
    let name = app
        .selected_variable()
        .map(|variable| variable.name.clone())
        .unwrap_or_else(|| "?".to_string());
    app.set_status(format!("variable %{name} type {}", kind.label()));
}

fn edit_variable_name(app: &mut App) {
    if app.selected_variable().is_none() {
        app.set_status("no variable selected");
        return;
    }
    app.editor.field = Field::VariableName;
    enter_insert(app);
}

fn edit_variable_prompt(app: &mut App) {
    if app.selected_variable().is_none() {
        app.set_status("no variable selected");
        return;
    }
    app.editor.field = Field::VariablePrompt;
    enter_insert(app);
}

fn move_variable_selection(app: &mut App, delta: isize) {
    if app.tree.variables.is_empty() {
        app.selected_variable = None;
        app.set_status("no variables defined");
        return;
    }
    let len = app.tree.variables.len() as isize;
    let current = app.selected_variable.unwrap_or(0) as isize;
    let next = (current + delta).clamp(0, len - 1) as usize;
    app.selected_variable = Some(next);
    if app.editor.field.is_variable() {
        app.editor.field = Field::VariablePrompt;
    }
    let variable = &app.tree.variables[next];
    app.set_status(format!(
        "selected variable %{} ({})",
        variable.name,
        variable.kind.label()
    ));
}

fn non_empty_field(buffer: String) -> Option<String> {
    if buffer.trim().is_empty() {
        None
    } else {
        Some(buffer)
    }
}

fn title_value(buffer: &str) -> Option<String> {
    let trimmed = buffer.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

// --- text editing -----------------------------------------------------------

fn insert_char(editor: &mut EditorState, c: char) {
    editor.cursor = clamp_boundary(&editor.buffer, editor.cursor);
    editor.buffer.insert(editor.cursor, c);
    editor.cursor += c.len_utf8();
    reset_preferred_column(editor);
}

/// Insert pasted text at the cursor. Newlines and tabs are kept verbatim.
pub fn paste(app: &mut App, text: &str) {
    let editor = &mut app.editor;
    editor.cursor = clamp_boundary(&editor.buffer, editor.cursor);
    editor.buffer.insert_str(editor.cursor, text);
    editor.cursor += text.len();
    reset_preferred_column(editor);
}

fn delete_before(editor: &mut EditorState) {
    editor.cursor = clamp_boundary(&editor.buffer, editor.cursor);
    let Some((prev, _)) = prev_char(&editor.buffer, editor.cursor) else {
        return;
    };
    editor.buffer.drain(prev..editor.cursor);
    editor.cursor = prev;
    reset_preferred_column(editor);
}

fn delete_after(editor: &mut EditorState) {
    editor.cursor = clamp_boundary(&editor.buffer, editor.cursor);
    let Some((_, ch)) = next_char(&editor.buffer, editor.cursor) else {
        return;
    };
    let end = editor.cursor + ch.len_utf8();
    editor.buffer.drain(editor.cursor..end);
    reset_preferred_column(editor);
}

fn delete_word_before(editor: &mut EditorState) {
    editor.cursor = clamp_boundary(&editor.buffer, editor.cursor);
    let start = prev_word_boundary(&editor.buffer, editor.cursor);
    editor.buffer.drain(start..editor.cursor);
    editor.cursor = start;
    reset_preferred_column(editor);
}

fn delete_word_after(editor: &mut EditorState) {
    editor.cursor = clamp_boundary(&editor.buffer, editor.cursor);
    let end = next_word_boundary(&editor.buffer, editor.cursor);
    editor.buffer.drain(editor.cursor..end);
    reset_preferred_column(editor);
}

fn delete_current_line(editor: &mut EditorState) {
    editor.cursor = clamp_boundary(&editor.buffer, editor.cursor);
    if editor.buffer.is_empty() {
        return;
    }

    let start = line_start(&editor.buffer, editor.cursor);
    let end = line_end(&editor.buffer, editor.cursor);
    let (range_start, range_end, new_cursor) = if end < editor.buffer.len() {
        (start, next_boundary(&editor.buffer, end), start)
    } else if start > 0 {
        let before_newline = start.saturating_sub(1);
        (before_newline, end, before_newline)
    } else {
        (start, end, start)
    };

    editor.buffer.drain(range_start..range_end);
    editor.cursor = new_cursor.min(editor.buffer.len());
    reset_preferred_column(editor);
}

fn delete_to_line_start(editor: &mut EditorState) {
    editor.cursor = clamp_boundary(&editor.buffer, editor.cursor);
    let start = line_start(&editor.buffer, editor.cursor);
    editor.buffer.drain(start..editor.cursor);
    editor.cursor = start;
    reset_preferred_column(editor);
}

fn delete_to_line_end(editor: &mut EditorState) {
    editor.cursor = clamp_boundary(&editor.buffer, editor.cursor);
    let end = line_end(&editor.buffer, editor.cursor);
    if editor.cursor < end {
        editor.buffer.drain(editor.cursor..end);
    } else if end < editor.buffer.len() {
        editor
            .buffer
            .drain(editor.cursor..next_boundary(&editor.buffer, editor.cursor));
    }
    reset_preferred_column(editor);
}

fn move_left(editor: &mut EditorState) {
    editor.cursor = clamp_boundary(&editor.buffer, editor.cursor);
    if let Some((prev, _)) = prev_char(&editor.buffer, editor.cursor) {
        editor.cursor = prev;
    }
    reset_preferred_column(editor);
}

fn move_right(editor: &mut EditorState) {
    editor.cursor = next_boundary(&editor.buffer, editor.cursor);
    reset_preferred_column(editor);
}

fn move_word_left(editor: &mut EditorState) {
    editor.cursor = prev_word_boundary(&editor.buffer, editor.cursor);
    reset_preferred_column(editor);
}

fn move_word_right(editor: &mut EditorState) {
    editor.cursor = next_word_boundary(&editor.buffer, editor.cursor);
    reset_preferred_column(editor);
}

fn move_up(editor: &mut EditorState) {
    let column = editor
        .preferred_column
        .unwrap_or_else(|| current_column(&editor.buffer, editor.cursor));
    editor.cursor = move_vertical(&editor.buffer, editor.cursor, column, -1);
    editor.preferred_column = Some(column);
}

fn move_down(editor: &mut EditorState) {
    let column = editor
        .preferred_column
        .unwrap_or_else(|| current_column(&editor.buffer, editor.cursor));
    editor.cursor = move_vertical(&editor.buffer, editor.cursor, column, 1);
    editor.preferred_column = Some(column);
}

fn move_to_line_start(editor: &mut EditorState) {
    editor.cursor = line_start(&editor.buffer, editor.cursor);
    reset_preferred_column(editor);
}

fn move_to_line_end(editor: &mut EditorState) {
    editor.cursor = line_end(&editor.buffer, editor.cursor);
    reset_preferred_column(editor);
}

fn move_to_buffer_start(editor: &mut EditorState) {
    editor.cursor = 0;
    reset_preferred_column(editor);
}

fn move_to_buffer_end(editor: &mut EditorState) {
    editor.cursor = editor.buffer.len();
    reset_preferred_column(editor);
}

fn reset_preferred_column(editor: &mut EditorState) {
    editor.preferred_column = None;
}

fn clamp_boundary(text: &str, mut index: usize) -> usize {
    index = index.min(text.len());
    while index > 0 && !text.is_char_boundary(index) {
        index -= 1;
    }
    index
}

fn prev_char(text: &str, index: usize) -> Option<(usize, char)> {
    let index = clamp_boundary(text, index);
    text[..index].char_indices().next_back()
}

fn next_char(text: &str, index: usize) -> Option<(usize, char)> {
    let index = clamp_boundary(text, index);
    text[index..].chars().next().map(|ch| (index, ch))
}

fn next_boundary(text: &str, index: usize) -> usize {
    let index = clamp_boundary(text, index);
    next_char(text, index)
        .map(|(_, ch)| index + ch.len_utf8())
        .unwrap_or(text.len())
}

fn line_start(text: &str, cursor: usize) -> usize {
    let cursor = clamp_boundary(text, cursor);
    text[..cursor].rfind('\n').map(|i| i + 1).unwrap_or(0)
}

fn line_end(text: &str, cursor: usize) -> usize {
    let cursor = clamp_boundary(text, cursor);
    text[cursor..]
        .find('\n')
        .map(|i| cursor + i)
        .unwrap_or(text.len())
}

fn current_column(text: &str, cursor: usize) -> usize {
    let cursor = clamp_boundary(text, cursor);
    text[line_start(text, cursor)..cursor].chars().count()
}

fn cursor_for_column(text: &str, line_start: usize, column: usize) -> usize {
    let mut cursor = line_start;
    for (current_col, (offset, ch)) in text[line_start..].char_indices().enumerate() {
        if ch == '\n' || current_col == column {
            return line_start + offset;
        }
        cursor = line_start + offset + ch.len_utf8();
    }
    cursor
}

fn move_vertical(text: &str, cursor: usize, column: usize, direction: i8) -> usize {
    let cursor = clamp_boundary(text, cursor);
    let start = line_start(text, cursor);
    if direction < 0 {
        if start == 0 {
            return cursor;
        }
        let previous_end = start - 1;
        let previous_start = line_start(text, previous_end);
        cursor_for_column(text, previous_start, column)
    } else {
        let end = line_end(text, cursor);
        if end >= text.len() {
            return cursor;
        }
        cursor_for_column(text, end + 1, column)
    }
}

fn prev_word_boundary(text: &str, cursor: usize) -> usize {
    let mut cursor = clamp_boundary(text, cursor);

    while let Some((prev, ch)) = prev_char(text, cursor) {
        if !ch.is_whitespace() {
            break;
        }
        cursor = prev;
    }

    let Some((_, ch)) = prev_char(text, cursor) else {
        return 0;
    };
    let word = is_word_char(ch);
    while let Some((prev, ch)) = prev_char(text, cursor) {
        if ch.is_whitespace() || is_word_char(ch) != word {
            break;
        }
        cursor = prev;
    }
    cursor
}

fn next_word_boundary(text: &str, cursor: usize) -> usize {
    let mut cursor = clamp_boundary(text, cursor);

    while let Some((_, ch)) = next_char(text, cursor) {
        if !ch.is_whitespace() {
            break;
        }
        cursor += ch.len_utf8();
    }

    let Some((_, ch)) = next_char(text, cursor) else {
        return text.len();
    };
    let word = is_word_char(ch);
    while let Some((_, ch)) = next_char(text, cursor) {
        if ch.is_whitespace() || is_word_char(ch) != word {
            break;
        }
        cursor += ch.len_utf8();
    }
    cursor
}

fn is_word_char(ch: char) -> bool {
    ch.is_alphanumeric() || ch == '_'
}

// --- blocker picker --------------------------------------------------------

fn open_picker(app: &mut App) {
    if app.selected.is_none() {
        return;
    }
    app.editor.picker = Some(Picker {
        kind: PickerKind::Blocker,
        query: String::new(),
        matches: Vec::new(),
        index: 0,
    });
    refresh_matches(app);
}

fn refresh_matches(app: &mut App) {
    let Some(selected) = app.selected.clone() else {
        return;
    };
    let kind = app
        .editor
        .picker
        .as_ref()
        .map(|picker| picker.kind)
        .unwrap_or(PickerKind::Blocker);
    let query = app
        .editor
        .picker
        .as_ref()
        .map(|p| p.query.to_lowercase())
        .unwrap_or_default();

    let matches: Vec<PickerItem> = match kind {
        PickerKind::Blocker => blocker_matches(app, &selected, &query),
        PickerKind::Variable { .. } => variable_matches(app, &query),
    };

    if let Some(picker) = &mut app.editor.picker {
        picker.index = picker.index.min(matches.len().saturating_sub(1));
        picker.matches = matches;
    }
}

fn confirm_picker(app: &mut App) {
    let (selected, blocker) = {
        let Some(selected) = app.selected.clone() else {
            app.editor.picker = None;
            return;
        };
        let Some(picker) = &app.editor.picker else {
            return;
        };
        let Some(item) = picker.matches.get(picker.index).cloned() else {
            app.editor.picker = None;
            return;
        };
        match item {
            PickerItem::Blocker(blocker) => (selected, blocker),
            PickerItem::Variable(name) => {
                confirm_variable_picker(app, name);
                return;
            }
        }
    };
    app.record_undo();
    match app.tree.add_blocker(&selected, blocker.clone()) {
        Ok(()) => app.set_status(format!("blocked {selected} by {blocker}")),
        Err(e) => app.set_status(e.to_string()),
    }
    app.editor.picker = None;
}

fn blocker_matches(app: &App, selected: &NodeId, query: &str) -> Vec<PickerItem> {
    let existing: Vec<Blocker> = app
        .tree
        .get(selected)
        .map(|n| n.blockers.clone())
        .unwrap_or_default();

    let mut matches: Vec<PickerItem> = Vec::new();
    if !existing.contains(&Blocker::All) && "all".contains(query) {
        matches.push(PickerItem::Blocker(Blocker::All));
    }
    matches.extend(
        app.tree
            .nodes
            .iter()
            .filter(|n| n.id != *selected && !existing.contains(&Blocker::Node(n.id.clone())))
            .filter(|n| {
                if query.is_empty() {
                    return true;
                }
                n.id.as_str().to_lowercase().contains(query)
                    || n.title
                        .as_deref()
                        .map(|t| t.to_lowercase().contains(query))
                        .unwrap_or(false)
            })
            .map(|n| PickerItem::Blocker(Blocker::Node(n.id.clone()))),
    );
    matches
}

fn variable_matches(app: &App, query: &str) -> Vec<PickerItem> {
    app.tree
        .variables
        .iter()
        .filter(|variable| {
            query.is_empty()
                || variable.name.to_lowercase().contains(query)
                || variable.kind.label().contains(query)
        })
        .map(|variable| PickerItem::Variable(variable.name.clone()))
        .collect()
}

fn open_variable_picker_at_cursor(app: &mut App) {
    if app.tree.variables.is_empty() {
        return;
    }
    let cursor = app.editor.cursor;
    let start = cursor.saturating_sub(1);
    app.editor.picker = Some(Picker {
        kind: PickerKind::Variable { start },
        query: String::new(),
        matches: Vec::new(),
        index: 0,
    });
    refresh_matches(app);
}

fn variable_picker_insert(app: &mut App, c: char) {
    let Some(PickerKind::Variable { start }) = app.editor.picker.as_ref().map(|p| p.kind) else {
        return;
    };
    if app.editor.cursor < start.saturating_add(1) {
        app.editor.picker = None;
        return;
    }
    insert_char(&mut app.editor, c);
    update_variable_query(app, start);
}

fn variable_picker_backspace(app: &mut App) {
    let Some(PickerKind::Variable { start }) = app.editor.picker.as_ref().map(|p| p.kind) else {
        return;
    };
    if app.editor.cursor <= start.saturating_add(1) {
        app.editor.picker = None;
        return;
    }
    delete_before(&mut app.editor);
    update_variable_query(app, start);
}

fn update_variable_query(app: &mut App, start: usize) {
    let cursor = app.editor.cursor.min(app.editor.buffer.len());
    let query_start = start.saturating_add(1).min(cursor);
    let query = app.editor.buffer[query_start..cursor].to_string();
    if let Some(picker) = &mut app.editor.picker {
        picker.query = query;
    }
    refresh_matches(app);
}

fn confirm_variable_picker(app: &mut App, name: String) {
    let Some(PickerKind::Variable { start }) = app.editor.picker.as_ref().map(|p| p.kind) else {
        return;
    };
    let end = app.editor.cursor.min(app.editor.buffer.len());
    if start <= end
        && app.editor.buffer.is_char_boundary(start)
        && app.editor.buffer.is_char_boundary(end)
    {
        app.editor
            .buffer
            .replace_range(start..end, &format!("%{name}"));
        app.editor.cursor = start + name.len() + 1;
        reset_preferred_column(&mut app.editor);
    }
    app.editor.picker = None;
}

fn is_variable_query_char(ch: char) -> bool {
    ch.is_ascii_alphanumeric() || ch == '_'
}

// --- helpers ---------------------------------------------------------------

fn selected_node_mut(app: &mut App) -> Option<&mut Node> {
    let id = app.selected.clone()?;
    app.tree.get_mut(&id)
}

fn select_and_insert(app: &mut App, id: NodeId) {
    app.selected = Some(id);
    app.editor.field = Field::Prompt;
    enter_insert(app);
}

fn prune_runtime_state(app: &mut App) {
    app.run_view.retain_existing(&app.tree);
}

#[cfg(test)]
mod add_chord_tests {
    use super::*;
    use crate::tree::{AgentKind, BlockType, Tree, VariableType};
    use crate::tui::app::Mode;

    fn app_with_root() -> App {
        let mut tree = Tree::default();
        tree.add_root();
        let (run_tx, _run_rx) = tokio::sync::mpsc::unbounded_channel();
        let (review_tx, _review_rx) = tokio::sync::mpsc::unbounded_channel();
        App::new(tree, None, AgentKind::Codex, run_tx, review_tx, false)
    }

    fn key(c: char) -> KeyEvent {
        KeyEvent::new(KeyCode::Char(c), KeyModifiers::NONE)
    }

    fn code_key(code: KeyCode) -> KeyEvent {
        KeyEvent::new(code, KeyModifiers::NONE)
    }

    #[test]
    fn a_starts_add_chord_without_mutating_tree() {
        let mut app = app_with_root();

        on_key(&mut app, key('a'));

        assert_eq!(app.tree.nodes.len(), 1);
        assert_eq!(app.selected, Some(NodeId::from("1")));
        assert!(matches!(app.editor.pending, Some(PendingCommand::Add)));
        assert!(matches!(app.editor.mode, EditMode::Normal));
    }

    #[tokio::test]
    async fn dot_enters_review_without_mutating_tree() {
        let mut app = app_with_root();

        on_key(&mut app, key('.'));

        assert_eq!(app.tree.nodes.len(), 1);
        assert_eq!(app.selected, Some(NodeId::from("1")));
        assert!(matches!(app.mode, Mode::Review));
        assert!(app.editor.pending.is_none());
        assert!(matches!(app.editor.mode, EditMode::Normal));
    }

    #[test]
    fn r_starts_run_chord_without_mutating_tree() {
        let mut app = app_with_root();

        on_key(&mut app, key('r'));

        assert_eq!(app.tree.nodes.len(), 1);
        assert_eq!(app.selected, Some(NodeId::from("1")));
        assert!(matches!(app.editor.pending, Some(PendingCommand::Run)));
        assert!(matches!(app.editor.mode, EditMode::Normal));
    }

    #[test]
    fn v_starts_variable_chord_without_mutating_tree() {
        let mut app = app_with_root();

        on_key(&mut app, key('v'));

        assert!(app.tree.variables.is_empty());
        assert!(matches!(app.editor.pending, Some(PendingCommand::Variable)));
        assert!(matches!(app.editor.mode, EditMode::Normal));
    }

    #[test]
    fn m_grabs_selected_node_and_arrows_move_it() {
        let mut app = app_with_root();
        app.tree.add_root();
        app.selected = Some(NodeId::from("1"));

        on_key(&mut app, key('m'));
        on_key(&mut app, code_key(KeyCode::Down));

        assert_eq!(app.editor.grabbed, Some(NodeId::from("1")));
        assert_eq!(app.selected, Some(NodeId::from("1")));
        assert_eq!(app.tree.nodes[0].id, NodeId::from("2"));
        assert_eq!(app.tree.nodes[1].id, NodeId::from("1"));

        on_key(&mut app, key('m'));

        assert_eq!(app.editor.grabbed, None);
    }

    #[test]
    fn va_adds_variable_and_edits_name() {
        let mut app = app_with_root();

        on_key(&mut app, key('v'));
        on_key(&mut app, key('a'));

        assert_eq!(app.tree.variables.len(), 1);
        assert_eq!(app.tree.variables[0].name, "var_1");
        assert_eq!(app.tree.variables[0].kind, VariableType::Text);
        assert_eq!(app.selected_variable, Some(0));
        assert!(matches!(app.editor.field, Field::VariableName));
        assert!(matches!(app.editor.mode, EditMode::Insert));
    }

    #[test]
    fn invalid_variable_name_stays_in_insert_mode() {
        let mut app = app_with_root();

        on_key(&mut app, key('v'));
        on_key(&mut app, key('a'));
        app.editor.buffer = "bad-name".to_string();
        app.editor.cursor = app.editor.buffer.len();
        on_key(&mut app, KeyEvent::new(KeyCode::Esc, KeyModifiers::NONE));

        assert_eq!(app.tree.variables[0].name, "var_1");
        assert!(matches!(app.editor.field, Field::VariableName));
        assert!(matches!(app.editor.mode, EditMode::Insert));
        assert!(app.status.contains("invalid variable name"));
    }

    #[test]
    fn duplicate_variable_name_stays_in_insert_mode() {
        let mut app = app_with_root();
        let first = app.tree.add_variable();
        let second = app.tree.add_variable();
        app.tree.variables[first].name = "shared".to_string();
        app.selected_variable = Some(second);
        app.editor.field = Field::VariableName;

        enter_insert(&mut app);
        app.editor.buffer = "shared".to_string();
        app.editor.cursor = app.editor.buffer.len();
        on_key(&mut app, KeyEvent::new(KeyCode::Esc, KeyModifiers::NONE));

        assert_eq!(app.tree.variables[second].name, "var_2");
        assert!(matches!(app.editor.field, Field::VariableName));
        assert!(matches!(app.editor.mode, EditMode::Insert));
        assert!(app.status.contains("duplicate variable"));
    }

    #[test]
    fn vt_cycles_selected_variable_type() {
        let mut app = app_with_root();
        app.tree.add_variable();
        app.selected_variable = Some(0);

        on_key(&mut app, key('v'));
        on_key(&mut app, key('t'));

        assert_eq!(app.tree.variables[0].kind, VariableType::Integer);
        assert_eq!(app.selected_variable, Some(0));
    }

    #[test]
    fn vd_deletes_selected_variable() {
        let mut app = app_with_root();
        app.tree.add_variable();
        app.selected_variable = Some(0);

        on_key(&mut app, key('v'));
        on_key(&mut app, key('d'));

        assert!(app.tree.variables.is_empty());
        assert_eq!(app.selected_variable, None);
    }

    #[test]
    fn aa_and_ac_add_children() {
        for second in ['a', 'c'] {
            let mut app = app_with_root();

            on_key(&mut app, key('a'));
            on_key(&mut app, key(second));

            assert!(app.editor.pending.is_none());
            assert_eq!(app.tree.nodes.len(), 2);
            assert_eq!(app.selected, Some(NodeId::from("2")));
            assert_eq!(
                app.tree.nodes[1].blockers,
                vec![Blocker::Node(NodeId::from("1"))]
            );
            assert!(matches!(app.editor.mode, EditMode::Insert));
        }
    }

    #[test]
    fn as_adds_sibling() {
        let mut app = app_with_root();

        on_key(&mut app, key('a'));
        on_key(&mut app, key('s'));

        assert_eq!(app.tree.nodes.len(), 2);
        assert_eq!(app.selected, Some(NodeId::from("2")));
        assert!(app.tree.nodes[1].blockers.is_empty());
        assert!(matches!(app.editor.mode, EditMode::Insert));
    }

    #[test]
    fn ap_adds_parent() {
        let mut app = app_with_root();

        on_key(&mut app, key('a'));
        on_key(&mut app, key('p'));

        assert_eq!(app.tree.nodes.len(), 2);
        assert_eq!(app.selected, Some(NodeId::from("2")));
        assert!(app.tree.nodes[1].blockers.is_empty());
        assert_eq!(
            app.tree.nodes[0].blockers,
            vec![Blocker::Node(NodeId::from("2"))]
        );
        assert!(matches!(app.editor.mode, EditMode::Insert));
    }

    #[test]
    fn ag_adds_goto_child_targeting_selected_node() {
        let mut app = app_with_root();

        on_key(&mut app, key('a'));
        on_key(&mut app, key('g'));

        let node = &app.tree.nodes[1];
        assert!(app.editor.pending.is_none());
        assert_eq!(node.block_type, BlockType::Goto);
        assert_eq!(node.blockers, vec![Blocker::Node(NodeId::from("1"))]);
        assert_eq!(node.goto_target, Some(NodeId::from("1")));
        assert_eq!(app.selected, Some(NodeId::from("2")));
        assert!(matches!(app.editor.mode, EditMode::Normal));
    }

    #[test]
    fn ai_adds_if_child_targeting_selected_node() {
        let mut app = app_with_root();

        on_key(&mut app, key('a'));
        on_key(&mut app, key('i'));

        let node = &app.tree.nodes[1];
        assert!(app.editor.pending.is_none());
        assert_eq!(node.block_type, BlockType::If);
        assert_eq!(node.blockers, vec![Blocker::Node(NodeId::from("1"))]);
        assert_eq!(node.condition.as_deref(), Some("%"));
        assert_eq!(node.then_target, Some(NodeId::from("1")));
        assert_eq!(app.selected, Some(NodeId::from("2")));
        assert!(matches!(app.editor.mode, EditMode::Insert));
    }

    #[test]
    fn aw_adds_switch_child_for_selected_node() {
        let mut app = app_with_root();

        on_key(&mut app, key('a'));
        on_key(&mut app, key('w'));

        let node = &app.tree.nodes[1];
        assert!(app.editor.pending.is_none());
        assert_eq!(node.block_type, BlockType::Switch);
        assert_eq!(node.blockers, vec![Blocker::Node(NodeId::from("1"))]);
        assert_eq!(node.switch_ref.as_deref(), Some("%"));
        assert_eq!(app.selected, Some(NodeId::from("2")));
        assert!(matches!(app.editor.mode, EditMode::Insert));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    use tokio::sync::mpsc;

    use crate::tree::{AgentKind, Node, NodeId, Tree, Variable, VariableType};

    fn app_with_node(title: Option<&str>, prompt: &str) -> App {
        let (run_tx, _run_rx) = mpsc::unbounded_channel();
        let mut tree = Tree::default();
        tree.nodes.push(Node {
            title: title.map(str::to_string),
            prompt: prompt.to_string(),
            ..Node::new(NodeId::from("1"), Vec::new())
        });
        let (review_tx, _review_rx) = mpsc::unbounded_channel();
        App::new(tree, None, AgentKind::Codex, run_tx, review_tx, false)
    }

    fn key(code: KeyCode) -> KeyEvent {
        KeyEvent::new(code, KeyModifiers::NONE)
    }

    #[test]
    fn tab_in_insert_mode_switches_between_prompt_and_title() {
        let mut app = app_with_node(Some("Initial title"), "Initial prompt");

        enter_insert(&mut app);
        app.editor.buffer = "Updated prompt".to_string();
        app.editor.cursor = app.editor.buffer.len();

        insert_key(&mut app, key(KeyCode::Tab));
        assert!(app.editor.mode == EditMode::Insert);
        assert!(app.editor.field == Field::Title);
        assert_eq!(app.editor.buffer, "Initial title");
        assert_eq!(
            app.tree.get(&NodeId::from("1")).unwrap().prompt,
            "Updated prompt"
        );

        app.editor.buffer = "  Updated title  ".to_string();
        app.editor.cursor = app.editor.buffer.len();

        insert_key(&mut app, key(KeyCode::Tab));
        let node = app.tree.get(&NodeId::from("1")).unwrap();
        assert!(app.editor.mode == EditMode::Insert);
        assert!(app.editor.field == Field::Prompt);
        assert_eq!(app.editor.buffer, "Updated prompt");
        assert_eq!(node.title.as_deref(), Some("Updated title"));
    }

    #[test]
    fn percent_opens_variable_autocomplete_and_completes_reference() {
        let mut app = app_with_node(None, "");
        app.tree.variables.push(Variable {
            name: "needs_loop".to_string(),
            kind: VariableType::Boolean,
            prompt: "Whether the loop should continue.".to_string(),
        });

        enter_insert(&mut app);
        insert_key(&mut app, key(KeyCode::Char('%')));
        on_key(&mut app, key(KeyCode::Char('n')));
        on_key(&mut app, key(KeyCode::Enter));

        assert_eq!(app.editor.buffer, "%needs_loop");
        assert!(app.editor.picker.is_none());
    }
}
