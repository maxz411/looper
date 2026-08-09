// Rendering only: turn `App` state into Ink widgets. No business logic here.
// The graph pane is drawn onto a virtual character canvas
// (components/canvas.ts) and blitted into <Text> rows; other panes use the
// `Pane` component.

import { Box, Text } from "ink";
import React from "react";

import type { JsonValue } from "../agent/types.ts";
import * as checkpoint from "../checkpoint.ts";
import { engagementLabel } from "../engagement.ts";
import { phaseLabel, type VariableEvaluation } from "../run.ts";
import {
	blockerIsAll,
	blockerNode,
	controlLabel,
	nodeLabel,
	type Node,
	type Variable,
} from "../tree.ts";
import {
	Canvas,
	centeredRect,
	clipSpans,
	clipText,
	cursorBoundary,
	drawBox,
	drawEdge,
	fmtElapsed,
	phaseColor,
	statusGlyph,
	visualRows,
	type Cell,
	type CellStyle,
	styleEq,
} from "./components/canvas.ts";
import { Pane } from "./components/pane.tsx";
import { actionLabel } from "./editor.ts";
import * as graph from "./graph.ts";
import type { Rect } from "./graph.ts";
import { contextMenuArea, contextMenuInner } from "./mouse.ts";
import { ReviewScreen } from "./review/index.ts";
import { footerText } from "./shortcuts.ts";
import { fieldIsVariable, type App, type Field, type LineKind } from "./store.ts";
import { modeBarBackground } from "./theme.ts";

export function Screen({ app }: { app: App }): React.JSX.Element {
	const area = app.viewport();
	if (area.width < 2 || area.height < 2) {
		return <Box />;
	}
	// Ink has no z-layers, so each modal replaces the screen, topmost first.
	if (app.quitConfirmModal) {
		return <QuitConfirmModal app={app} area={area} />;
	}
	if (app.mode === "review") {
		return <ReviewScreen app={app} />;
	}
	if (app.selectMode) {
		return <SelectView app={app} area={area} />;
	}
	if (app.restoreModal) {
		return <RestoreModal app={app} area={area} />;
	}
	if (app.editor.picker !== undefined) {
		return <PickerOverlay app={app} area={area} />;
	}

	const areas = graph.screenLayout(area, app.tree.variables.length);
	return (
		<Box
			position="relative"
			flexDirection="column"
			width={area.width}
			height={area.height}
		>
			<Box flexDirection="row" height={areas.workspace.height}>
				<Pane
					width={areas.workspace.width}
					height={areas.workspace.height}
					title={graphTitle(app)}
				>
					<Box
						flexDirection="row"
						width={Math.max(0, areas.workspace.width - 2)}
						height={Math.max(0, areas.workspace.height - 2)}
					>
						<GraphPane app={app} rect={areas.graph} />
						<Box flexDirection="column" width={areas.side.width}>
							{app.mode === "editor" ? (
								<DetailPane app={app} rect={areas.side} />
							) : (
								<>
									<DetailPane app={app} rect={areas.runnerDetail} />
									<TranscriptPane app={app} rect={areas.transcript} />
								</>
							)}
							<VariablesPane app={app} rect={areas.variables} />
						</Box>
					</Box>
				</Pane>
				<AssistantPane app={app} rect={areas.assistant} />
			</Box>
			{app.steer !== undefined ? (
				<SteerInput buffer={app.steer} width={area.width} />
			) : (
				<Footer app={app} width={area.width} />
			)}
			<StatusLine app={app} width={area.width} />
			{app.contextMenu !== undefined ? <ContextMenuOverlay app={app} area={area} /> : null}
		</Box>
	);
}

function ContextMenuOverlay({ app, area }: { app: App; area: Rect }): React.JSX.Element {
	const menu = app.contextMenu;
	if (menu === undefined) return <Box />;
	const rect = contextMenuArea(area, menu.anchor, menu.items.length);
	const inner = contextMenuInner(area, menu.anchor, menu.items.length);
	const visible = menu.items.slice(menu.scroll, menu.scroll + inner.height);
	return (
		<Box
			position="absolute"
			left={rect.x - area.x}
			top={rect.y - area.y}
			width={rect.width}
			height={rect.height}
			backgroundColor="black"
		>
			<Pane width={rect.width} height={rect.height} title=" node actions " borderColor="cyan">
				{stackedLines(
					visible.map((action, offset) => {
						const selected = menu.scroll + offset === menu.index;
						return (
							<Text
								key={action}
								color={selected ? "black" : "white"}
								backgroundColor={selected ? "cyan" : "black"}
							>
								{padLine(clipText(actionLabel(action), inner.width), inner.width)}
							</Text>
						);
					}),
				)}
			</Pane>
		</Box>
	);
}

// --- assistant pane ---------------------------------------------------------

