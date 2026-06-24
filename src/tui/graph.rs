//! Shared geometry and text measurement for the graph pane. Rendering, height
//! calculation, and mouse hit-testing all go through here so the visible cards
//! and click targets stay aligned.

use std::collections::HashMap;

use ratatui::layout::{Constraint, Layout, Rect};
use ratatui::widgets::{Block, Borders};

use crate::tree::{GraphLayout, Node, NodeId};

const MAX_NODE_WIDTH: u16 = 26;
const MIN_NODE_WIDTH: u16 = 12;
const COLUMN_GAP: u16 = 4;
const ROW_GAP: u16 = 1;

/// How many prompt lines a card shows before the last one is middle-truncated.
pub(super) const MAX_PROMPT_LINES: usize = 4;
/// Left indent of the prompt body beneath a title.
pub(super) const PROMPT_INDENT: u16 = 2;

/// The screen split shared by rendering and mouse hit-testing. Computing it once
/// keeps the drawn regions and the click/scroll targets from drifting apart.
pub(super) struct ScreenAreas {
    /// Outer area of the bordered graph block.
    pub graph: Rect,
    /// Inside the graph border — where cards are drawn and hit-tested.
    pub graph_inner: Rect,
    /// Right-panel top section, used whole for the detail pane in the editor.
    pub side: Rect,
    /// Detail header above the transcript in the runner.
    pub runner_detail: Rect,
    /// Transcript pane in the runner.
    pub transcript: Rect,
    /// Bottom variable panel.
    pub variables: Rect,
    pub footer: Rect,
    pub status: Rect,
}

/// Split `area` into the screen's regions. `variable_count` sizes the variable
/// panel exactly as the renderer needs it.
pub(super) fn screen_layout(area: Rect, variable_count: usize) -> ScreenAreas {
    let chunks = Layout::vertical([
        Constraint::Min(3),
        Constraint::Length(1),
        Constraint::Length(1),
    ])
    .split(area);
    let main = Layout::horizontal([Constraint::Percentage(58), Constraint::Percentage(42)])
        .split(chunks[0]);

    let graph = main[0];
    let graph_inner = Block::default().borders(Borders::ALL).inner(graph);

    let bottom = variable_panel_height(variable_count, main[1]);
    let sections =
        Layout::vertical([Constraint::Min(8), Constraint::Length(bottom)]).split(main[1]);

    // The runner splits the side panel into a fixed detail header and a transcript;
    // the editor uses the whole `side` for the detail.
    let runner = Layout::vertical([Constraint::Length(15), Constraint::Min(3)]).split(sections[0]);

    ScreenAreas {
        graph,
        graph_inner,
        side: sections[0],
        runner_detail: runner[0],
        transcript: runner[1],
        variables: sections[1],
        footer: chunks[1],
        status: chunks[2],
    }
}

/// Height of the variable panel: enough rows for the variables (clamped) but
/// never so many that the pane above it loses its minimum.
pub(super) fn variable_panel_height(variable_count: usize, area: Rect) -> u16 {
    let desired = if variable_count == 0 {
        5
    } else {
        (variable_count as u16 + 2).clamp(5, 10)
    };
    desired.min(area.height.saturating_sub(8).max(3))
}

/// Card width chosen so `count` columns fit a viewport when they can, falling
/// back to the fixed bounds (the surplus scrolls) when they cannot.
pub(super) fn card_width(viewport_width: u16, count: usize) -> u16 {
    if count == 0 {
        return MIN_NODE_WIDTH;
    }
    let gaps = COLUMN_GAP.saturating_mul(count.saturating_sub(1) as u16);
    let available = viewport_width.saturating_sub(gaps);
    (available / count as u16).clamp(MIN_NODE_WIDTH, MAX_NODE_WIDTH)
}

/// Lay the cards out on a virtual canvas anchored at `(0, 0)`. The renderer and
/// hit-tester translate these by the scroll offset; nothing is clipped here, so a
/// graph larger than its pane simply produces a larger canvas to scroll across.
pub(super) fn node_areas(
    viewport: Rect,
    layout: &GraphLayout,
    nodes: &[Node],
    show_titles: bool,
) -> HashMap<NodeId, Rect> {
    let width = card_width(viewport.width, layout.cols);
    let step = width.saturating_add(COLUMN_GAP);
    let mut areas = HashMap::new();

    for col in 0..layout.cols {
        let x = step.saturating_mul(col as u16);
        let mut y = 0u16;
        let mut column_nodes: Vec<(usize, &Node)> = nodes
            .iter()
            .filter_map(|node| {
                layout
                    .positions
                    .get(&node.id)
                    .filter(|(c, _)| *c == col)
                    .map(|(_, row)| (*row, node))
            })
            .collect();
        column_nodes.sort_by_key(|(row, _)| *row);

        for (_, node) in column_nodes {
            let height = node_height(node, width, show_titles);
            areas.insert(
                node.id.clone(),
                Rect {
                    x,
                    y,
                    width,
                    height,
                },
            );
            y = y.saturating_add(height).saturating_add(ROW_GAP);
        }
    }

    areas
}

