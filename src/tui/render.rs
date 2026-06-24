//! Rendering only: turn `App` state into widgets. No business logic here.

use std::{cmp::Ordering, mem};

use ratatui::Frame;
use ratatui::buffer::Buffer;
use ratatui::layout::{Constraint, Layout, Rect};
use ratatui::style::{Color, Modifier, Style};
use ratatui::text::{Line, Span, Text};
use ratatui::widgets::{Block, Borders, Clear, List, ListItem, Paragraph, Widget, Wrap};

use crate::run::{NodePhase, NodeStatus, VariableEvaluation, VariableStatus};
use crate::tree::{BlockType, Blocker, Node, Variable};

use super::app::{App, EditMode, Field, LineKind, Mode, PendingCommand, PickerItem, PickerKind};
use super::{graph, review};

pub fn draw(frame: &mut Frame, app: &App) {
    if app.mode == Mode::Review {
        review::draw(frame, app, frame.area());
        return;
    }
    if app.select_mode {
        draw_select(frame, app);
        return;
    }

    let areas = graph::screen_layout(frame.area(), app.tree.variables.len());

    draw_graph(frame, app, areas.graph);
    match app.mode {
        Mode::Editor => draw_detail(frame, app, areas.side),
        Mode::Runner => {
            draw_detail(frame, app, areas.runner_detail);
            draw_transcript(frame, app, areas.transcript);
        }
        Mode::Review => unreachable!("review mode is rendered by review::draw"),
    }
    draw_variables(frame, app, areas.variables);
    match &app.steer {
        Some(buffer) => draw_steer_input(frame, areas.footer, buffer),
        None => draw_footer(frame, app, areas.footer),
    }
    draw_status(frame, app, areas.status);

    if app.editor.picker.is_some() {
        draw_picker(frame, app);
    }
    if app.restore_modal {
        draw_restore_modal(frame, app);
    }
}

/// The single-line steering input shown over the footer while capturing a message.
fn draw_steer_input(frame: &mut Frame, area: Rect, buffer: &str) {
    let line = Line::from(vec![
        Span::styled(
            " steer ▶ ",
            Style::default()
                .fg(Color::Black)
                .bg(Color::Cyan)
                .add_modifier(Modifier::BOLD),
        ),
        Span::raw(format!(" {buffer}")),
        Span::styled("▌", Style::default().fg(Color::Cyan)),
    ]);
    frame.render_widget(
        Paragraph::new(line).style(Style::default().bg(Color::Indexed(236))),
        area,
    );
}

// --- select (copy) view ----------------------------------------------------

/// A borderless, full-width plain-text view of the focused node. The mouse is
/// released to the terminal in this mode, so a native drag selects exactly this
/// text — no borders, no neighbouring column — and the terminal copies it.
fn draw_select(frame: &mut Frame, app: &App) {
    let chunks = Layout::vertical([Constraint::Min(1), Constraint::Length(1)]).split(frame.area());

    let body = Paragraph::new(app.select_text())
        .wrap(Wrap { trim: false })
        .scroll((app.select_scroll, 0));
    frame.render_widget(body, chunks[0]);

    let hint = Paragraph::new(
        "SELECT  ·  drag to select, ⌘/Ctrl+C to copy  ·  ↑/↓ PgUp/PgDn scroll  ·  Esc exit",
    )
    .style(Style::default().bg(Color::Indexed(236)).fg(Color::White));
    frame.render_widget(hint, chunks[1]);
}

// --- graph pane ------------------------------------------------------------

fn draw_graph(frame: &mut Frame, app: &App, area: Rect) {
    let block = Block::default()
        .borders(Borders::ALL)
        .title(graph_title(app));
    let inner = block.inner(area);
    frame.render_widget(block, area);

    let layout = app.tree.layout();
    if layout.cols == 0 {
        let hint = Paragraph::new("empty graph\n\npress `aa` to add a node")
            .style(Style::default().fg(Color::DarkGray));
        frame.render_widget(hint, inner);
        return;
    }
    if inner.width == 0 || inner.height == 0 {
        return;
    }

    // Cards are laid out on a virtual canvas (anchored at 0,0); we render the whole
    // graph into an off-screen buffer, then blit the scrolled window into the pane.
    // This clips partial cards on every edge for free.
    let areas = graph::node_areas(inner, &layout, &app.tree.nodes, app.show_titles);
    let content = graph::content_size(&areas);
    let scroll = graph::clamp_scroll(app.graph_scroll, content, inner);

    let canvas_area = Rect::new(
        0,
        0,
        content.0.max(inner.width),
        content.1.max(inner.height),
    );
    let mut canvas = Buffer::empty(canvas_area);
    let area_of = |id| areas.get(id).copied();

    // Edges first, so the node cards paint over their endpoints.
    for node in &app.tree.nodes {
        let Some(to) = area_of(&node.id) else {
            continue;
        };
        for blocker in node.blockers.iter().filter_map(|b| b.node()) {
            if let Some(from) = area_of(blocker) {
                draw_edge(&mut canvas, from, to);
            }
        }
    }
    for node in &app.tree.nodes {
        if let Some(area) = area_of(&node.id) {
            draw_node(&mut canvas, app, node, area);
        }
    }

    // Blit the visible window.
    let buffer = frame.buffer_mut();
    for vy in 0..inner.height {
        for vx in 0..inner.width {
            let (cx, cy) = (scroll.0 + vx, scroll.1 + vy);
            if cx < canvas_area.width && cy < canvas_area.height {
                buffer[(inner.x + vx, inner.y + vy)] = canvas[(cx, cy)].clone();
            }
        }
    }

    draw_scroll_hints(buffer, inner, scroll, content);
}

