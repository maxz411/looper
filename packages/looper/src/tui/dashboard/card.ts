// Terminal-safe loop card presentation. Literal labels carry the meaning;
// color and Unicode symbols are redundant enhancements.

import type { LoopStatus, LoopSummary } from "../../multi-loop/contracts.ts";

export interface DashboardTerminalCapabilities {
	color: boolean;
	unicode: boolean;
}

export interface LoopStatusVisual {
	color: "white" | "green" | "yellow" | "red" | undefined;
	border: "plain" | "dashed" | "solid";
	symbol: string;
}

export interface RenderedLoopCard {
	lines: readonly string[];
	color: LoopStatusVisual["color"];
	bold: boolean;
}

export function terminalCapabilities(
	environment: Readonly<Record<string, string | undefined>> = process.env,
): DashboardTerminalCapabilities {
	const unicode =
		environment["TERM"] !== "dumb" &&
		environment["LOOPER_ASCII"] !== "1" &&
		environment["LC_ALL"] !== "C" &&
		environment["LANG"] !== "C";
	return { color: environment["NO_COLOR"] === undefined, unicode };
}

export function loopStatusVisual(
	status: LoopStatus,
	capabilities: DashboardTerminalCapabilities,
): LoopStatusVisual {
	const color = capabilities.color ? statusColor(status) : undefined;
	const symbols: Record<LoopStatus, readonly [string, string]> = {
		draft: ["○", "D"],
		running: ["◌", "R"],
		done: ["●", "OK"],
		"needs-user-input": ["◆", "!"],
		error: ["×", "X"],
	};
	return {
		color,
		border: status === "running" ? "dashed" : status === "draft" ? "plain" : "solid",
		symbol: symbols[status][capabilities.unicode ? 0 : 1],
	};
}

export function renderLoopCard(
	loop: LoopSummary,
	width: number,
	selected: boolean,
	capabilities: DashboardTerminalCapabilities,
): RenderedLoopCard {
	const safeWidth = Math.max(1, width);
	const innerWidth = Math.max(0, safeWidth - 2);
	const visual = loopStatusVisual(loop.status, capabilities);
	const border = borderGlyphs(visual.border, capabilities.unicode);
	const progress = `${loop.progress.completed}/${loop.progress.total} complete${
		loop.unresolvedQuestions > 0
			? ` · ${loop.unresolvedQuestions} question${loop.unresolvedQuestions === 1 ? "" : "s"}`
			: ""
	}`;
	const decoratedStatus = `${visual.symbol} ${loop.status}`;
	// On narrow terminals the literal status is more important than its symbol.
	const status = [...decoratedStatus].length <= innerWidth ? decoratedStatus : loop.status;
	const rows = [loop.name, loop.treePath, progress, status].map(sanitizeTerminalText);
	const lines = [
		(selected ? (capabilities.unicode ? "▶" : ">") : border.topLeft) +
			border.horizontal.repeat(innerWidth) +
			border.topRight,
		...rows.map(
			(row) => border.vertical + pad(clip(row, innerWidth), innerWidth) + border.vertical,
		),
		border.bottomLeft + border.horizontal.repeat(innerWidth) + border.bottomRight,
	].map((line) => pad(clip(line, safeWidth), safeWidth));
	return { lines, color: visual.color, bold: selected };
}

/** Prevent titles and paths from injecting line breaks or terminal control sequences. */
export function sanitizeTerminalText(text: string): string {
	return text.replace(/[\u0000-\u001f\u007f-\u009f]/gu, " ");
}

function statusColor(status: LoopStatus): Exclude<LoopStatusVisual["color"], undefined> {
	switch (status) {
		case "draft":
			return "white";
		case "running":
		case "done":
			return "green";
		case "needs-user-input":
			return "yellow";
		case "error":
			return "red";
	}
}

function borderGlyphs(
	style: LoopStatusVisual["border"],
	unicode: boolean,
): {
	topLeft: string;
	topRight: string;
	bottomLeft: string;
	bottomRight: string;
	horizontal: string;
	vertical: string;
} {
	if (!unicode) {
		return {
			topLeft: "+",
			topRight: "+",
			bottomLeft: "+",
			bottomRight: "+",
			horizontal: style === "dashed" ? "." : "-",
			vertical: style === "dashed" ? ":" : "|",
		};
	}
	return {
		topLeft: "╭",
		topRight: "╮",
		bottomLeft: "╰",
		bottomRight: "╯",
		horizontal: style === "dashed" ? "┄" : "─",
		vertical: style === "dashed" ? "┆" : "│",
	};
}

function clip(text: string, width: number): string {
	if (width <= 0) return "";
	const chars = [...text];
	if (chars.length <= width) return text;
	if (width === 1) return chars[0] ?? "";
	return `${chars.slice(0, width - 1).join("")}…`;
}

function pad(text: string, width: number): string {
	return text + " ".repeat(Math.max(0, width - [...text].length));
}