function AssistantPane({ app, rect }: { app: App; rect: Rect }): React.JSX.Element {
	const assistant = app.assistant;
	const innerWidth = Math.max(1, rect.width - 2);
	const innerHeight = Math.max(1, rect.height - 2);
	const path = compactLoopPath(app.activeLoopPath());
	const contentWidth = Math.max(1, innerWidth - 2);
	// Composer borders + horizontal padding consume four cells; the prompt
	// marker consumes two more. Wrap against the actual remaining text width.
	const inputTextWidth = Math.max(1, innerWidth - 6);
	const inputVisual = visualRows(assistant.input, inputTextWidth).slice(-3);
	const inputBoxHeight = Math.min(5, Math.max(3, inputVisual.length + 2));
	const headerHeight = Math.min(3, innerHeight);
	const hintHeight = innerHeight - headerHeight - inputBoxHeight >= 1 ? 1 : 0;
	const transcriptHeight = Math.max(0, innerHeight - headerHeight - inputBoxHeight - hintHeight);

	const rows: Array<{
		text: string;
		kind: typeof assistant.lines[number]["kind"];
	}> = [];
	for (const line of assistant.lines) {
		if (line.text.trim() === "") continue;
		const prefix =
			line.kind === "user"
				? "You  "
				: line.kind === "assistant"
					? "✦  "
					: line.kind === "tool"
						? "↳  "
						: "   ";
		const continuation = " ".repeat([...prefix].length);
		for (const [index, row] of visualRows(line.text || " ", Math.max(1, contentWidth - 4)).entries()) {
			rows.push({ text: `${index === 0 ? prefix : continuation}${row}`, kind: line.kind });
		}
	}
	assistant.setScrollLimit(Math.max(0, rows.length - transcriptHeight));
	const end = Math.max(0, rows.length - assistant.scroll);
	const visible = rows.slice(Math.max(0, end - transcriptHeight), end);
	while (visible.length < transcriptHeight) visible.unshift({ text: "", kind: "system" });
	const title = "✦ looper";
	const state = `● ${assistant.status}`;
	const headerGap = " ".repeat(Math.max(1, innerWidth - title.length - state.length - 2));
	const composerBorder = assistant.focused ? "cyan" : "#475569";
	return (
		<Box
			flexDirection="column"
			width={rect.width}
			height={rect.height}
			borderStyle="round"
			borderColor={assistant.focused ? "cyan" : "magenta"}
			borderDimColor={!assistant.focused}
			overflow="hidden"
		>
			<Box flexDirection="column" height={headerHeight} paddingX={1}>
				<Text wrap="truncate">
					<Text color="magenta" bold>
						{title}
					</Text>
					<Text>{headerGap}</Text>
					<Text color={assistantStatusColor(assistant.status)}>{state}</Text>
				</Text>
				<Text color="gray" dimColor wrap="truncate">
					{clipText(`${assistant.modelLabel} · ${path}`, Math.max(1, innerWidth - 2))}
				</Text>
				<Text color="#4c3b70">{"─".repeat(Math.max(0, innerWidth - 2))}</Text>
			</Box>
			<Box
				flexDirection="column"
				height={transcriptHeight}
				paddingX={1}
				overflow="hidden"
			>
				{stackedLines(
					visible.map((row, index) => (
					<Text
						key={`line-${index}`}
						color={assistantColor(row.kind)}
						dimColor={row.kind === "system" || row.kind === "tool"}
					>
						{padLine(clipText(row.text, contentWidth), contentWidth)}
					</Text>
					)),
				)}
			</Box>
			<Box
				flexDirection="column"
				width={innerWidth}
				height={inputBoxHeight}
				borderStyle="round"
				borderColor={composerBorder}
				overflow="hidden"
				paddingX={1}
			>
				{assistant.input === "" ? (
					<Text color={assistant.focused ? "white" : "gray"} dimColor={!assistant.focused}>
						{assistant.focused ? "› " : "Message this loop…"}
						{assistant.focused ? <Text color="cyan">▌</Text> : null}
					</Text>
				) : (
					stackedLines(
						inputVisual.map((row, index) => (
							<Text key={`input-${index}`} color="white">
								{index === 0 ? "› " : "  "}
								{row}
								{index === inputVisual.length - 1 && assistant.focused ? (
									<Text color="cyan">▌</Text>
								) : null}
							</Text>
						)),
					)
				)}
			</Box>
			{hintHeight > 0 ? (
				<Text color="#64748b" dimColor wrap="truncate">
					{assistant.focused
						? clipText(" ↵ send · ⇧↵ line · esc close", innerWidth)
						: clipText(" click to write · A focus", innerWidth)}
					</Text>
			) : null}
		</Box>
	);
}

function compactLoopPath(path: string | undefined): string {
	if (path === undefined) return "unsaved loop";
	const parts = path.split(/[\\/]/u).filter((part) => part !== "");
	return parts.slice(-2).join("/") || path;
}

function assistantStatusColor(status: string): string {
	if (status === "error") return "red";
	if (status === "ready") return "green";
	return "yellow";
}

function assistantColor(kind: App["assistant"]["lines"][number]["kind"]): string | undefined {
	switch (kind) {
		case "user":
			return "cyan";
		case "tool":
			return "yellow";
		case "error":
			return "red";
		case "assistant":
			return "white";
		case "system":
			return "gray";
	}
}

/** Pad a bar line to the full width so its background paints edge to edge. */
function padLine(text: string, width: number): string {
	return text + " ".repeat(Math.max(0, width - [...text].length));
}

/**
 * Stack rendered lines inside a single <Text> separated by newlines. A fixed
 * overflow-hidden box clips one flex item cleanly at the bottom; many sibling
 * <Text> rows would get squeezed and overlap instead.
 */
function stackedLines(lines: React.ReactNode[]): React.ReactNode {
	return (
		<Text>
			{lines.map((line, i) => (
				<React.Fragment key={i}>
					{i > 0 ? "\n" : null}
					{line}
				</React.Fragment>
			))}
		</Text>
	);
}

