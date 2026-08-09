// Shared geometry and text measurement for the graph pane. Rendering, height
// calculation, and scroll math all go through here so the visible cards and
// scroll targets stay aligned.

import type { GraphLayout, Node, NodeId } from "../tree.ts";

export interface Rect {
	x: number;
	y: number;
	width: number;
	height: number;
}

export const emptyRect = (): Rect => ({ x: 0, y: 0, width: 0, height: 0 });

export const rectRight = (rect: Rect): number => rect.x + rect.width;
export const rectBottom = (rect: Rect): number => rect.y + rect.height;

export function rectContains(rect: Rect, x: number, y: number): boolean {
	return x >= rect.x && x < rectRight(rect) && y >= rect.y && y < rectBottom(rect);
}

/** Shrink a rect by a one-cell border on every side. */
export function innerRect(rect: Rect): Rect {
	return {
		x: rect.x + 1,
		y: rect.y + 1,
		width: Math.max(0, rect.width - 2),
		height: Math.max(0, rect.height - 2),
	};
}

const MAX_NODE_WIDTH = 26;
const MIN_NODE_WIDTH = 12;
const COLUMN_GAP = 4;
const ROW_GAP = 1;

/** How many prompt lines a card shows before the last one is middle-truncated. */
export const MAX_PROMPT_LINES = 4;
/** Left indent of the prompt body beneath a title. */
export const PROMPT_INDENT = 2;

/**
 * The screen split shared by rendering and scroll math. Computing it once
 * keeps the drawn regions and the scroll targets from drifting apart.
 */
export interface ScreenAreas {
	/** Outer workspace frame containing both the graph and its inspector. */
	workspace: Rect;
	/** Borderless graph canvas inside the workspace frame. */
	graph: Rect;
	/** Graph card viewport; identical to graph now that the workspace owns the border. */
	graphInner: Rect;
	/** Right-panel top section, used whole for the detail pane in the editor. */
	side: Rect;
	/** Detail header above the transcript in the runner. */
	runnerDetail: Rect;
	/** Transcript pane in the runner. */
	transcript: Rect;
	/** Bottom variable panel. */
	variables: Rect;
	/** Dedicated Pi assistant panel at the extreme right of the screen. */
	assistant: Rect;
	footer: Rect;
	status: Rect;
}

/**
 * Split `area` into the screen's regions. `variableCount` sizes the variable
 * panel exactly as the renderer needs it.
 */
export function screenLayout(area: Rect, variableCount: number): ScreenAreas {
	const mainHeight = Math.max(3, area.height - 2);
	const main: Rect = { x: area.x, y: area.y, width: area.width, height: mainHeight };
	const footer: Rect = { x: area.x, y: area.y + mainHeight, width: area.width, height: 1 };
	const status: Rect = { x: area.x, y: area.y + mainHeight + 1, width: area.width, height: 1 };

	// Reserve a true third column for the assistant, then retain the established
	// graph/detail proportion in the remaining workspace.
	const assistantWidth =
		main.width < 40
			? Math.floor(main.width / 3)
			: Math.min(
					Math.max(18, Math.floor((main.width * 31) / 100)),
					Math.max(0, main.width - 30),
				);
	const workWidth = Math.max(0, main.width - assistantWidth);
	const workspace: Rect = { x: main.x, y: main.y, width: workWidth, height: main.height };
	const workInner = innerRect(workspace);
	const graphWidth = Math.floor((workInner.width * 58) / 100);
	const graph: Rect = {
		x: workInner.x,
		y: workInner.y,
		width: graphWidth,
		height: workInner.height,
	};
	const side: Rect = {
		x: workInner.x + graphWidth,
		y: workInner.y,
		width: workInner.width - graphWidth,
		height: workInner.height,
	};
	const assistant: Rect = {
		x: main.x + workWidth,
		y: main.y,
		width: assistantWidth,
		height: main.height,
	};

	const bottom = variablePanelHeight(variableCount, side);
	const sideTop: Rect = { ...side, height: Math.max(8, side.height - bottom) };
	const variables: Rect = {
		x: side.x,
		y: sideTop.y + sideTop.height,
		width: side.width,
		height: Math.max(0, side.height - sideTop.height),
	};

	// The runner splits the side panel into a fixed detail header and a transcript;
	// the editor uses the whole `side` for the detail.
	const runnerDetail: Rect = { ...sideTop, height: Math.min(15, sideTop.height) };
	const transcript: Rect = {
		x: sideTop.x,
		y: sideTop.y + runnerDetail.height,
		width: sideTop.width,
		height: Math.max(3, sideTop.height - runnerDetail.height),
	};

	return {
		workspace,
		graph,
		graphInner: graph,
		side: sideTop,
		runnerDetail,
		transcript,
		variables,
		assistant,
		footer,
		status,
	};
}

/**
 * Height of the variable panel: enough rows for the variables (clamped) but
 * never so many that the pane above it loses its minimum.
 */
export function variablePanelHeight(variableCount: number, area: Rect): number {
	const desired = variableCount === 0 ? 5 : Math.min(10, Math.max(5, variableCount + 2));
	return Math.min(desired, Math.max(3, area.height - 8));
}

/**
 * Card width chosen so `count` columns fit a viewport when they can, falling
 * back to the fixed bounds (the surplus scrolls) when they cannot.
 */