/// Faint arrows in the pane corners showing which directions hold more graph.
fn draw_scroll_hints(buffer: &mut Buffer, inner: Rect, scroll: (u16, u16), content: (u16, u16)) {
    let dim = Style::default().fg(Color::DarkGray);
    let mut mark = |x: u16, y: u16, glyph: &str| {
        if x < inner.right() && y < inner.bottom() {
            buffer[(x, y)].set_symbol(glyph).set_style(dim);
        }
    };
    if scroll.1 > 0 {
        mark(inner.right().saturating_sub(1), inner.y, "↑");
    }
    if scroll.1 + inner.height < content.1 {
        mark(
            inner.right().saturating_sub(1),
            inner.bottom().saturating_sub(1),
            "↓",
        );
    }
    if scroll.0 > 0 {
        mark(inner.x, inner.bottom().saturating_sub(1), "←");
    }
    if scroll.0 + inner.width < content.0 {
        mark(
            inner.right().saturating_sub(1),
            inner.bottom().saturating_sub(1),
            "→",
        );
    }
}

/// Graph pane title, noting the node count and that the pane scrolls.
fn graph_title(app: &App) -> String {
    let count = app.tree.nodes.len();
    if app
        .tree
        .title
        .as_deref()
        .map(str::trim)
        .unwrap_or("")
        .is_empty()
    {
        format!(" graph · {count} nodes ")
    } else {
        format!(
            " {} · {count} nodes ",
            app.tree.title.as_deref().unwrap().trim()
        )
    }
}

fn draw_node(buffer: &mut Buffer, app: &App, node: &Node, area: Rect) {
    if area.width == 0 || area.y >= buffer.area.bottom() {
        return;
    }
    let selected = app.selected.as_ref() == Some(&node.id);
    let (status, color) = status_glyph(app.status_of(&node.id), app.frame);

    let mut header = Style::default().fg(color);
    if selected {
        header = header.add_modifier(Modifier::REVERSED | Modifier::BOLD);
    }

    Clear.render(area, buffer);
    let border_style = if selected {
        Style::default().fg(color).add_modifier(Modifier::BOLD)
    } else {
        Style::default().fg(Color::DarkGray)
    };
    let block = Block::default()
        .borders(Borders::ALL)
        .border_style(border_style);
    let inner = block.inner(area);
    block.render(area, buffer);
    if inner.width == 0 || inner.y >= buffer.area.bottom() {
        return;
    }

    let marker = if selected { "▌" } else { " " };
    let active_phase = app
        .run_view
        .phases
        .get(&node.id)
        .copied()
        .filter(|p| *p != NodePhase::Running);
    let badge_width = active_phase
        .map(|p| phase_badge(p).0.chars().count() + 1)
        .unwrap_or(0);

    // The title (when shown) headlines the card; otherwise the prompt preview does.
    let title = visible_title(app, node);
    let label = node_label(app, node, title);
    let prefix = format!("{marker}{status} [{}] ", node.id);
    let label_width = (inner.width as usize)
        .saturating_sub(prefix.chars().count())
        .saturating_sub(badge_width);
    let label_style = if title.is_some() {
        header.add_modifier(Modifier::BOLD)
    } else {
        header
    };

    let mut header_spans = vec![
        Span::styled(prefix, header),
        Span::styled(graph::truncate_middle(&label, label_width), label_style),
    ];
    if let Some(phase) = active_phase {
        let (text, style) = phase_badge(phase);
        header_spans.push(Span::raw(" "));
        header_spans.push(Span::styled(text, style));
    }
    buffer.set_line(inner.x, inner.y, &Line::from(header_spans), inner.width);

    let mut y = inner.y.saturating_add(1);
    // With a title up top, the prompt flows beneath it across multiple lines.
    if title.is_some() {
        let indent = " ".repeat(graph::PROMPT_INDENT as usize);
        for line in graph::wrap_prompt(&node.prompt, inner.width, graph::MAX_PROMPT_LINES) {
            if y >= buffer.area.bottom() {
                break;
            }
            let body = Line::from(Span::styled(
                format!("{indent}{line}"),
                Style::default().fg(Color::DarkGray),
            ));
            buffer.set_line(inner.x, y, &body, inner.width);
            y = y.saturating_add(1);
        }
    }

    let mut meta = Vec::new();
    if app.status_of(&node.id) == NodeStatus::Running {
        if let Some(elapsed) = app.node_elapsed(&node.id) {
            meta.push(fmt_elapsed(elapsed));
        }
    }
    if app.run_view.branches.contains_key(&node.id) {
        meta.push("⎇".to_string());
    }
    if node.block_type != BlockType::Prompt {
        meta.push(node.control_label());
    } else {
        meta.push(node.engagement.label());
        if let Some(agent) = node.agent {
            meta.push(agent.label().to_string());
        }
    }
    let meta_line = Line::from(Span::styled(
        graph::truncate_middle(&format!("  {}", meta.join("  ")), inner.width as usize),
        Style::default().fg(Color::DarkGray),
    ));
    if y < buffer.area.bottom() {
        buffer.set_line(inner.x, y, &meta_line, inner.width);
    }
}

