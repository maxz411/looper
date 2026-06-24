//! Shortcut help for the TUI. Key dispatch stays in `editor.rs`/`app.rs`; this
//! module only describes the active shortcut surface so rendering and diagnostics
//! do not drift apart.

use crate::tree::BlockType;

use super::app::{App, EditMode, Field, Mode, PendingCommand, PickerKind};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ShortcutHint {
    pub label: &'static str,
    pub keys: &'static str,
    pub chord: bool,
}

impl ShortcutHint {
    const fn direct(label: &'static str, keys: &'static str) -> ShortcutHint {
        ShortcutHint {
            label,
            keys,
            chord: false,
        }
    }

    const fn chord(label: &'static str, keys: &'static str) -> ShortcutHint {
        ShortcutHint {
            label,
            keys,
            chord: true,
        }
    }
}

#[derive(Clone, Copy)]
struct ChordHelp {
    name: &'static str,
    prefix: &'static str,
    hints: &'static [ShortcutHint],
}

#[derive(Debug, PartialEq, Eq)]
pub struct ShortcutFooter {
    title: Option<&'static str>,
    hints: Vec<ShortcutHint>,
}

const NORMAL_EDITOR_HINTS: &[ShortcutHint] = &[
    ShortcutHint::chord("add", "a*"),
    ShortcutHint::chord("variables", "v*"),
    ShortcutHint::chord("delete", "d*"),
    ShortcutHint::chord("run", "r*"),
    ShortcutHint::direct("review", "."),
    ShortcutHint::direct("move", "arrows/click"),
    ShortcutHint::direct("grab", "m"),
    ShortcutHint::direct("edit", "i/Enter"),
    ShortcutHint::direct("save", "s"),
    ShortcutHint::direct("undo", "u"),
    ShortcutHint::direct("field", "Tab"),
    ShortcutHint::direct("titles", "t"),
    ShortcutHint::direct("blocker", "b"),
    ShortcutHint::direct("unblock", "B"),
    ShortcutHint::direct("engage", "e"),
    ShortcutHint::direct("agent", "g"),
    ShortcutHint::direct("select", "c"),
    ShortcutHint::direct("quit", "q"),
];

const LIVE_EDITOR_HINTS: &[ShortcutHint] = &[
    ShortcutHint::chord("add", "a*"),
    ShortcutHint::direct("move", "arrows/click"),
    ShortcutHint::direct("edit pending", "i/Enter"),
    ShortcutHint::direct("field", "Tab"),
    ShortcutHint::direct("runner", "e"),
    ShortcutHint::direct("save", "s"),
    ShortcutHint::direct("titles", "t"),
    ShortcutHint::direct("select", "c"),
    ShortcutHint::direct("quit", "q"),
];

const ADD_HINTS: &[ShortcutHint] = &[
    ShortcutHint::direct("child", "aa/ac"),
    ShortcutHint::direct("sibling", "as"),
    ShortcutHint::direct("parent", "ap"),
    ShortcutHint::direct("goto", "ag"),
    ShortcutHint::direct("if", "ai"),
    ShortcutHint::direct("switch", "aw"),
    ShortcutHint::direct("cancel", "Esc"),
];

const DELETE_HINTS: &[ShortcutHint] = &[
    ShortcutHint::direct("node", "dd"),
    ShortcutHint::direct("all", "da"),
    ShortcutHint::direct("children", "dc"),
    ShortcutHint::direct("cancel", "Esc"),
];

const RUN_HINTS: &[ShortcutHint] = &[
    ShortcutHint::direct("plan+run", "rr"),
    ShortcutHint::direct("run now", "rn"),
    ShortcutHint::direct("run here", "rh"),
    ShortcutHint::direct("cancel", "Esc"),
];

const VARIABLE_HINTS: &[ShortcutHint] = &[
    ShortcutHint::direct("add", "va"),
    ShortcutHint::direct("delete", "vd"),
    ShortcutHint::direct("type", "vt"),
    ShortcutHint::direct("name", "vn"),
    ShortcutHint::direct("prompt", "vp"),
    ShortcutHint::direct("select", "vj/vk"),
    ShortcutHint::direct("cancel", "Esc"),
];