/** The single-line steering input shown over the footer while capturing a message. */
function SteerInput({ buffer, width }: { buffer: string; width: number }): React.JSX.Element {
	const body = ` ${buffer}`;
	const pad = " ".repeat(Math.max(0, width - 9 - [...body].length - 1));
	return (
		<Box width={width} height={1}>
			<Text wrap="truncate" backgroundColor={modeBarBackground("runner")}>
				<Text color="black" backgroundColor="cyan" bold>
					{" steer ▶ "}
				</Text>
				<Text>{body}</Text>
				<Text color="cyan">▌</Text>
				<Text>{pad}</Text>
			</Text>
		</Box>
	);
}

// --- select (copy) view ------------------------------------------------------

/**
 * A borderless, full-width plain-text view of the focused node, so a native
 * terminal drag selects exactly this text — no borders, no neighbouring column.
 */
function SelectView({ app, area }: { app: App; area: Rect }): React.JSX.Element {
	const bodyHeight = Math.max(1, area.height - 1);
	const rows = visualRows(app.selectText(), area.width).slice(
		app.selectScroll,
		app.selectScroll + bodyHeight,
	);
	return (
		<Box flexDirection="column" width={area.width} height={area.height}>
			<Box flexDirection="column" height={bodyHeight} overflow="hidden">
				{rows.map((row, i) => (
					<Text key={i} wrap="truncate">
						{row === "" ? " " : row}
					</Text>
				))}
			</Box>
			<Box width={area.width} height={1}>
				<Text
					wrap="truncate"
					backgroundColor={modeBarBackground(app.mode)}
					color="white"
				>
					{padLine(footerText(app, area.width), area.width)}
				</Text>
			</Box>
		</Box>
	);
}

// --- graph pane ----------------------------------------------------------------

function GraphPane({ app, rect }: { app: App; rect: Rect }): React.JSX.Element {
	const layout = app.tree.layout();
	const inner = rect;

	if (layout.cols === 0) {
		return (
			<Box width={rect.width} height={rect.height} flexDirection="column" overflow="hidden">
				<Text color="gray">{"empty graph\n\npress `aa` to add a node"}</Text>
			</Box>
		);
	}
	if (inner.width === 0 || inner.height === 0) {
		return <Box width={rect.width} height={rect.height} />;
	}

	// Cards are laid out on a virtual canvas (anchored at 0,0); we render the
	// whole graph off-screen, then blit the scrolled window into the pane. This
	// clips partial cards on every edge for free.
	const areas = graph.nodeAreas(inner, layout, app.tree.nodes, app.showTitles);
	const content = graph.contentSize(areas);
	const scroll = graph.clampScroll(app.graphScroll, content, inner);
	const canvas = new Canvas(
		Math.max(content[0], inner.width),
		Math.max(content[1], inner.height),
	);

	// Edges first, so the node cards paint over their endpoints.
	for (const node of app.tree.nodes) {
		const to = areas.get(node.id);
		if (to === undefined) continue;
		for (const blocker of node.blockers) {
			const blockerId = blockerNode(blocker);
			if (blockerId === undefined) continue;
			const from = areas.get(blockerId);
			if (from !== undefined) {
				drawEdge(canvas, from, to);
			}
		}
	}
	for (const node of app.tree.nodes) {
		const nodeArea = areas.get(node.id);
		if (nodeArea !== undefined) {
			drawNodeCard(canvas, app, node, nodeArea);
		}
	}

	// Blit the visible window.
	const window = canvas.window(scroll[0], scroll[1], inner.width, inner.height);
	stampScrollHints(window, inner, scroll, content);

	return (
		<Box width={rect.width} height={rect.height} flexDirection="column" overflow="hidden">
			{window.map((row, i) => (
				<CanvasRow key={i} row={row} />
			))}
		</Box>
	);
}

/** One blitted canvas row: consecutive same-styled cells merge into one span. */
function CanvasRow({ row }: { row: Cell[] }): React.JSX.Element {
	const runs: Array<{ text: string; style: CellStyle }> = [];
	for (const cell of row) {
		const last = runs[runs.length - 1];
		if (last !== undefined && styleEq(last.style, cell.style)) {
			last.text += cell.char;
		} else {
			runs.push({ text: cell.char, style: cell.style });
		}
	}
	return (
		<Text wrap="truncate">
			{runs.map((run, i) => (
				<Text
					key={i}
					color={run.style.color}
					backgroundColor={run.style.backgroundColor}
					bold={run.style.bold}
					inverse={run.style.inverse}
					dimColor={run.style.dim}
				>
					{run.text}
				</Text>
			))}
		</Text>
	);
}

/** Faint arrows in the pane corners showing which directions hold more graph. */
function stampScrollHints(
	window: Cell[][],
	inner: Rect,
	scroll: [number, number],
	content: [number, number],
): void {
	const height = window.length;
	const width = window[0]?.length ?? 0;
	if (height === 0 || width === 0) return;
	const dim: CellStyle = { color: "gray" };
	const mark = (x: number, y: number, glyph: string) => {
		const row = window[y];
		if (row !== undefined && x < row.length) {
			row[x] = { char: glyph, style: dim };
		}
	};
	if (scroll[1] > 0) {
		mark(width - 1, 0, "↑");
	}
	if (scroll[1] + inner.height < content[1]) {
		mark(width - 1, height - 1, "↓");
	}
	if (scroll[0] > 0) {
		mark(0, height - 1, "←");
	}
	if (scroll[0] + inner.width < content[0]) {
		mark(width - 1, height - 1, "→");
	}
}