fn visible_title<'a>(app: &App, node: &'a Node) -> Option<&'a str> {
    app.show_titles
        .then_some(node.title.as_deref()?.trim())
        .filter(|title| !title.is_empty())
}

fn node_label(app: &App, node: &Node, title: Option<&str>) -> String {
    if app.show_titles {
        title.unwrap_or_default().to_string()
    } else {
        prompt_preview(node)
    }
}

fn prompt_preview(node: &Node) -> String {
    if node.block_type != BlockType::Prompt {
        return node.control_label();
    }
    node.prompt
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or_default()
        .to_string()
}

// --- connectors ------------------------------------------------------------
//
// An edge is an orthogonal route from one node to the next, bending vertically
// at the midpoint between them. Every cell records the directions in which its
// line continues; the glyph is chosen from that set. Because cells accumulate
// directions, overlapping edges turn corners into tees and crosses for free.

const LEFT: u8 = 1;
const RIGHT: u8 = 2;
const UP: u8 = 4;
const DOWN: u8 = 8;

/// Connect the right edge of `from` to the left edge of `to`.
fn draw_edge(buffer: &mut Buffer, from: Rect, to: Rect) {
    let (x0, x1) = (from.x + from.width, to.x.saturating_sub(1));
    let (y0, y1) = (edge_row(from), edge_row(to));
    if x0 >= x1 {
        return;
    }
    let mid = x0 + (x1 - x0) / 2;

    let route = walk(&[(x0, y0), (mid, y0), (mid, y1), (x1, y1)]);
    for (i, &cell) in route.iter().enumerate() {
        // The neighbours just past each end are the node edges, so the first and
        // last cells gain a stub pointing back into their node.
        let prev = if i == 0 {
            (x0.saturating_sub(1), y0)
        } else {
            route[i - 1]
        };
        let next = route.get(i + 1).copied().unwrap_or((x1 + 1, y1));
        stamp(buffer, cell, toward(cell, prev) | toward(cell, next));
    }
}

fn edge_row(area: Rect) -> u16 {
    area.y.saturating_add(area.height.saturating_sub(1) / 2)
}

/// The ordered cells along an axis-aligned polyline, without repeating bends.
fn walk(points: &[(u16, u16)]) -> Vec<(u16, u16)> {
    let mut cells = vec![points[0]];
    for &target in &points[1..] {
        let mut cur = *cells.last().unwrap();
        while cur != target {
            cur = step(cur, target);
            cells.push(cur);
        }
    }
    cells
}

/// One cell toward `target` along the shared row or column.
fn step((x, y): (u16, u16), (tx, ty): (u16, u16)) -> (u16, u16) {
    match (x.cmp(&tx), y.cmp(&ty)) {
        (Ordering::Less, _) => (x + 1, y),
        (Ordering::Greater, _) => (x - 1, y),
        (_, Ordering::Less) => (x, y + 1),
        (_, Ordering::Greater) => (x, y - 1),
        _ => (x, y),
    }
}

/// The direction bit from `cell` toward an adjacent `neighbour`.
fn toward((x, y): (u16, u16), (nx, ny): (u16, u16)) -> u8 {
    match (nx.cmp(&x), ny.cmp(&y)) {
        (Ordering::Less, _) => LEFT,
        (Ordering::Greater, _) => RIGHT,
        (_, Ordering::Less) => UP,
        (_, Ordering::Greater) => DOWN,
        _ => 0,
    }
}

/// Merge new directions into a cell, upgrading its glyph to include them.
fn stamp(buffer: &mut Buffer, (x, y): (u16, u16), dir: u8) {
    if x >= buffer.area.right() || y >= buffer.area.bottom() {
        return;
    }
    let directions = edge_bits(buffer[(x, y)].symbol()) | dir;
    buffer[(x, y)]
        .set_symbol(glyph(directions))
        .set_style(Style::default().fg(Color::DarkGray));
}