const INSERT_HINTS: &[ShortcutHint] = &[
    ShortcutHint::direct("vars", "%"),
    ShortcutHint::direct("field", "Tab"),
    ShortcutHint::direct("done", "Esc"),
    ShortcutHint::direct("move", "arrows/Home/End"),
    ShortcutHint::direct("delete line", "Cmd+Del"),
    ShortcutHint::direct("word", "Opt+Left/Right"),
    ShortcutHint::direct("cut", "Ctrl+U/K"),
];

const PICKER_BLOCKER_HINTS: &[ShortcutHint] = &[
    ShortcutHint::direct("filter", "type"),
    ShortcutHint::direct("move", "Up/Down"),
    ShortcutHint::direct("add", "Enter"),
    ShortcutHint::direct("cancel", "Esc"),
];

const PICKER_VARIABLE_HINTS: &[ShortcutHint] = &[
    ShortcutHint::direct("filter", "type"),
    ShortcutHint::direct("move", "Up/Down"),
    ShortcutHint::direct("complete", "Enter"),
    ShortcutHint::direct("cancel", "Esc"),
];

const SELECT_HINTS: &[ShortcutHint] = &[
    ShortcutHint::direct("drag to select", "mouse"),
    ShortcutHint::direct("copy", "Cmd/Ctrl+C"),
    ShortcutHint::direct("scroll", "Up/Down PgUp/PgDn"),
    ShortcutHint::direct("exit", "Esc"),
];

const GRAB_HINTS: &[ShortcutHint] = &[
    ShortcutHint::direct("move node", "arrows/hjkl"),
    ShortcutHint::direct("release", "m/Esc"),
    ShortcutHint::direct("undo", "u after release"),
];

const RESTORE_HINTS: &[ShortcutHint] = &[
    ShortcutHint::direct("restore", "r/y/Enter"),
    ShortcutHint::direct("keep current files", "n/Esc"),
];

const QUIT_CONFIRM_HINTS: &[ShortcutHint] = &[
    ShortcutHint::direct("quit", "q/y/Enter"),
    ShortcutHint::direct("cancel", "n/Esc"),
];

const STEER_HINTS: &[ShortcutHint] = &[
    ShortcutHint::direct("send", "Enter"),
    ShortcutHint::direct("cancel", "Esc"),
];

pub fn footer_text(app: &App, max_width: usize) -> String {
    format_footer(&footer_bar(app), max_width)
}

pub fn chord_status_message(pending: PendingCommand) -> String {
    let help = chord_help(pending);
    format!("{}: {}", help.name, format_hints(help.hints, " · "))
}

pub fn invalid_chord_message(pending: PendingCommand, attempted_key: &str) -> String {
    let help = chord_help(pending);
    format!(
        "invalid {} chord {}{}; use {}",
        help.name,
        help.prefix,
        attempted_key,
        format_hints(help.hints, ", ")
    )
}

fn footer_bar(app: &App) -> ShortcutFooter {
    if app.quit_confirm_modal {
        return ShortcutFooter {
            title: Some("QUIT?"),
            hints: QUIT_CONFIRM_HINTS.to_vec(),
        };
    }
    if app.restore_modal {
        return ShortcutFooter {
            title: Some("RESTORE"),
            hints: RESTORE_HINTS.to_vec(),
        };
    }
    if app.select_mode {
        return ShortcutFooter {
            title: Some("SELECT"),
            hints: SELECT_HINTS.to_vec(),
        };
    }
    if app.steer.is_some() {
        return ShortcutFooter {
            title: Some("STEER"),
            hints: STEER_HINTS.to_vec(),
        };
    }

    match app.mode {
        Mode::Editor => editor_footer(app),
        Mode::Runner => runner_footer(app),
        Mode::Review => ShortcutFooter {
            title: None,
            hints: vec![],
        },
    }
}

fn editor_footer(app: &App) -> ShortcutFooter {
    if let Some(picker) = &app.editor.picker {
        let hints = match picker.kind {
            PickerKind::Blocker => PICKER_BLOCKER_HINTS,
            PickerKind::Variable { .. } => PICKER_VARIABLE_HINTS,
        };
        return ShortcutFooter {
            title: None,
            hints: hints.to_vec(),
        };
    }
    if app.editor.grabbed.is_some() {
        return ShortcutFooter {
            title: Some("GRAB"),
            hints: GRAB_HINTS.to_vec(),
        };
    }

    match app.editor.mode {
        EditMode::Insert => ShortcutFooter {
            title: Some(insert_title(app)),
            hints: INSERT_HINTS.to_vec(),
        },
        EditMode::Normal => match app.editor.pending {
            Some(pending) => ShortcutFooter {
                title: None,
                hints: chord_help(pending).hints.to_vec(),
            },
            None if app.live_editing() => ShortcutFooter {
                title: Some("LIVE EDIT"),
                hints: LIVE_EDITOR_HINTS.to_vec(),
            },
            None => ShortcutFooter {
                title: None,
                hints: NORMAL_EDITOR_HINTS.to_vec(),
            },
        },
    }
}