/** Graph pane title, noting the node count and that the pane scrolls. */
function graphTitle(app: App): string {
	const count = app.tree.nodes.length;
	const treeTitle = (app.tree.title ?? "").trim();
	if (treeTitle === "") {
		return ` graph · ${count} nodes `;
	}
	return ` ${treeTitle} · ${count} nodes `;
}

function drawNodeCard(canvas: Canvas, app: App, node: Node, area: Rect): void {
	if (area.width === 0 || area.y >= canvas.height) {
		return;
	}
	const selected = app.selected === node.id;
	const [status, color] = statusGlyph(app.statusOf(node.id), app.frame);

	const header: CellStyle = selected
		? { color, inverse: true, bold: true }
		: { color };

	canvas.fillRect(area, " ", {});
	const borderStyle: CellStyle = selected ? { color, bold: true } : { color: "gray" };
	drawBox(canvas, area, borderStyle);
	const inner = graph.innerRect(area);
	if (inner.width === 0 || inner.y >= canvas.height) {
		return;
	}

	const marker = selected ? "▌" : " ";
	const phase = app.runView.phases.get(node.id);
	const activePhase = phase !== undefined && phase !== "running" ? phase : undefined;
	const badgeWidth = activePhase !== undefined ? [...phaseLabel(activePhase)].length + 1 : 0;

	// The title (when shown) headlines the card; otherwise the prompt preview does.
	const title = visibleTitle(app, node);
	const label = nodeCardLabel(app, node, title);
	const prefix = `${marker}${status} [${node.id}] `;
	const labelWidth = Math.max(0, inner.width - [...prefix].length - badgeWidth);
	const labelStyle: CellStyle = title !== undefined ? { ...header, bold: true } : header;

	const headerSpans: Array<[string, CellStyle]> = [
		[prefix, header],
		[graph.truncateMiddle(label, labelWidth), labelStyle],
	];
	if (activePhase !== undefined) {
		headerSpans.push([" ", {}]);
		headerSpans.push([phaseLabel(activePhase), { color: phaseColor(activePhase), bold: true }]);
	}
	canvas.writeSpans(inner.x, inner.y, headerSpans, inner.width);

	let y = inner.y + 1;
	// With a title up top, the prompt flows beneath it across multiple lines.
	if (title !== undefined) {
		const indent = " ".repeat(graph.PROMPT_INDENT);
		for (const line of graph.wrapPrompt(node.prompt, inner.width, graph.MAX_PROMPT_LINES)) {
			if (y >= canvas.height) break;
			canvas.writeSpans(inner.x, y, [[`${indent}${line}`, { color: "gray" }]], inner.width);
			y += 1;
		}
	}

	const meta: string[] = [];
	if (app.statusOf(node.id) === "running") {
		const elapsed = app.nodeElapsed(node.id);
		if (elapsed !== undefined) {
			meta.push(fmtElapsed(elapsed));
		}
	}
	if (app.runView.branches.has(node.id)) {
		meta.push("⎇");
	}
	if (node.blockType !== "prompt") {
		meta.push(controlLabel(node));
	} else {
		meta.push(engagementLabel(node.engagement));
		if (node.agent !== undefined) {
			meta.push(node.agent);
		}
	}
	if (y < canvas.height) {
		canvas.writeSpans(
			inner.x,
			y,
			[[graph.truncateMiddle(`  ${meta.join("  ")}`, inner.width), { color: "gray" }]],
			inner.width,
		);
	}
}

function visibleTitle(app: App, node: Node): string | undefined {
	if (!app.showTitles) return undefined;
	const title = node.title?.trim();
	return title !== undefined && title !== "" ? title : undefined;
}

function nodeCardLabel(app: App, node: Node, title: string | undefined): string {
	if (app.showTitles) {
		return title ?? "";
	}
	return promptPreview(node);
}

function promptPreview(node: Node): string {
	if (node.blockType !== "prompt") {
		return controlLabel(node);
	}
	for (const line of node.prompt.split("\n")) {
		const trimmed = line.trim();
		if (trimmed !== "") return trimmed;
	}
	return "";
}

// --- detail / editor pane ------------------------------------------------------

function DetailPane({ app, rect }: { app: App; rect: Rect }): React.JSX.Element {
	const innerWidth = Math.max(0, rect.width - 2);
	const innerHeight = Math.max(0, rect.height - 2);
	return (
		<Pane width={rect.width} height={rect.height}>
			{fieldIsVariable(app.editor.field) ? (
				<VariableDetail app={app} innerWidth={innerWidth} innerHeight={innerHeight} />
			) : (
				<NodeDetail app={app} innerWidth={innerWidth} innerHeight={innerHeight} />
			)}
		</Pane>
	);
}