/// The one box-drawing table: each glyph paired with the directions it connects.
/// `edge_bits` and `glyph` are the two directions of a lookup over it.
const GLYPHS: [(&str, u8); 11] = [
    ("─", LEFT | RIGHT),
    ("│", UP | DOWN),
    ("┌", RIGHT | DOWN),
    ("┐", LEFT | DOWN),
    ("└", UP | RIGHT),
    ("┘", LEFT | UP),
    ("┬", LEFT | RIGHT | DOWN),
    ("┴", LEFT | RIGHT | UP),
    ("├", UP | DOWN | RIGHT),
    ("┤", UP | DOWN | LEFT),
    ("┼", LEFT | RIGHT | UP | DOWN),
];

fn edge_bits(symbol: &str) -> u8 {
    GLYPHS
        .iter()
        .find(|(glyph, _)| *glyph == symbol)
        .map_or(0, |(_, bits)| *bits)
}

fn glyph(directions: u8) -> &'static str {
    GLYPHS
        .iter()
        .find(|(_, bits)| *bits == directions)
        .map_or(" ", |(glyph, _)| *glyph)
}

#[cfg(test)]
mod render_tests {
    use super::{edge_bits, glyph};

    fn merged(a: &str, b: &str) -> &'static str {
        glyph(edge_bits(a) | edge_bits(b))
    }

    #[test]
    fn shared_top_branch_is_t_junction_not_cross() {
        assert_eq!(merged("─", "┐"), "┬");
    }

    #[test]
    fn shared_bottom_branch_is_t_junction_not_cross() {
        assert_eq!(merged("─", "└"), "┴");
    }

    #[test]
    fn crossing_lines_form_a_cross() {
        assert_eq!(merged("─", "│"), "┼");
    }
}

fn phase_badge(phase: NodePhase) -> (String, Style) {
    let color = match phase {
        NodePhase::Planning => Color::Cyan,
        NodePhase::Planned => Color::Cyan,
        NodePhase::PlanFailed => Color::Red,
        NodePhase::Preparing => Color::DarkGray,
        NodePhase::Merging => Color::Magenta,
        NodePhase::Running => Color::Yellow,
        NodePhase::Committing => Color::Blue,
    };
    (
        phase.label().to_string(),
        Style::default().fg(color).add_modifier(Modifier::BOLD),
    )
}

/// Braille spinner frames cycled while a node is running.
const SPINNER: [&str; 10] = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

fn status_glyph(status: NodeStatus, frame: u64) -> (&'static str, Color) {
    match status {
        NodeStatus::Pending => ("○", Color::DarkGray),
        NodeStatus::Running => (SPINNER[frame as usize % SPINNER.len()], Color::Yellow),
        NodeStatus::Completed => ("●", Color::Green),
        NodeStatus::Failed => ("✖", Color::Red),
    }
}

/// A compact human duration for the live timers: `9s`, `1m05s`, `1h02m`.
fn fmt_elapsed(elapsed: std::time::Duration) -> String {
    let secs = elapsed.as_secs();
    if secs < 60 {
        format!("{secs}s")
    } else if secs < 3600 {
        format!("{}m{:02}s", secs / 60, secs % 60)
    } else {
        format!("{}h{:02}m", secs / 3600, (secs % 3600) / 60)
    }
}

// --- detail / editor pane --------------------------------------------------

fn draw_detail(frame: &mut Frame, app: &App, area: Rect) {
    let block = Block::default().borders(Borders::ALL);
    let inner = block.inner(area);
    frame.render_widget(block, area);

    if app.editor.field.is_variable() {
        draw_variable_detail(frame, app, inner);
        return;
    }

    let Some(node) = app.selected_node() else {
        let hint = Paragraph::new("no node selected").style(Style::default().fg(Color::DarkGray));
        frame.render_widget(hint, inner);
        return;
    };

    let editing = app.editor.mode == EditMode::Insert;
    let agent = node
        .agent
        .map(|a| a.label().to_string())
        .unwrap_or_else(|| format!("inherit ({})", app.effective_agent(node).label()));
    let blockers = if node.blockers.is_empty() {
        "none".to_string()
    } else {
        node.blockers
            .iter()
            .map(|b| b.to_string())
            .collect::<Vec<_>>()
            .join(", ")
    };
    let review = match &node.review {
        Some(r) => format!("max {} retries", r.max_retries),
        None => "none".to_string(),
    };

    let mut metadata = vec![
        kv("id", node.id.as_str()),
        kv("type", node.block_type.label()),
        kv("blockers", &blockers),
    ];
    match node.block_type {
        BlockType::Prompt => {
            metadata.push(kv("agent", &agent));
            metadata.push(kv("engagement", &node.engagement.label()));
            metadata.push(kv("review", &review));
        }
        BlockType::Goto => {
            if let Some(target) = &node.goto_target {
                metadata.push(kv("goto", &target.to_string()));
            }
        }
        BlockType::If => {
            if let Some(condition) = &node.condition {
                metadata.push(kv("condition", condition));
            }
            if let Some(target) = &node.then_target {
                metadata.push(kv("then", &target.to_string()));
            }
            if let Some(target) = &node.else_target {
                metadata.push(kv("else", &target.to_string()));
            }
        }
        BlockType::Switch => {
            if let Some(switch_ref) = &node.switch_ref {
                metadata.push(kv("switch", switch_ref));
            }
            metadata.push(kv("cases", &node.switch_cases.len().to_string()));
            if let Some(target) = &node.default_target {
                metadata.push(kv("default", &target.to_string()));
            }
        }
    }
    if let Some(branch) = app.run_view.branches.get(&node.id) {
        metadata.push(kv("branch", branch));
    }
    if let Some(phase) = app.run_view.phases.get(&node.id) {
        if *phase != NodePhase::Running {
            let (label, style) = phase_badge(*phase);
            metadata.push(Line::from(vec![
                Span::styled("phase: ", Style::default().fg(Color::Cyan)),
                Span::styled(label, style),
            ]));
        }
    }

    let title = field_text(app, node, Field::Title, editing);
    let prompt = field_text(app, node, Field::Prompt, editing);
    let title_height = section_height(&title.plain, 5);
    let metadata_height =
        (metadata.len() as u16).min(inner.height.saturating_sub(title_height.saturating_add(3)));
    let sections = Layout::vertical([
        Constraint::Length(metadata_height),
        Constraint::Length(title_height),
        Constraint::Min(3),
    ])
    .split(inner);

    let metadata = Paragraph::new(Text::from(metadata)).wrap(Wrap { trim: false });
    frame.render_widget(metadata, sections[0]);
    draw_field_section(frame, app, sections[1], Field::Title, "title", title);
    draw_field_section(
        frame,
        app,
        sections[2],
        Field::Prompt,
        prompt_field_label(node),
        prompt,
    );
}

