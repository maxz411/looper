// Pure character-grid helpers for the graph pane: a virtual canvas of styled
// cells, box/edge drawing, spinner + status glyphs, and text measurement.
// This is the framework-free half of the port of src/tui/render.rs; the React
// components in ../render.tsx blit these cells into <Text> rows.

import type { NodePhase, NodeStatus } from "../../run.ts";
import type { Rect } from "../graph.ts";
import { rectBottom, rectRight } from "../graph.ts";

/** The subset of ratatui `Style` the renderer uses, in Ink prop terms. */
export interface CellStyle {
	color?: string;
	backgroundColor?: string;
	bold?: boolean;
	inverse?: boolean;
	dim?: boolean;
}

export interface Cell {
	char: string;
	style: CellStyle;
}

export const emptyCell = (): Cell => ({ char: " ", style: {} });

export function styleEq(a: CellStyle, b: CellStyle): boolean {
	return (
		a.color === b.color &&
		a.backgroundColor === b.backgroundColor &&
		a.bold === b.bold &&
		a.inverse === b.inverse &&
		a.dim === b.dim
	);
}

/**
 * An off-screen buffer anchored at (0, 0). The whole graph is drawn into it,
 * then the scrolled window is blitted into the pane — clipping partial cards
 * on every edge for free (the ratatui `Buffer` in the Rust renderer).
 */
export class Canvas {
	readonly width: number;
	readonly height: number;
	private cells: Cell[];

	constructor(width: number, height: number) {
		this.width = Math.max(0, width);
		this.height = Math.max(0, height);
		this.cells = Array.from({ length: this.width * this.height }, emptyCell);
	}

	private index(x: number, y: number): number | undefined {
		if (x < 0 || y < 0 || x >= this.width || y >= this.height) return undefined;
		return y * this.width + x;
	}

	get(x: number, y: number): Cell | undefined {
		const i = this.index(x, y);
		return i !== undefined ? this.cells[i] : undefined;
	}

	set(x: number, y: number, char: string, style: CellStyle): void {
		const i = this.index(x, y);
		if (i !== undefined) this.cells[i] = { char, style };
	}

	/** Fill a rect with a character (used to clear a card's area before drawing). */
	fillRect(rect: Rect, char: string, style: CellStyle): void {
		for (let y = rect.y; y < rectBottom(rect); y++) {
			for (let x = rect.x; x < rectRight(rect); x++) {
				this.set(x, y, char, style);
			}
		}
	}

	/**
	 * Write styled spans starting at (x, y), clipped to `maxWidth` columns
	 * (ratatui `Buffer::set_line`). Returns the column after the last cell.
	 */
	writeSpans(x: number, y: number, spans: Array<[string, CellStyle]>, maxWidth: number): number {
		let cx = x;
		const limit = x + Math.max(0, maxWidth);
		for (const [text, style] of spans) {
			for (const char of text) {
				if (cx >= limit) return cx;
				this.set(cx, y, char, style);
				cx += 1;
			}
		}
		return cx;
	}

	/**
	 * The visible window as rows of cells. Reads outside the canvas produce
	 * blank cells, so a window larger than the content stays well-formed.
	 */
	window(sx: number, sy: number, width: number, height: number): Cell[][] {
		const rows: Cell[][] = [];
		for (let vy = 0; vy < height; vy++) {
			const row: Cell[] = [];
			for (let vx = 0; vx < width; vx++) {
				row.push(this.get(sx + vx, sy + vy) ?? emptyCell());
			}
			rows.push(row);
		}
		return rows;
	}
}

/** Draw a single-line border box (ratatui `Borders::ALL`). */
export function drawBox(canvas: Canvas, rect: Rect, style: CellStyle): void {
	if (rect.width < 1 || rect.height < 1) return;
	const right = rectRight(rect) - 1;
	const bottom = rectBottom(rect) - 1;
	for (let x = rect.x + 1; x < right; x++) {
		canvas.set(x, rect.y, "─", style);
		canvas.set(x, bottom, "─", style);
	}
	for (let y = rect.y + 1; y < bottom; y++) {
		canvas.set(rect.x, y, "│", style);
		canvas.set(right, y, "│", style);
	}
	canvas.set(rect.x, rect.y, "┌", style);
	canvas.set(right, rect.y, "┐", style);
	canvas.set(rect.x, bottom, "└", style);
	canvas.set(right, bottom, "┘", style);
}