function NodeDetail({
	app,
	innerWidth,
	innerHeight,
}: {
	app: App;
	innerWidth: number;
	innerHeight: number;
}): React.JSX.Element {
	const node = app.selectedNode();
	if (node === undefined) {
		app.setDetailScrollLimit(0);
		return <Text color="gray">no node selected</Text>;
	}

	const editing = app.editor.mode === "insert";
	const blockers = node.blockers.length === 0 ? "none" : node.blockers.join(", ");
	const review =
		node.review !== undefined ? `max ${node.review.maxRetries} retries` : "none";

	const metadata: React.ReactNode[] = [
		kv("id", node.id),
		kv("type", node.blockType),
		kv("blockers", blockers),
	];
	switch (node.blockType) {
		case "prompt": {
			const kind = app.effectiveAgent(node);
			const agent = node.agent !== undefined ? kind : `inherit (${kind})`;
			metadata.push(kv("agent", agent));
			metadata.push(kv("model", app.tree.agentConfigs[kind].model ?? "CLI default"));
			switch (kind) {
				case "codex": {
					const config = app.tree.agentConfigs.codex;
					metadata.push(kv("effort", config.effort ?? "CLI default"));
					metadata.push(kv("fast", config.fast ? "on" : "off"));
					break;
				}
				case "cursor":
					metadata.push(kv("effort", "unsupported"));
					metadata.push(kv("fast", "unsupported"));
					break;
				case "claude": {
					const config = app.tree.agentConfigs.claude;
					metadata.push(kv("effort", config.effort ?? "CLI default"));
					metadata.push(kv("fast", "unsupported"));
					metadata.push(
						kv(
							"fallbacks",
							config.fallbackModels.length === 0
								? "none"
								: config.fallbackModels.join(", "),
						),
					);
					break;
				}
			}
			metadata.push(kv("sandbox", app.tree.sandbox));
			metadata.push(kv("worktrees", app.tree.worktrees ? "on" : "off"));
			metadata.push(kv("engagement", engagementLabel(node.engagement)));
			metadata.push(kv("review", review));
			break;
		}
		case "goto":
			if (node.gotoTarget !== undefined) {
				metadata.push(kv("goto", node.gotoTarget));
			}
			break;
		case "if":
			if (node.condition !== undefined) {
				metadata.push(kv("condition", node.condition));
			}
			if (node.thenTarget !== undefined) {
				metadata.push(kv("then", node.thenTarget));
			}
			if (node.elseTarget !== undefined) {
				metadata.push(kv("else", node.elseTarget));
			}
			break;
		case "switch":
			if (node.switchRef !== undefined) {
				metadata.push(kv("switch", node.switchRef));
			}
			metadata.push(kv("cases", String(node.switchCases.length)));
			if (node.defaultTarget !== undefined) {
				metadata.push(kv("default", node.defaultTarget));
			}
			break;
	}
	const branch = app.runView.branches.get(node.id);
	if (branch !== undefined) {
		metadata.push(kv("branch", branch));
	}
	const phase = app.runView.phases.get(node.id);
	if (phase !== undefined && phase !== "running") {
		metadata.push(
			<Text>
				<Text color="cyan">phase: </Text>
				<Text color={phaseColor(phase)} bold>
					{phaseLabel(phase)}
				</Text>
			</Text>,
		);
	}
	if (app.liveEditing()) {
		const value = app.nodeStarted(node.id)
			? "locked: node already started"
			: "editable: node has not started";
		metadata.push(kv("live", value));
	}

	const title = fieldText(app, node, "title", editing);
	const promptField: Field =
		app.editor.field === "review-instructions" && node.blockType === "prompt"
			? "review-instructions"
			: "prompt";
	const prompt = fieldText(app, node, promptField, editing);
	const titleHeight = sectionHeight(title.plain, 5);
	const metadataHeight = Math.min(
		metadata.length,
		Math.max(0, innerHeight - (titleHeight + 3)),
	);
	const promptHeight = Math.max(0, innerHeight - metadataHeight - titleHeight);

	return (
		<>
			<Box flexDirection="column" height={metadataHeight} overflow="hidden">
				{stackedLines(metadata)}
			</Box>
			<FieldSection
				app={app}
				field="title"
				label="title"
				text={title}
				width={innerWidth}
				height={titleHeight}
			/>
			<FieldSection
				app={app}
				field={promptField}
				label={
					promptField === "review-instructions"
						? "review instructions"
						: promptFieldLabel(node)
				}
				text={prompt}
				width={innerWidth}
				height={promptHeight}
				scroll={app.detailScroll}
				reportScrollLimit
			/>
		</>
	);
}

function VariableDetail({
	app,
	innerWidth,
	innerHeight,
}: {
	app: App;
	innerWidth: number;
	innerHeight: number;
}): React.JSX.Element {
	const variable = app.selectedVariableRef();
	if (variable === undefined) {
		app.setDetailScrollLimit(0);
		return <Text color="gray">no variable selected</Text>;
	}

	const editing = app.editor.mode === "insert";
	const index = (app.selectedVariable ?? 0) + 1;
	const metadata = [
		kv("variable", `${index}/${app.tree.variables.length}`),
		kv("type", variable.kind),
	];
	const name = variableFieldText(app, variable, "variable-name", editing);
	const prompt = variableFieldText(app, variable, "variable-prompt", editing);
	const nameHeight = sectionHeight(name.plain, 5);
	const metadataHeight = Math.min(
		metadata.length,
		Math.max(0, innerHeight - (nameHeight + 3)),
	);
	const promptHeight = Math.max(0, innerHeight - metadataHeight - nameHeight);

	return (
		<>
			<Box flexDirection="column" height={metadataHeight} overflow="hidden">
				{stackedLines(metadata)}
			</Box>
			<FieldSection
				app={app}
				field="variable-name"
				label="variable name"
				text={name}
				width={innerWidth}
				height={nameHeight}
			/>
			<FieldSection
				app={app}
				field="variable-prompt"
				label="variable prompt"
				text={prompt}
				width={innerWidth}
				height={promptHeight}
				scroll={app.detailScroll}
				reportScrollLimit
			/>
		</>
	);
}