fn draw_variable_detail(frame: &mut Frame, app: &App, area: Rect) {
    let Some(variable) = app.selected_variable() else {
        let hint =
            Paragraph::new("no variable selected").style(Style::default().fg(Color::DarkGray));
        frame.render_widget(hint, area);
        return;
    };

    let editing = app.editor.mode == EditMode::Insert;
    let index = app.selected_variable.unwrap_or(0) + 1;
    let metadata = vec![
        kv("variable", &format!("{index}/{}", app.tree.variables.len())),
        kv("type", variable.kind.label()),
    ];
    let name = variable_field_text(app, variable, Field::VariableName, editing);
    let prompt = variable_field_text(app, variable, Field::VariablePrompt, editing);
    let name_height = section_height(&name.plain, 5);
    let metadata_height =
        (metadata.len() as u16).min(area.height.saturating_sub(name_height.saturating_add(3)));
    let sections = Layout::vertical([
        Constraint::Length(metadata_height),
        Constraint::Length(name_height),
        Constraint::Min(3),
    ])
    .split(area);

    let metadata = Paragraph::new(Text::from(metadata)).wrap(Wrap { trim: false });
    frame.render_widget(metadata, sections[0]);
    draw_field_section(
        frame,
        app,
        sections[1],
        Field::VariableName,
        "variable name",
        name,
    );
    draw_field_section(
        frame,
        app,
        sections[2],
        Field::VariablePrompt,
        "variable prompt",
        prompt,
    );
}

struct FieldText {
    plain: String,
    rendered: Text<'static>,
}

fn field_text(app: &App, node: &Node, field: Field, editing: bool) -> FieldText {
    if editing && app.editor.field == field {
        return FieldText {
            plain: app.editor.buffer.clone(),
            rendered: text_with_block_cursor(&app.editor.buffer, app.editor.cursor),
        };
    }

    let plain = match field {
        Field::Title => node.title.clone().unwrap_or_default(),
        Field::Prompt => match node.block_type {
            BlockType::If => node.condition.clone().unwrap_or_default(),
            BlockType::Switch => node.switch_ref.clone().unwrap_or_default(),
            BlockType::Prompt | BlockType::Goto => node.prompt.clone(),
        },
        Field::VariableName | Field::VariablePrompt => {
            unreachable!("node detail cannot render variable fields")
        }
    };
    FieldText {
        rendered: text_without_cursor(&plain),
        plain,
    }
}

fn variable_field_text(app: &App, variable: &Variable, field: Field, editing: bool) -> FieldText {
    if editing && app.editor.field == field {
        return FieldText {
            plain: app.editor.buffer.clone(),
            rendered: text_with_block_cursor(&app.editor.buffer, app.editor.cursor),
        };
    }

    let plain = match field {
        Field::VariableName => variable.name.clone(),
        Field::VariablePrompt => variable.prompt.clone(),
        Field::Prompt | Field::Title => unreachable!("variable detail cannot render node fields"),
    };
    FieldText {
        rendered: text_without_cursor(&plain),
        plain,
    }
}

fn prompt_field_label(node: &Node) -> &'static str {
    match node.block_type {
        BlockType::If => "condition",
        BlockType::Switch => "switch",
        BlockType::Prompt | BlockType::Goto => "prompt",
    }
}