export function cardWidth(viewportWidth: number, count: number): number {
	if (count === 0) return MIN_NODE_WIDTH;
	const gaps = COLUMN_GAP * Math.max(0, count - 1);
	const available = Math.max(0, viewportWidth - gaps);
	return Math.min(MAX_NODE_WIDTH, Math.max(MIN_NODE_WIDTH, Math.floor(available / count)));
}

/**
 * Lay the cards out on a virtual canvas anchored at `(0, 0)`. The renderer
 * translates these by the scroll offset; nothing is clipped here, so a graph
 * larger than its pane simply produces a larger canvas to scroll across.
 */
export function nodeAreas(
	viewport: Rect,
	layout: GraphLayout,
	nodes: Node[],
	showTitles: boolean,
): Map<NodeId, Rect> {
	const width = cardWidth(viewport.width, layout.cols);
	const step = width + COLUMN_GAP;
	const areas = new Map<NodeId, Rect>();

	for (let col = 0; col < layout.cols; col++) {
		const x = step * col;
		let y = 0;
		const columnNodes: Array<[number, Node]> = [];
		for (const node of nodes) {
			const position = layout.positions.get(node.id);
			if (position !== undefined && position[0] === col) {
				columnNodes.push([position[1], node]);
			}
		}
		columnNodes.sort((a, b) => a[0] - b[0]);

		for (const [, node] of columnNodes) {
			const height = nodeHeight(node, width, showTitles);
			areas.set(node.id, { x, y, width, height });
			y += height + ROW_GAP;
		}
	}

	return areas;
}

/** The virtual canvas size (width, height) spanned by `areas`. */
export function contentSize(areas: Map<NodeId, Rect>): [number, number] {
	let width = 0;
	let height = 0;
	for (const rect of areas.values()) {
		width = Math.max(width, rectRight(rect));
		height = Math.max(height, rectBottom(rect));
	}
	return [width, height];
}

/** Clamp a desired scroll offset so the viewport stays within the content. */
export function clampScroll(
	scroll: [number, number],
	content: [number, number],
	viewport: Rect,
): [number, number] {
	return [
		Math.min(scroll[0], Math.max(0, content[0] - viewport.width)),
		Math.min(scroll[1], Math.max(0, content[1] - viewport.height)),
	];
}

/** Shift `scroll` the minimum amount so `target` is fully visible in `viewport`. */
export function scrollIntoView(
	scroll: [number, number],
	target: Rect,
	viewport: Rect,
): [number, number] {
	let [sx, sy] = scroll;
	if (target.x < sx) {
		sx = target.x;
	} else if (rectRight(target) > sx + viewport.width) {
		sx = Math.max(0, rectRight(target) - viewport.width);
	}
	if (target.y < sy) {
		sy = target.y;
	} else if (rectBottom(target) > sy + viewport.height) {
		sy = Math.max(0, rectBottom(target) - viewport.height);
	}
	return [sx, sy];
}

/**
 * Header + meta are always one line each; the outer box adds top/bottom rows.
 * A titled card also shows its wrapped prompt inside the box.
 */
function nodeHeight(node: Node, width: number, showTitles: boolean): number {
	const innerWidth = Math.max(0, width - 2);
	const body = hasTitle(node, showTitles)
		? wrapPrompt(node.prompt, innerWidth, MAX_PROMPT_LINES).length
		: 0;
	return 4 + body;
}

export function hasTitle(node: Node, showTitles: boolean): boolean {
	return showTitles && node.title !== undefined && node.title.trim() !== "";
}

// --- text measurement ------------------------------------------------------

/**
 * Wrap a prompt to the card width, capping at `maxLines`; the final line is
 * middle-truncated when content overflows so a little tail context survives.
 */
export function wrapPrompt(text: string, cardWidth: number, maxLines: number): string[] {
	const width = Math.max(0, cardWidth - PROMPT_INDENT);
	if (width === 0 || maxLines === 0) return [];

	const lines: string[] = [];
	for (const paragraph of text.split("\n").map((p) => p.trim())) {
		if (paragraph === "") continue;
		wrapLine(paragraph, width, lines);
	}

	if (lines.length <= maxLines) return lines;
	const kept = lines.slice(0, maxLines - 1);
	kept.push(truncateMiddle(lines.slice(maxLines - 1).join(" "), width));
	return kept;
}

/** Greedy word wrap, hard-splitting any word longer than the width. */
function wrapLine(text: string, width: number, out: string[]): void {
	let line = "";
	for (const word of text.split(/\s+/).filter((w) => w !== "")) {
		const wordChars = [...word];
		if (wordChars.length > width) {
			if (line !== "") {
				out.push(line);
				line = "";
			}
			for (let i = 0; i < wordChars.length; i += width) {
				out.push(wordChars.slice(i, i + width).join(""));
			}
			continue;
		}
		const fits = line === "" || [...line].length + 1 + wordChars.length <= width;
		if (fits) {
			line = line === "" ? word : `${line} ${word}`;
		} else {
			out.push(line);
			line = word;
		}
	}
	if (line !== "") out.push(line);
}

/** Truncate to `max` columns as `head...tail`, keeping a couple of tail chars. */
export function truncateMiddle(text: string, max: number): string {
	const chars = [...text];
	if (chars.length <= max) return text;
	if (max === 0) return "";
	if (max <= 3) return ".".repeat(max);
	if (max <= 5) return `...${chars.slice(chars.length - (max - 3)).join("")}`;
	return `${chars.slice(0, max - 5).join("")}...${chars.slice(chars.length - 2).join("")}`;
}