interface FieldText {
	plain: string;
	cursor?: number;
}

function fieldText(app: App, node: Node, field: Field, editing: boolean): FieldText {
	if (editing && app.editor.field === field) {
		return {
			plain: app.editor.buffer,
			cursor: app.editor.cursor,
		};
	}

	let plain: string;
	switch (field) {
		case "title":
			plain = node.title ?? "";
			break;
		case "review-instructions":
			plain = node.blockType === "prompt" ? (node.review?.instructions ?? "") : "";
			break;
		case "prompt":
			switch (node.blockType) {
				case "if":
					plain = node.condition ?? "";
					break;
				case "switch":
					plain = node.switchRef ?? "";
					break;
				case "prompt":
				case "goto":
					plain = node.prompt;
					break;
			}
			break;
		case "variable-name":
		case "variable-prompt":
			throw new Error("node detail cannot render variable fields");
	}
	return { plain };
}

function variableFieldText(
	app: App,
	variable: Variable,
	field: Field,
	editing: boolean,
): FieldText {
	if (editing && app.editor.field === field) {
		return {
			plain: app.editor.buffer,
			cursor: app.editor.cursor,
		};
	}

	let plain: string;
	switch (field) {
		case "variable-name":
			plain = variable.name;
			break;
		case "variable-prompt":
			plain = variable.prompt;
			break;
		case "prompt":
		case "title":
		case "review-instructions":
			throw new Error("variable detail cannot render node fields");
	}
	return { plain };
}

function promptFieldLabel(node: Node): string {
	switch (node.blockType) {
		case "if":
			return "condition";
		case "switch":
			return "switch";
		case "prompt":
		case "goto":
			return "prompt";
	}
}

function sectionHeight(text: string, maxHeight: number): number {
	let newlines = 0;
	for (const ch of text) {
		if (ch === "\n") newlines += 1;
	}
	const contentHeight = newlines + 1;
	return Math.min(Math.max(contentHeight + 2, 3), maxHeight);
}

function FieldSection({
	app,
	field,
	label,
	text,
	width,
	height,
	scroll = 0,
	reportScrollLimit = false,
}: {
	app: App;
	field: Field;
	label: string;
	text: FieldText;
	width: number;
	height: number;
	scroll?: number;
	reportScrollLimit?: boolean;
}): React.JSX.Element {
	const active = app.mode === "editor" && app.editor.field === field;
	const contentWidth = Math.max(1, width - 2);
	const visibleHeight = Math.max(0, height - 2);
	const rows = fieldVisualRows(text.plain, contentWidth);
	const limit = Math.max(0, rows.length - visibleHeight);
	if (reportScrollLimit) app.setDetailScrollLimit(limit);
	const offset = Math.min(scroll, limit);
	const visible = rows.slice(offset, offset + visibleHeight);
	return (
		<Pane
			width={width}
			height={height}
			title={` ${label}: `}
			borderColor={active ? "cyan" : "gray"}
			borderBold={active}
		>
			{stackedLines(
				visible.map((row) =>
					text.cursor !== undefined && fieldRowHasCursor(row, text.cursor) ? (
						textRowWithBlockCursor(row, text.cursor)
					) : (
						<Text>{row.text === "" ? " " : row.text}</Text>
					),
				),
			)}
		</Pane>
	);
}

interface FieldVisualRow {
	text: string;
	start: number;
	end: number;
	/** True at a logical line end; wrapped boundaries belong to the next row. */
	lineEnd: boolean;
}

function fieldVisualRows(text: string, width: number): FieldVisualRow[] {
	const effective = Math.max(1, width);
	const rows: FieldVisualRow[] = [];
	let lineStart = 0;
	const logicalLines = text.split("\n");
	for (const [lineIndex, line] of logicalLines.entries()) {
		const chars = [...line];
		if (chars.length === 0) {
			rows.push({ text: "", start: lineStart, end: lineStart, lineEnd: true });
		} else {
			let utf16Offset = 0;
			for (let index = 0; index < chars.length; index += effective) {
				const chunk = chars.slice(index, index + effective).join("");
				const start = lineStart + utf16Offset;
				utf16Offset += chunk.length;
				rows.push({
					text: chunk,
					start,
					end: lineStart + utf16Offset,
					lineEnd: index + effective >= chars.length,
				});
			}
		}
		lineStart += line.length + (lineIndex < logicalLines.length - 1 ? 1 : 0);
	}
	return rows;
}

function fieldRowHasCursor(row: FieldVisualRow, cursor: number): boolean {
	return cursor >= row.start && (cursor < row.end || (row.lineEnd && cursor === row.end));
}