fn section_height(text: &str, max_height: u16) -> u16 {
    let content_height = text.chars().filter(|ch| *ch == '\n').count() as u16 + 1;
    content_height.saturating_add(2).clamp(3, max_height)
}

fn draw_field_section(
    frame: &mut Frame,
    app: &App,
    area: Rect,
    field: Field,
    label: &str,
    text: FieldText,
) {
    let active = app.mode == Mode::Editor && app.editor.field == field;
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
        .title(format!(" {label}: "));
    let inner = block.inner(area);
    frame.render_widget(block, area);

    let paragraph = Paragraph::new(text.rendered).wrap(Wrap { trim: false });
    frame.render_widget(paragraph, inner);
}

fn text_without_cursor(text: &str) -> Text<'static> {
    let mut lines = StyledLines::default();
    lines.push(text, Style::default());
    lines.finish()
}

fn text_with_block_cursor(text: &str, cursor: usize) -> Text<'static> {
    let cursor = cursor_boundary(text, cursor);
    let (before, after) = text.split_at(cursor);
    let cursor_style = Style::default()
        .fg(Color::Black)
        .bg(Color::Cyan)
        .add_modifier(Modifier::BOLD);

    let mut lines = StyledLines::default();
    lines.push(before, Style::default());

    let after = match after.chars().next() {
        Some('\n') => {
            lines.push(" ", cursor_style);
            lines.break_line();
            &after['\n'.len_utf8()..]
        }
        Some(ch) => {
            lines.push(&after[..ch.len_utf8()], cursor_style);
            &after[ch.len_utf8()..]
        }
        None => {
            lines.push(" ", cursor_style);
            after
        }
    };

    lines.push(after, Style::default());
    lines.finish()
}

#[derive(Default)]
struct StyledLines {
    lines: Vec<Line<'static>>,
    current: Vec<Span<'static>>,
}

impl StyledLines {
    fn push(&mut self, text: &str, style: Style) {
        let mut segment_start = 0;
        for (offset, ch) in text.char_indices() {
            if ch == '\n' {
                self.push_span(&text[segment_start..offset], style);
                self.break_line();
                segment_start = offset + ch.len_utf8();
            }
        }
        self.push_span(&text[segment_start..], style);
    }

    fn push_span(&mut self, text: &str, style: Style) {
        if !text.is_empty() {
            self.current.push(Span::styled(text.to_string(), style));
        }
    }

    fn break_line(&mut self) {
        self.lines.push(Line::from(mem::take(&mut self.current)));
    }

    fn finish(mut self) -> Text<'static> {
        self.lines.push(Line::from(self.current));
        Text::from(self.lines)
    }
}

fn cursor_boundary(text: &str, mut cursor: usize) -> usize {
    cursor = cursor.min(text.len());
    while cursor > 0 && !text.is_char_boundary(cursor) {
        cursor -= 1;
    }
    cursor
}

fn kv<'a>(key: &'a str, value: &str) -> Line<'a> {
    Line::from(vec![
        Span::styled(format!("{key}: "), Style::default().fg(Color::Cyan)),
        Span::raw(value.to_string()),
    ])
}

// --- variables pane --------------------------------------------------------

fn draw_variables(frame: &mut Frame, app: &App, area: Rect) {
    let block = Block::default().borders(Borders::ALL).title(" variables ");
    let inner = block.inner(area);
    frame.render_widget(block, area);

    if app.tree.variables.is_empty() {
        let hint =
            Paragraph::new("no variables defined").style(Style::default().fg(Color::DarkGray));
        frame.render_widget(hint, inner);
        return;
    }

    let items: Vec<ListItem> = app
        .tree
        .variables
        .iter()
        .enumerate()
        .map(|(index, variable)| {
            let evaluation = app.run_view.variables.get(&variable.name);
            let (status, status_style) = variable_status(evaluation);
            let detail = variable_detail(evaluation, &variable.prompt, inner.width);
            let selected = app.selected_variable == Some(index);
            let marker = if selected { "▌" } else { " " };
            let name_style = if selected {
                Style::default()
                    .fg(Color::Cyan)
                    .add_modifier(Modifier::BOLD | Modifier::REVERSED)
            } else {
                Style::default()
                    .fg(Color::Cyan)
                    .add_modifier(Modifier::BOLD)
            };
            ListItem::new(Line::from(vec![
                Span::styled(marker, Style::default().fg(Color::Cyan)),
                Span::styled(format!("%{}", variable.name), name_style),
                Span::styled(
                    format!("  {}", variable.kind.label()),
                    Style::default().fg(Color::DarkGray),
                ),
                Span::styled(format!("  {status}"), status_style),
                Span::raw("  "),
                Span::raw(detail),
            ]))
        })
        .collect();

    let list = List::new(items);
    frame.render_widget(list, inner);
}