/// The virtual canvas size (width, height) spanned by `areas`.
pub(super) fn content_size(areas: &HashMap<NodeId, Rect>) -> (u16, u16) {
    let width = areas.values().map(|r| r.right()).max().unwrap_or(0);
    let height = areas.values().map(|r| r.bottom()).max().unwrap_or(0);
    (width, height)
}

/// Clamp a desired scroll offset so the viewport stays within the content.
pub(super) fn clamp_scroll(scroll: (u16, u16), content: (u16, u16), viewport: Rect) -> (u16, u16) {
    (
        scroll.0.min(content.0.saturating_sub(viewport.width)),
        scroll.1.min(content.1.saturating_sub(viewport.height)),
    )
}

/// Shift `scroll` the minimum amount so `target` is fully visible in `viewport`.
pub(super) fn scroll_into_view(mut scroll: (u16, u16), target: Rect, viewport: Rect) -> (u16, u16) {
    if target.x < scroll.0 {
        scroll.0 = target.x;
    } else if target.right() > scroll.0.saturating_add(viewport.width) {
        scroll.0 = target.right().saturating_sub(viewport.width);
    }
    if target.y < scroll.1 {
        scroll.1 = target.y;
    } else if target.bottom() > scroll.1.saturating_add(viewport.height) {
        scroll.1 = target.bottom().saturating_sub(viewport.height);
    }
    scroll
}

/// Header + meta are always one line each; the outer box adds top/bottom rows.
/// A titled card also shows its wrapped prompt inside the box.
fn node_height(node: &Node, width: u16, show_titles: bool) -> u16 {
    let inner_width = width.saturating_sub(2);
    let body = if has_title(node, show_titles) {
        wrap_prompt(&node.prompt, inner_width, MAX_PROMPT_LINES).len() as u16
    } else {
        0
    };
    4 + body
}

pub(super) fn has_title(node: &Node, show_titles: bool) -> bool {
    show_titles && node.title.as_deref().is_some_and(|t| !t.trim().is_empty())
}

// --- text measurement ------------------------------------------------------

/// Wrap a prompt to the card width, capping at `max_lines`; the final line is
/// middle-truncated when content overflows so a little tail context survives.
pub(super) fn wrap_prompt(text: &str, card_width: u16, max_lines: usize) -> Vec<String> {
    let width = card_width.saturating_sub(PROMPT_INDENT) as usize;
    if width == 0 || max_lines == 0 {
        return Vec::new();
    }

    let mut lines = Vec::new();
    for paragraph in text.lines().map(str::trim).filter(|p| !p.is_empty()) {
        wrap_line(paragraph, width, &mut lines);
    }

    if lines.len() <= max_lines {
        return lines;
    }
    let mut kept = lines[..max_lines - 1].to_vec();
    kept.push(truncate_middle(&lines[max_lines - 1..].join(" "), width));
    kept
}

/// Greedy word wrap, hard-splitting any word longer than the width.
fn wrap_line(text: &str, width: usize, out: &mut Vec<String>) {
    let mut line = String::new();
    for word in text.split_whitespace() {
        if word.chars().count() > width {
            if !line.is_empty() {
                out.push(std::mem::take(&mut line));
            }
            let chars: Vec<char> = word.chars().collect();
            out.extend(chars.chunks(width).map(|chunk| chunk.iter().collect()));
            continue;
        }
        let fits = if line.is_empty() {
            true
        } else {
            line.chars().count() + 1 + word.chars().count() <= width
        };
        if fits {
            if !line.is_empty() {
                line.push(' ');
            }
            line.push_str(word);
        } else {
            out.push(std::mem::replace(&mut line, word.to_string()));
        }
    }
    if !line.is_empty() {
        out.push(line);
    }
}

/// Truncate to `max` columns as `head...tail`, keeping a couple of tail chars.
pub(super) fn truncate_middle(text: &str, max: usize) -> String {
    let chars: Vec<char> = text.chars().collect();
    if chars.len() <= max {
        return text.to_string();
    }
    match max {
        0 => String::new(),
        1..=3 => ".".repeat(max),
        4 | 5 => format!(
            "...{}",
            chars[chars.len() - (max - 3)..].iter().collect::<String>()
        ),
        _ => format!(
            "{}...{}",
            chars[..max - 5].iter().collect::<String>(),
            chars[chars.len() - 2..].iter().collect::<String>()
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::{truncate_middle, wrap_prompt};

    #[test]
    fn short_prompt_stays_on_one_line() {
        assert_eq!(wrap_prompt("hello world", 20, 4), vec!["hello world"]);
    }

    #[test]
    fn long_prompt_caps_lines_and_truncates_the_last() {
        let text = "alpha beta gamma delta epsilon zeta eta theta iota";
        let lines = wrap_prompt(text, 12, 2);
        assert_eq!(lines.len(), 2);
        assert!(lines.last().unwrap().contains("..."));
    }

    #[test]
    fn truncation_keeps_tail_context() {
        assert_eq!(truncate_middle("abcdefghijkl", 8), "abc...kl");
        assert_eq!(truncate_middle("abcdefghijkl", 5), "...kl");
    }
}