/** One wrapped editor row with a block cursor over the active character. */
function textRowWithBlockCursor(row: FieldVisualRow, cursor: number): React.ReactNode {
	const relative = cursorBoundary(row.text, cursor - row.start);
	const before = row.text.slice(0, relative);
	const rest = row.text.slice(relative);

	let cursorChar: string;
	let after: string;
	if (rest === "") {
		cursorChar = " ";
		after = "";
	} else if (rest.startsWith("\n")) {
		// The cursor sits on a line break: show it as a block at the line's end.
		cursorChar = " ";
		after = rest;
	} else {
		const code = rest.codePointAt(0) as number;
		cursorChar = String.fromCodePoint(code);
		after = rest.slice(cursorChar.length);
	}

	return (
		<Text>
			{before}
			<Text color="black" backgroundColor="cyan" bold>
				{cursorChar}
			</Text>
			{after}
		</Text>
	);
}

function kv(key: string, value: string): React.ReactNode {
	return (
		<Text>
			<Text color="cyan">{key}: </Text>
			{value}
		</Text>
	);
}

// --- variables pane -----------------------------------------------------------

function VariablesPane({ app, rect }: { app: App; rect: Rect }): React.JSX.Element {
	const innerWidth = Math.max(0, rect.width - 2);
	const innerHeight = Math.max(0, rect.height - 2);
	const maxScroll = Math.max(0, app.tree.variables.length - innerHeight);
	const start = Math.min(app.variablesScroll, maxScroll);
	return (
		<Pane width={rect.width} height={rect.height} title=" variables ">
			{app.tree.variables.length === 0 ? (
				<Text color="gray">no variables defined</Text>
			) : (
				stackedLines(
					app.tree.variables.slice(start, start + innerHeight).map((variable, offset) => {
						const index = start + offset;
						const evaluation = app.runView.variables.get(variable.name);
						const [status, statusColor] = variableStatus(evaluation);
						const detail = variableDetail(evaluation, variable.prompt, innerWidth);
						const selected = app.selectedVariable === index;
						const marker = selected ? "▌" : " ";
						const spans = clipSpans(
							[
								[marker, { color: "cyan" }],
								[`%${variable.name}`, { color: "cyan", bold: true, inverse: selected }],
								[`  ${variable.kind}`, { color: "gray" }],
								[`  ${status}`, { color: statusColor }],
								[`  ${detail}`, {}],
							],
							innerWidth,
						);
						return (
							<Text>
								{spans.map(([text, style], i) => (
									<Text
										key={i}
										color={style.color}
										bold={style.bold}
										inverse={style.inverse}
									>
										{text}
									</Text>
								))}
							</Text>
						);
					}),
				)
			)}
		</Pane>
	);
}

function variableStatus(evaluation: VariableEvaluation | undefined): [string, string] {
	switch (evaluation?.status) {
		case "ready":
			return ["ready", "green"];
		case "failed":
			return ["failed", "red"];
		case "evaluating":
			return ["evaluating", "yellow"];
		case "pending":
		case undefined:
			return ["pending", "gray"];
	}
}

function variableDetail(
	evaluation: VariableEvaluation | undefined,
	prompt: string,
	availableWidth: number,
): string {
	let text: string;
	switch (evaluation?.status) {
		case "ready":
			text = evaluation.value !== undefined ? compactValue(evaluation.value) : "null";
			break;
		case "failed":
			text =
				evaluation.error !== undefined ? `error: ${evaluation.error}` : "error: unknown";
			break;
		case "evaluating":
			text = "evaluating";
			break;
		case "pending":
		case undefined: {
			const trimmed = prompt.trim();
			text = trimmed === "" ? "prompt: " : `prompt: ${trimmed}`;
			break;
		}
	}
	return graph.truncateMiddle(text, Math.max(0, availableWidth - 22));
}

function compactValue(value: JsonValue): string {
	if (typeof value === "string") {
		return value;
	}
	return JSON.stringify(value) ?? String(value);
}

// --- runner side ----------------------------------------------------------------

function TranscriptPane({ app, rect }: { app: App; rect: Rect }): React.JSX.Element {
	const innerWidth = Math.max(1, rect.width - 2);
	const innerHeight = Math.max(1, rect.height - 2);

	const rows: Array<{ text: string; kind: LineKind }> = [];
	const selected = app.selected;
	if (selected !== undefined) {
		for (const entry of app.transcript) {
			if (entry.node !== selected) continue;
			for (const line of visualRows(entry.text, innerWidth)) {
				rows.push({ text: line, kind: entry.kind });
			}
		}
	}

	const maxScroll = app.maxTranscriptScrollFor(innerWidth, innerHeight);
	const linesUp = Math.min(app.transcriptScroll, maxScroll);
	const scrollFromTop = maxScroll - linesUp;
	const visible = rows.slice(scrollFromTop, scrollFromTop + innerHeight);

	return (
		<Pane width={rect.width} height={rect.height} title={transcriptTitle(app)}>
			{stackedLines(
				visible.map((row) => (
					<Text color={kindColor(row.kind)}>{row.text === "" ? " " : row.text}</Text>
				)),
			)}
		</Pane>
	);
}

function transcriptTitle(app: App): string {
	const total = app.selectedTranscriptLen();
	if (total === 0) {
		return " output ";
	}
	if (app.transcriptScroll === 0) {
		return " output · live · click to select ";
	}
	return ` output · ${app.transcriptScroll} lines up · click to select `;
}

function kindColor(kind: LineKind): string | undefined {
	switch (kind) {
		case "assistant":
			return undefined;
		case "activity":
			return "gray";
		case "error":
			return "red";
		case "system":
			return "blue";
		case "info":
			return "green";
	}
}

// --- footer + status ------------------------------------------------------------