fn runner_footer(app: &App) -> ShortcutFooter {
    let follow = if app.follow {
        ShortcutHint::direct("follow on", "f")
    } else {
        ShortcutHint::direct("follow off", "f")
    };
    ShortcutFooter {
        title: None,
        hints: vec![
            ShortcutHint::direct("steer", "s"),
            ShortcutHint::direct("retry", "R"),
            ShortcutHint::direct("interrupt", "x"),
            follow,
            ShortcutHint::direct("scroll graph", "wheel"),
            ShortcutHint::direct("output", "PgUp/PgDn"),
            ShortcutHint::direct("edit", "e"),
            ShortcutHint::direct("select", "c"),
            ShortcutHint::direct("quit", "q"),
        ],
    }
}

fn chord_help(pending: PendingCommand) -> ChordHelp {
    match pending {
        PendingCommand::Add => ChordHelp {
            name: "add",
            prefix: "a",
            hints: ADD_HINTS,
        },
        PendingCommand::Delete => ChordHelp {
            name: "delete",
            prefix: "d",
            hints: DELETE_HINTS,
        },
        PendingCommand::Run => ChordHelp {
            name: "run",
            prefix: "r",
            hints: RUN_HINTS,
        },
        PendingCommand::Variable => ChordHelp {
            name: "variable",
            prefix: "v",
            hints: VARIABLE_HINTS,
        },
    }
}

fn insert_title(app: &App) -> &'static str {
    match app.editor.field {
        Field::Prompt => match app
            .selected_node()
            .map(|node| prompt_field_label(node.block_type))
            .unwrap_or("prompt")
        {
            "condition" => "INSERT condition",
            "switch" => "INSERT switch",
            _ => "INSERT prompt",
        },
        Field::Title => "INSERT title",
        Field::VariableName => "INSERT variable name",
        Field::VariablePrompt => "INSERT variable prompt",
    }
}

fn prompt_field_label(block_type: BlockType) -> &'static str {
    match block_type {
        BlockType::If => "condition",
        BlockType::Switch => "switch",
        BlockType::Prompt | BlockType::Goto => "prompt",
    }
}

fn format_footer(footer: &ShortcutFooter, max_width: usize) -> String {
    let mut parts = Vec::with_capacity(footer.hints.len() + 1);
    if let Some(title) = footer.title {
        parts.push(title.to_string());
    }
    parts.extend(footer.hints.iter().map(format_hint));
    fit_parts(parts, max_width)
}

fn format_hints(hints: &[ShortcutHint], separator: &str) -> String {
    hints
        .iter()
        .map(format_hint)
        .collect::<Vec<_>>()
        .join(separator)
}

fn format_hint(hint: &ShortcutHint) -> String {
    format!("{}: {}", hint.label, hint.keys)
}

fn fit_parts(parts: Vec<String>, max_width: usize) -> String {
    if max_width == 0 {
        return String::new();
    }

    let mut out = String::new();
    let mut used = 0;
    for (index, part) in parts.iter().enumerate() {
        let separator_width = if out.is_empty() { 0 } else { 2 };
        let part_width = text_width(part);
        if used + separator_width + part_width <= max_width {
            if !out.is_empty() {
                out.push_str("  ");
            }
            out.push_str(part);
            used += separator_width + part_width;
            continue;
        }

        if out.is_empty() {
            return truncate_end(part, max_width);
        }
        if index < parts.len() && used + 4 <= max_width {
            out.push_str(" ...");
        }
        return out;
    }
    out
}

fn truncate_end(text: &str, max_width: usize) -> String {
    if text_width(text) <= max_width {
        return text.to_string();
    }
    if max_width <= 3 {
        return text.chars().take(max_width).collect();
    }

    let mut truncated = text.chars().take(max_width - 3).collect::<String>();
    truncated.push_str("...");
    truncated
}