// --- connectors --------------------------------------------------------------
//
// An edge is an orthogonal route from one node to the next, bending vertically
// at the midpoint between them. Every cell records the directions in which its
// line continues; the glyph is chosen from that set. Because cells accumulate
// directions, overlapping edges turn corners into tees and crosses for free.

const LEFT = 1;
const RIGHT = 2;
const UP = 4;
const DOWN = 8;

type Point = [number, number];

/** Connect the right edge of `from` to the left edge of `to`. */
export function drawEdge(canvas: Canvas, from: Rect, to: Rect): void {
	const x0 = from.x + from.width;
	const x1 = Math.max(0, to.x - 1);
	const y0 = edgeRow(from);
	const y1 = edgeRow(to);
	if (x0 >= x1) return;
	const mid = x0 + Math.floor((x1 - x0) / 2);

	const route = walk([
		[x0, y0],
		[mid, y0],
		[mid, y1],
		[x1, y1],
	]);
	for (let i = 0; i < route.length; i++) {
		const cell = route[i] as Point;
		// The neighbours just past each end are the node edges, so the first and
		// last cells gain a stub pointing back into their node.
		const prev: Point = i === 0 ? [Math.max(0, x0 - 1), y0] : (route[i - 1] as Point);
		const next: Point = route[i + 1] ?? [x1 + 1, y1];
		stamp(canvas, cell, toward(cell, prev) | toward(cell, next));
	}
}

function edgeRow(area: Rect): number {
	return area.y + Math.floor(Math.max(0, area.height - 1) / 2);
}

/** The ordered cells along an axis-aligned polyline, without repeating bends. */
function walk(points: Point[]): Point[] {
	const cells: Point[] = [points[0] as Point];
	for (const target of points.slice(1)) {
		let cur = cells[cells.length - 1] as Point;
		while (cur[0] !== target[0] || cur[1] !== target[1]) {
			cur = step(cur, target);
			cells.push(cur);
		}
	}
	return cells;
}

/** One cell toward `target` along the shared row or column. */
function step([x, y]: Point, [tx, ty]: Point): Point {
	if (x < tx) return [x + 1, y];
	if (x > tx) return [x - 1, y];
	if (y < ty) return [x, y + 1];
	if (y > ty) return [x, y - 1];
	return [x, y];
}

/** The direction bit from `cell` toward an adjacent `neighbour`. */
function toward([x, y]: Point, [nx, ny]: Point): number {
	if (nx < x) return LEFT;
	if (nx > x) return RIGHT;
	if (ny < y) return UP;
	if (ny > y) return DOWN;
	return 0;
}

/** Merge new directions into a cell, upgrading its glyph to include them. */
function stamp(canvas: Canvas, [x, y]: Point, dir: number): void {
	const existing = canvas.get(x, y);
	if (existing === undefined) return;
	const directions = edgeBits(existing.char) | dir;
	canvas.set(x, y, glyph(directions), { color: "gray" });
}

/**
 * The one box-drawing table: each glyph paired with the directions it connects.
 * `edgeBits` and `glyph` are the two directions of a lookup over it.
 */
const GLYPHS: Array<[string, number]> = [
	["─", LEFT | RIGHT],
	["│", UP | DOWN],
	["┌", RIGHT | DOWN],
	["┐", LEFT | DOWN],
	["└", UP | RIGHT],
	["┘", LEFT | UP],
	["┬", LEFT | RIGHT | DOWN],
	["┴", LEFT | RIGHT | UP],
	["├", UP | DOWN | RIGHT],
	["┤", UP | DOWN | LEFT],
	["┼", LEFT | RIGHT | UP | DOWN],
];

export function edgeBits(symbol: string): number {
	const found = GLYPHS.find(([g]) => g === symbol);
	return found !== undefined ? found[1] : 0;
}