function Footer({ app, width }: { app: App; width: number }): React.JSX.Element {
	return (
		<Box width={width} height={1}>
			<Text wrap="truncate" color="white" backgroundColor={modeBarBackground(app.mode)}>
				{padLine(footerText(app, width), width)}
			</Text>
		</Box>
	);
}

function StatusLine({ app, width }: { app: App; width: number }): React.JSX.Element {
	const mode = app.mode === "editor" ? "EDITOR" : app.mode === "runner" ? "RUNNER" : "REVIEW";
	const selected = app.selected ?? "-";
	// While a run is active, show its total elapsed and how many nodes are in flight.
	const elapsed = app.runElapsed();
	let runStatus = "";
	if (elapsed !== undefined) {
		let running = 0;
		for (const status of app.runView.statuses.values()) {
			if (status === "running") running += 1;
		}
		runStatus = `  ·  ⏱ ${fmtElapsed(elapsed)} · ${running} running`;
	}
	const text = ` ${mode}  node ${selected}  ·  ${app.status}${runStatus}`;
	return (
		<Box width={width} height={1}>
			<Text wrap="truncate" backgroundColor={modeBarBackground(app.mode)} color="white">
				{padLine(text, width)}
			</Text>
		</Box>
	);
}

// --- modals -----------------------------------------------------------------------

/** A centered modal pane over a cleared screen (Ink has no z-layers). */
function ModalOverlay({
	area,
	percentX,
	percentY,
	title,
	borderColor,
	borderBold,
	children,
}: {
	area: Rect;
	percentX: number;
	percentY: number;
	title: string;
	borderColor?: string;
	borderBold?: boolean;
	children: React.ReactNode;
}): React.JSX.Element {
	const rect = centeredRect(percentX, percentY, area);
	return (
		<Box
			width={area.width}
			height={area.height}
			justifyContent="center"
			alignItems="center"
		>
			<Pane
				width={rect.width}
				height={rect.height}
				title={title}
				borderColor={borderColor}
				borderBold={borderBold}
			>
				{children}
			</Pane>
		</Box>
	);
}

function RestoreModal({ app, area }: { app: App; area: Rect }): React.JSX.Element {
	const summary = app.checkpoint !== undefined ? checkpoint.summary(app.checkpoint) : "none";
	return (
		<ModalOverlay area={area} percentX={56} percentY={28} title=" interrupted ">
			<Text>
				{"The tree run stopped before finishing.\n"}
				{"\n"}
				{"Restore the git checkpoint from before the run?\n"}
				{"Keeping current files merges completed work back into your branch.\n"}
				{"\n"}
				{`checkpoint: ${summary}\n`}
				{"\n"}
				<Text bold>r/y/Enter</Text>
				{" restore · "}
				<Text bold>n/Esc</Text>
				{" keep current files"}
			</Text>
		</ModalOverlay>
	);
}

function QuitConfirmModal({ app, area }: { app: App; area: Rect }): React.JSX.Element {
	let runningNodes = 0;
	for (const status of app.runView.statuses.values()) {
		if (status === "running") runningNodes += 1;
	}
	let evaluatingVariables = 0;
	for (const result of app.runView.variables.values()) {
		if (result.status === "evaluating") evaluatingVariables += 1;
	}
	return (
		<ModalOverlay
			area={area}
			percentX={54}
			percentY={24}
			title=" quit run? "
			borderColor="red"
			borderBold
		>
			<Text>
				{"A run is still in progress.\n"}
				{"Quitting will stop in-flight agents.\n"}
				{"\n"}
				{`running nodes: ${runningNodes} · evaluating variables: ${evaluatingVariables}\n`}
				{"\n"}
				<Text bold>q/y/Enter</Text>
				{" quit · "}
				<Text bold>n/Esc</Text>
				{" cancel"}
			</Text>
		</ModalOverlay>
	);
}

// --- picker overlay -----------------------------------------------------------------

function PickerOverlay({ app, area }: { app: App; area: Rect }): React.JSX.Element {
	const picker = app.editor.picker;
	if (picker === undefined) {
		return <Box />;
	}
	let title: string;
	switch (picker.kind.kind) {
		case "blocker":
			title = ` add blocker: ${picker.query} `;
			break;
		case "remove-blocker":
			title = ` remove blocker: ${picker.query} `;
			break;
		case "variable":
			title = ` complete variable: %${picker.query} `;
			break;
	}
	const innerWidth = Math.max(0, centeredRect(50, 60, area).width - 2);

	const items = picker.matches.map((item, i) => {
		let text: string;
		if (item.kind === "blocker") {
			if (blockerIsAll(item.blocker)) {
				text = "all  run after non-downstream nodes";
			} else {
				const node = app.tree.get(item.blocker);
				const label = node !== undefined ? nodeLabel(node) : "";
				text = `[${item.blocker}] ${label}`;
			}
		} else {
			const variable = app.tree.variables.find((v) => v.name === item.name);
			text =
				variable !== undefined
					? `%${variable.name}  ${variable.kind}  ${variable.prompt.trim()}`
					: `%${item.name}`;
		}
		return <Text inverse={i === picker.index}>{clipText(text, innerWidth)}</Text>;
	});

	return (
		<ModalOverlay area={area} percentX={50} percentY={60} title={title}>
			{items.length === 0 ? <Text>no matches</Text> : stackedLines(items)}
		</ModalOverlay>
	);
}