fn text_width(text: &str) -> usize {
    text.chars().count()
}

#[cfg(test)]
mod tests {
    use tokio::sync::mpsc;

    use super::*;
    use crate::tree::{AgentKind, Tree};

    fn app_with_one_node() -> App {
        let tree = Tree::from_toml(
            r#"
            [[nodes]]
            id = "1"
            prompt = "do work"
            "#,
        )
        .unwrap();
        let (run_tx, _run_rx) = mpsc::unbounded_channel();
        let (review_tx, _review_rx) = mpsc::unbounded_channel();
        App::new(tree, None, AgentKind::Codex, run_tx, review_tx, false)
    }

    #[test]
    fn normal_editor_mode_lists_top_level_chords_first() {
        let app = app_with_one_node();
        let footer = footer_bar(&app);

        assert_eq!(
            &footer.hints[..5],
            [
                ShortcutHint::chord("add", "a*"),
                ShortcutHint::chord("variables", "v*"),
                ShortcutHint::chord("delete", "d*"),
                ShortcutHint::chord("run", "r*"),
                ShortcutHint::direct("review", "."),
            ]
        );
        assert!(
            footer_text(&app, usize::MAX)
                .starts_with("add: a*  variables: v*  delete: d*  run: r*  review: .")
        );
    }

    #[test]
    fn pending_add_shows_add_children_not_top_level_add() {
        let mut app = app_with_one_node();
        app.editor.pending = Some(PendingCommand::Add);

        let text = footer_text(&app, usize::MAX);

        assert!(text.contains("child: aa/ac"));
        assert!(text.contains("parent: ap"));
        assert!(!text.contains("add: a*"));
    }

    #[test]
    fn pending_chords_show_their_children() {
        let mut app = app_with_one_node();

        app.editor.pending = Some(PendingCommand::Delete);
        assert!(footer_text(&app, usize::MAX).contains("children: dc"));

        app.editor.pending = Some(PendingCommand::Run);
        assert!(footer_text(&app, usize::MAX).contains("run here: rh"));

        app.editor.pending = Some(PendingCommand::Variable);
        assert!(footer_text(&app, usize::MAX).contains("select: vj/vk"));
    }

    #[test]
    fn grabbed_node_shows_grab_footer() {
        let mut app = app_with_one_node();
        app.editor.grabbed = Some(crate::tree::NodeId::from("1"));

        let text = footer_text(&app, usize::MAX);

        assert!(text.starts_with("GRAB"));
        assert!(text.contains("move node: arrows/hjkl"));
        assert!(text.contains("release: m/Esc"));
    }

    #[test]
    fn quit_confirmation_shows_quit_footer() {
        let mut app = app_with_one_node();
        app.quit_confirm_modal = true;

        let text = footer_text(&app, usize::MAX);

        assert!(text.starts_with("QUIT?"));
        assert!(text.contains("quit: q/y/Enter"));
        assert!(text.contains("cancel: n/Esc"));
    }

    #[test]
    fn insert_mode_keeps_editing_shortcuts() {
        let mut app = app_with_one_node();
        app.editor.mode = EditMode::Insert;

        let text = footer_text(&app, usize::MAX);

        assert!(text.starts_with("INSERT prompt"));
        assert!(text.contains("field: Tab"));
        assert!(text.contains("done: Esc"));
    }

    #[test]
    fn picker_footer_matches_picker_action() {
        let mut app = app_with_one_node();
        app.editor.picker = Some(super::super::app::Picker {
            kind: PickerKind::Blocker,
            query: String::new(),
            matches: Vec::new(),
            index: 0,
        });
        assert!(footer_text(&app, usize::MAX).contains("add: Enter"));

        app.editor.picker = Some(super::super::app::Picker {
            kind: PickerKind::Variable { start: 0 },
            query: String::new(),
            matches: Vec::new(),
            index: 0,
        });
        assert!(footer_text(&app, usize::MAX).contains("complete: Enter"));
    }

    #[test]
    fn chord_diagnostics_share_footer_labels() {
        assert_eq!(
            chord_status_message(PendingCommand::Add),
            "add: child: aa/ac · sibling: as · parent: ap · goto: ag · if: ai · switch: aw · cancel: Esc"
        );
        assert!(invalid_chord_message(PendingCommand::Run, "x").contains("run here: rh"));
    }
}