fn variable_status(evaluation: Option<&VariableEvaluation>) -> (&'static str, Style) {
    match evaluation.map(|result| result.status) {
        Some(VariableStatus::Ready) => ("ready", Style::default().fg(Color::Green)),
        Some(VariableStatus::Failed) => ("failed", Style::default().fg(Color::Red)),
        Some(VariableStatus::Evaluating) => ("evaluating", Style::default().fg(Color::Yellow)),
        Some(VariableStatus::Pending) | None => ("pending", Style::default().fg(Color::DarkGray)),
    }
}

fn variable_detail(
    evaluation: Option<&VariableEvaluation>,
    prompt: &str,
    available_width: u16,
) -> String {
    let text = match evaluation.map(|result| result.status) {
        Some(VariableStatus::Ready) => evaluation
            .and_then(|result| result.value.as_ref())
            .map(compact_value)
            .unwrap_or_else(|| "null".to_string()),
        Some(VariableStatus::Failed) => evaluation
            .and_then(|result| result.error.as_deref())
            .map(|error| format!("error: {error}"))
            .unwrap_or_else(|| "error: unknown".to_string()),
        Some(VariableStatus::Evaluating) => "evaluating".to_string(),
        Some(VariableStatus::Pending) | None => {
            let prompt = prompt.trim();
            if prompt.is_empty() {
                "prompt: ".to_string()
            } else {
                format!("prompt: {prompt}")
            }
        }
    };
    graph::truncate_middle(&text, available_width.saturating_sub(22) as usize)
}

fn compact_value(value: &serde_json::Value) -> String {
    match value {
        serde_json::Value::String(text) => text.clone(),
        _ => serde_json::to_string(value).unwrap_or_else(|_| value.to_string()),
    }
}

// --- runner side -----------------------------------------------------------

fn draw_transcript(frame: &mut Frame, app: &App, area: Rect) {
    let block = Block::default()
        .borders(Borders::ALL)
        .title(transcript_title(app));
    let inner = block.inner(area);
    frame.render_widget(block, area);

    let Some(selected) = app.selected.clone() else {
        return;
    };

    let lines: Vec<Line> = app
        .transcript
        .iter()
        .filter(|t| t.node == selected)
        .map(|t| Line::from(Span::styled(t.text.clone(), kind_style(t.kind))))
        .collect();

    let height = (inner.height as usize).max(1);
    let max_scroll = lines.len().saturating_sub(height);
    let scroll = app.transcript_scroll.min(max_scroll);
    let start = lines.len().saturating_sub(height.saturating_add(scroll));
    let visible: Vec<Line> = lines[start..].to_vec();

    let paragraph = Paragraph::new(Text::from(visible)).wrap(Wrap { trim: false });
    frame.render_widget(paragraph, inner);
}

fn transcript_title(app: &App) -> String {
    let total = app.selected_transcript_len();
    if total == 0 {
        " output ".to_string()
    } else if app.transcript_scroll == 0 {
        " output · live ".to_string()
    } else {
        format!(" output · {} lines up ", app.transcript_scroll)
    }
}

fn kind_style(kind: LineKind) -> Style {
    match kind {
        LineKind::Assistant => Style::default(),
        LineKind::Activity => Style::default().fg(Color::DarkGray),
        LineKind::Error => Style::default().fg(Color::Red),
        LineKind::System => Style::default().fg(Color::Blue),
        LineKind::Info => Style::default().fg(Color::Green),
    }
}

// --- footer + status -------------------------------------------------------

fn draw_footer(frame: &mut Frame, app: &App, area: Rect) {
    let hint = match app.mode {
        Mode::Runner => {
            let follow = if app.follow {
                "f:follow on"
            } else {
                "f:follow off"
            };
            format!(
                "s:steer  R:retry  x:interrupt  {follow}  wheel:scroll graph  PgUp/PgDn:output  e:edit  c:select  q:quit"
            )
        }
        Mode::Editor => match app.editor.mode {
            EditMode::Insert => format!(
                "INSERT {}  ·  %:vars  Tab:field  Esc:done  arrows/Home/End:move  Cmd+Del:del-line  Opt+←/→:word  Ctrl+U/K:cut",
                match app.editor.field {
                    Field::Prompt => app
                        .selected_node()
                        .map(prompt_field_label)
                        .unwrap_or("prompt"),
                    Field::Title => "title",
                    Field::VariableName => "variable name",
                    Field::VariablePrompt => "variable prompt",
                }
            ),
            EditMode::Normal => {
                if let Some(picker) = &app.editor.picker {
                    match picker.kind {
                        PickerKind::Blocker => {
                            "type to filter  ·  ↑/↓  ·  Enter:add  ·  Esc:cancel".to_string()
                        }
                        PickerKind::Variable { .. } => {
                            "type to filter  ·  ↑/↓  ·  Enter:complete  ·  Esc:cancel".to_string()
                        }
                    }
                } else if app.editor.pending == Some(PendingCommand::Add) {
                    "ADD  aa/ac:child  as:sibling  ap:parent  ag:goto  ai:if  aw:switch  Esc:cancel"
                        .to_string()
                } else if app.editor.pending == Some(PendingCommand::Delete) {
                    "DELETE  dd:node  da:all  dc:children  Esc:cancel".to_string()
                } else if app.editor.pending == Some(PendingCommand::Run) {
                    "RUN  Rr:plan+run  Rn:run-now  Rh:run-here  Esc:cancel".to_string()
                } else if app.editor.pending == Some(PendingCommand::Variable) {
                    "VAR  va:add  vd:delete  vt:type  vn:name  vp:prompt  vj/vk:select  Esc:cancel"
                        .to_string()
                } else {
                    "a:add v:variables u:undo d:delete r:review R*:run arrows/click:move b:block e:engage g:agent i:edit c:select s:save q:quit".to_string()
                }
            }
        },
        Mode::Review => unreachable!("review mode has its own footer"),
    };
    let footer = Paragraph::new(hint).style(Style::default().fg(Color::DarkGray));
    frame.render_widget(footer, area);
}