export function glyph(directions: number): string {
	const found = GLYPHS.find(([, bits]) => bits === directions);
	return found !== undefined ? found[0] : " ";
}

// --- status glyphs + badges --------------------------------------------------

/** Braille spinner frames cycled while a node is running. */
export const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;

/** The card/list glyph and color for a node status (spinner cycles on `frame`). */
export function statusGlyph(status: NodeStatus, frame: number): [string, string] {
	switch (status) {
		case "pending":
			return ["○", "gray"];
		case "running":
			return [SPINNER[frame % SPINNER.length] as string, "yellow"];
		case "completed":
			return ["●", "green"];
		case "failed":
			return ["✖", "red"];
	}
}

/** The badge color for a non-running node phase (labels come from `phaseLabel`). */
export function phaseColor(phase: NodePhase): string {
	switch (phase) {
		case "planning":
		case "planned":
			return "cyan";
		case "plan-failed":
			return "red";
		case "preparing":
			return "gray";
		case "merging":
			return "magenta";
		case "running":
			return "yellow";
		case "committing":
			return "blue";
	}
}

/** A compact human duration for the live timers: `9s`, `1m05s`, `1h02m`. */
export function fmtElapsed(elapsedMs: number): string {
	const secs = Math.floor(elapsedMs / 1000);
	if (secs < 60) {
		return `${secs}s`;
	}
	if (secs < 3600) {
		return `${Math.floor(secs / 60)}m${String(secs % 60).padStart(2, "0")}s`;
	}
	return `${Math.floor(secs / 3600)}h${String(Math.floor((secs % 3600) / 60)).padStart(2, "0")}m`;
}

// --- text measurement ----------------------------------------------------------

/**
 * Break text into visual rows by hard-wrapping each logical line at `width`
 * characters. Matches the store's `transcriptVisualRows` count exactly, so the
 * transcript scroll math and the drawn rows stay in lockstep.
 */
export function visualRows(text: string, width: number): string[] {
	const effective = Math.max(1, width);
	const rows: string[] = [];
	for (const line of text.split("\n")) {
		const chars = [...line];
		if (chars.length === 0) {
			rows.push("");
			continue;
		}
		for (let i = 0; i < chars.length; i += effective) {
			rows.push(chars.slice(i, i + effective).join(""));
		}
	}
	return rows;
}

/**
 * Clip styled spans to `width` columns (ratatui rows hard-clip at the pane
 * edge; Ink's own truncation would append an ellipsis instead).
 */
export function clipSpans(
	spans: Array<[string, CellStyle]>,
	width: number,
): Array<[string, CellStyle]> {
	const out: Array<[string, CellStyle]> = [];
	let remaining = Math.max(0, width);
	for (const [text, style] of spans) {
		if (remaining <= 0) break;
		const taken = [...text].slice(0, remaining);
		out.push([taken.join(""), style]);
		remaining -= taken.length;
	}
	return out;
}

/** Clip plain text to `width` columns (counting characters, not UTF-16 units). */
export function clipText(text: string, width: number): string {
	return [...text].slice(0, Math.max(0, width)).join("");
}

/** The centered `percentX` x `percentY` sub-rect of `area` (modal placement). */
export function centeredRect(percentX: number, percentY: number, area: Rect): Rect {
	const width = Math.floor((area.width * percentX) / 100);
	const height = Math.floor((area.height * percentY) / 100);
	return {
		x: area.x + Math.floor((area.width - width) / 2),
		y: area.y + Math.floor((area.height - height) / 2),
		width,
		height,
	};
}

/**
 * Clamp a cursor byte-index into `text` to a valid character boundary (never
 * splitting a surrogate pair), mirroring the Rust `cursor_boundary`.
 */
export function cursorBoundary(text: string, cursor: number): number {
	let at = Math.max(0, Math.min(cursor, text.length));
	while (at > 0 && at < text.length && isLowSurrogate(text.charCodeAt(at))) {
		at -= 1;
	}
	return at;
}

function isLowSurrogate(code: number): boolean {
	return code >= 0xdc00 && code <= 0xdfff;
}