fn draw_status(frame: &mut Frame, app: &App, area: Rect) {
    let mode = match app.mode {
        Mode::Editor => "EDITOR",
        Mode::Runner => "RUNNER",
        Mode::Review => "REVIEW",
    };
    let selected = app
        .selected
        .as_ref()
        .map(|s| s.to_string())
        .unwrap_or_else(|| "-".to_string());
    // While a run is active, show its total elapsed and how many nodes are in flight.
    let run_status = app.run_elapsed().map(|elapsed| {
        let running = app
            .run_view
            .statuses
            .values()
            .filter(|s| **s == NodeStatus::Running)
            .count();
        format!("  ·  ⏱ {} · {running} running", fmt_elapsed(elapsed))
    });
    let text = format!(
        " {mode}  node {selected}  ·  {}{}",
        app.status,
        run_status.unwrap_or_default()
    );
    let status =
        Paragraph::new(text).style(Style::default().bg(Color::Indexed(236)).fg(Color::White));
    frame.render_widget(status, area);
}

// --- restore modal ---------------------------------------------------------

fn draw_restore_modal(frame: &mut Frame, app: &App) {
    let area = centered_rect(56, 28, frame.area());
    frame.render_widget(Clear, area);

    let block = Block::default()
        .borders(Borders::ALL)
        .title(" interrupted ");
    let inner = block.inner(area);
    frame.render_widget(block, area);

    let checkpoint = app
        .checkpoint
        .as_ref()
        .map(|c| c.summary())
        .unwrap_or_else(|| "none".to_string());
    let text = Text::from(vec![
        Line::from("The tree run was interrupted."),
        Line::from(""),
        Line::from("Restore the git checkpoint from before the run?"),
        Line::from(""),
        Line::from(format!("checkpoint: {checkpoint}")),
        Line::from(""),
        Line::from(vec![
            Span::styled("r/y/Enter", Style::default().add_modifier(Modifier::BOLD)),
            Span::raw(" restore · "),
            Span::styled("n/Esc", Style::default().add_modifier(Modifier::BOLD)),
            Span::raw(" keep current files"),
        ]),
    ]);
    let paragraph = Paragraph::new(text).wrap(Wrap { trim: false });
    frame.render_widget(paragraph, inner);
}

// --- picker overlay --------------------------------------------------------

fn draw_picker(frame: &mut Frame, app: &App) {
    let Some(picker) = &app.editor.picker else {
        return;
    };
    let area = centered_rect(50, 60, frame.area());
    frame.render_widget(Clear, area);

    let title = match picker.kind {
        PickerKind::Blocker => format!(" add blocker: {} ", picker.query),
        PickerKind::Variable { .. } => format!(" complete variable: %{} ", picker.query),
    };
    let block = Block::default().borders(Borders::ALL).title(title);
    let inner = block.inner(area);
    frame.render_widget(block, area);

    let items: Vec<ListItem> = picker
        .matches
        .iter()
        .enumerate()
        .map(|(i, item)| {
            let text = match item {
                PickerItem::Blocker(Blocker::All) => {
                    "all  run after non-downstream nodes".to_string()
                }
                PickerItem::Blocker(Blocker::Node(id)) => {
                    let label = app.tree.get(id).map(|n| n.label()).unwrap_or_default();
                    format!("[{id}] {label}")
                }
                PickerItem::Variable(name) => app
                    .tree
                    .variables
                    .iter()
                    .find(|variable| variable.name == *name)
                    .map(|variable| {
                        format!(
                            "%{}  {}  {}",
                            variable.name,
                            variable.kind.label(),
                            variable.prompt.trim()
                        )
                    })
                    .unwrap_or_else(|| format!("%{name}")),
            };
            let style = if i == picker.index {
                Style::default().add_modifier(Modifier::REVERSED)
            } else {
                Style::default()
            };
            ListItem::new(Line::from(Span::styled(text, style)))
        })
        .collect();

    let list = if items.is_empty() {
        List::new(vec![ListItem::new("no matches")])
    } else {
        List::new(items)
    };
    frame.render_widget(list, inner);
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
