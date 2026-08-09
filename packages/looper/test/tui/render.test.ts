// Tests for the Ink view layer and its canvas/text helpers.

import { describe, expect, test } from "bun:test";
import { renderToString } from "ink";
import React from "react";

import { newNode, Tree } from "../../src/tree.ts";
import {
	Canvas,
	centeredRect,
	clipSpans,
	clipText,
	cursorBoundary,
	drawBox,
	drawEdge,
	edgeBits,
	fmtElapsed,
	glyph,
	SPINNER,
	statusGlyph,
	styleEq,
	visualRows,
} from "../../src/tui/components/canvas.ts";
import { screenLayout } from "../../src/tui/graph.ts";
import { Screen } from "../../src/tui/render.tsx";
import { App } from "../../src/tui/store.ts";
import {
	DASHBOARD_BAR_BACKGROUND,
	modeBarBackground,
} from "../../src/tui/theme.ts";

describe("mode bar colors", () => {
	test("dashboard, editor, runner, and review are visually distinct", () => {
		const colors = [
			DASHBOARD_BAR_BACKGROUND,
			modeBarBackground("editor"),
			modeBarBackground("runner"),
			modeBarBackground("review"),
		];
		expect(new Set(colors).size).toBe(colors.length);
	});
});

describe("node detail agent settings", () => {
	test("shows the effective model, effort, fallbacks, and execution settings", () => {
		const tree = new Tree();
		tree.nodes.push({ ...newNode("1"), agent: "claude", prompt: "ship it" });
		tree.agentConfigs.claude = {
			model: "claude-opus",
			effort: "high",
			fallbackModels: ["claude-sonnet", "claude-haiku"],
		};
		tree.sandbox = "read-only";
		tree.worktrees = false;
		const app = new App(tree, undefined, "codex", false);
		app.setViewport({ x: 0, y: 0, width: 120, height: 40 });

		const output = renderToString(React.createElement(Screen, { app }), { columns: 120 });

		expect(output).toContain("agent: claude");
		expect(output).toContain("model: claude-opus");
		expect(output).toContain("effort: high");
		expect(output).toContain("fast: unsupported");
		expect(output).toContain("fallbacks: claude-sonnet,");
		expect(output).toContain("claude-haiku");
		expect(output).toContain("sandbox: read-only");
		expect(output).toContain("worktrees: off");
	});

	test("makes inherited defaults and unsupported effort explicit", () => {
		const tree = new Tree();
		tree.nodes.push({ ...newNode("1"), prompt: "ship it" });
		const app = new App(tree, undefined, "cursor", false);
		app.setViewport({ x: 0, y: 0, width: 120, height: 40 });

		const output = renderToString(React.createElement(Screen, { app }), { columns: 120 });

		expect(output).toContain("agent: inherit (cursor)");
		expect(output).toContain("model: CLI default");
		expect(output).toContain("effort: unsupported");
		expect(output).toContain("fast: unsupported");
		expect(output).not.toContain("fallbacks:");
	});

	test("shows when effective Codex Fast mode is enabled", () => {
		const tree = new Tree();
		tree.nodes.push({ ...newNode("1"), prompt: "ship it" });
		tree.agentConfigs.codex.fast = true;
		const app = new App(tree, undefined, "codex", false);
		app.setViewport({ x: 0, y: 0, width: 120, height: 40 });

		const output = renderToString(React.createElement(Screen, { app }), { columns: 120 });

		expect(output).toContain("agent: inherit (codex)");
		expect(output).toContain("fast: on");
	});
});

describe("screen layout", () => {
	test("workspace and assistant are the only top-level sections", () => {
		const screen = { x: 3, y: 2, width: 120, height: 30 };
		const areas = screenLayout(screen, 2);

		expect(areas.assistant.x + areas.assistant.width).toBe(screen.x + screen.width);
		expect(areas.workspace.x + areas.workspace.width).toBe(areas.assistant.x);
		expect(areas.graph.x).toBe(areas.workspace.x + 1);
		expect(areas.side.x + areas.side.width).toBe(areas.assistant.x - 1);
		expect(areas.assistant.width).toBeGreaterThan(areas.side.width - 5);
		expect(areas.assistant.height).toBe(areas.workspace.height);
	});

	test("narrow layouts remain inside the viewport", () => {
		const areas = screenLayout({ x: 0, y: 0, width: 12, height: 8 }, 0);
		expect(areas.workspace.width + areas.assistant.width).toBe(12);
		expect(areas.assistant.x + areas.assistant.width).toBe(12);
	});
});

function merged(a: string, b: string): string {
	return glyph(edgeBits(a) | edgeBits(b));
}

describe("edge glyph merging", () => {
	test("shared top branch is t-junction not cross", () => {
		expect(merged("─", "┐")).toBe("┬");
	});

	test("shared bottom branch is t-junction not cross", () => {
		expect(merged("─", "└")).toBe("┴");
	});

	test("crossing lines form a cross", () => {
		expect(merged("─", "│")).toBe("┼");
	});
});

describe("drawEdge", () => {
	test("straight edge between horizontally aligned nodes is a plain line", () => {
		const canvas = new Canvas(20, 5);
		drawEdge(
			canvas,
			{ x: 0, y: 0, width: 5, height: 3 },
			{ x: 9, y: 0, width: 5, height: 3 },
		);
		// from right edge x0=5 to x1=8, along the middle row y=1.
		for (let x = 5; x <= 8; x++) {
			expect(canvas.get(x, 1)?.char).toBe("─");
		}
		expect(canvas.get(4, 1)?.char).toBe(" ");
		expect(canvas.get(9, 1)?.char).toBe(" ");
	});

	test("offset edge bends at the midpoint column", () => {
		const canvas = new Canvas(20, 10);
		drawEdge(
			canvas,
			{ x: 0, y: 0, width: 4, height: 3 },
			{ x: 10, y: 4, width: 4, height: 3 },
		);
		// x0=4, x1=9, y0=1, y1=5, mid=6.
		expect(canvas.get(4, 1)?.char).toBe("─");
		expect(canvas.get(5, 1)?.char).toBe("─");
		expect(canvas.get(6, 1)?.char).toBe("┐");
		expect(canvas.get(6, 2)?.char).toBe("│");
		expect(canvas.get(6, 4)?.char).toBe("│");
		expect(canvas.get(6, 5)?.char).toBe("└");
		expect(canvas.get(7, 5)?.char).toBe("─");
		expect(canvas.get(9, 5)?.char).toBe("─");
	});

	test("overlapping edges upgrade a corner to a tee", () => {
		const canvas = new Canvas(20, 10);
		// Straight edge through (6, 1) plus a bending edge cornering at (6, 1).
		drawEdge(
			canvas,
			{ x: 0, y: 0, width: 4, height: 3 },
			{ x: 10, y: 0, width: 4, height: 3 },
		);
		drawEdge(
			canvas,
			{ x: 0, y: 0, width: 4, height: 3 },
			{ x: 10, y: 4, width: 4, height: 3 },
		);
		expect(canvas.get(6, 1)?.char).toBe("┬");
	});

	test("touching nodes draw no edge", () => {
		const canvas = new Canvas(20, 5);
		drawEdge(
			canvas,
			{ x: 0, y: 0, width: 5, height: 3 },
			{ x: 5, y: 0, width: 5, height: 3 },
		);
		for (let x = 0; x < 20; x++) {
			for (let y = 0; y < 5; y++) {
				expect(canvas.get(x, y)?.char).toBe(" ");
			}
		}
	});
});

describe("Canvas", () => {
	test("writeSpans clips at maxWidth and reports the end column", () => {
		const canvas = new Canvas(10, 1);
		const end = canvas.writeSpans(
			2,
			0,
			[
				["abc", {}],
				["defg", { color: "red" }],
			],
			5,
		);
		expect(end).toBe(7);
		expect(canvas.get(2, 0)?.char).toBe("a");
		expect(canvas.get(6, 0)?.char).toBe("e");
		expect(canvas.get(6, 0)?.style.color).toBe("red");
		expect(canvas.get(7, 0)?.char).toBe(" ");
	});

	test("out-of-bounds writes are ignored", () => {
		const canvas = new Canvas(3, 2);
		canvas.set(5, 5, "x", {});
		canvas.set(-1, 0, "x", {});
		expect(canvas.get(5, 5)).toBeUndefined();
	});

	test("window pads reads outside the canvas with blank cells", () => {
		const canvas = new Canvas(2, 2);
		canvas.set(1, 1, "z", { bold: true });
		const rows = canvas.window(1, 1, 3, 2);
		expect(rows[0]?.[0]?.char).toBe("z");
		expect(rows[0]?.[1]?.char).toBe(" ");
		expect(rows[1]?.[0]?.char).toBe(" ");
	});

	test("drawBox draws a rounded single-line border", () => {
		const canvas = new Canvas(6, 4);
		drawBox(canvas, { x: 0, y: 0, width: 4, height: 3 }, { color: "gray" });
		expect(canvas.get(0, 0)?.char).toBe("╭");
		expect(canvas.get(3, 0)?.char).toBe("╮");
		expect(canvas.get(0, 2)?.char).toBe("╰");
		expect(canvas.get(3, 2)?.char).toBe("╯");
		expect(canvas.get(1, 0)?.char).toBe("─");
		expect(canvas.get(0, 1)?.char).toBe("│");
		expect(canvas.get(1, 1)?.char).toBe(" ");
		expect(canvas.get(0, 0)?.style.color).toBe("gray");
	});
});

describe("statusGlyph", () => {
	test("maps statuses to glyph and color", () => {
		expect(statusGlyph("pending", 0)).toEqual(["○", "gray"]);
		expect(statusGlyph("completed", 0)).toEqual(["●", "green"]);
		expect(statusGlyph("failed", 0)).toEqual(["✖", "red"]);
	});

	test("running cycles the braille spinner by frame", () => {
		expect(statusGlyph("running", 0)).toEqual(["⠋", "yellow"]);
		expect(statusGlyph("running", 3)).toEqual([SPINNER[3] as string, "yellow"]);
		expect(statusGlyph("running", 10)).toEqual(["⠋", "yellow"]);
	});
});

describe("fmtElapsed", () => {
	test("seconds", () => {
		expect(fmtElapsed(9_000)).toBe("9s");
		expect(fmtElapsed(59_999)).toBe("59s");
	});

	test("minutes pad seconds to two digits", () => {
		expect(fmtElapsed(65_000)).toBe("1m05s");
		expect(fmtElapsed(600_000)).toBe("10m00s");
	});

	test("hours pad minutes to two digits", () => {
		expect(fmtElapsed(3_720_000)).toBe("1h02m");
		expect(fmtElapsed(3_600_000)).toBe("1h00m");
	});
});

describe("visualRows", () => {
	test("hard-wraps long lines at the width", () => {
		expect(visualRows("abcdefgh", 3)).toEqual(["abc", "def", "gh"]);
	});

	test("keeps empty lines as one row each", () => {
		expect(visualRows("a\n\nb", 10)).toEqual(["a", "", "b"]);
	});

	test("counts characters, not UTF-16 units", () => {
		expect(visualRows("😀😀😀", 2)).toEqual(["😀😀", "😀"]);
	});

	test("matches the store's transcript row count formula", () => {
		const width = 4;
		for (const text of ["", "abc", "abcd", "abcde", "line one\n\nlong tail here"]) {
			let expected = 0;
			for (const line of text.split("\n")) {
				expected += Math.max(1, Math.ceil([...line].length / width));
			}
			expect(visualRows(text, width).length).toBe(expected);
		}
	});
});

describe("centeredRect", () => {
	test("centers the percentage rect in the area", () => {
		const rect = centeredRect(50, 60, { x: 0, y: 0, width: 100, height: 40 });
		expect(rect).toEqual({ x: 25, y: 8, width: 50, height: 24 });
	});

	test("offsets by the area origin", () => {
		const rect = centeredRect(50, 50, { x: 10, y: 4, width: 20, height: 10 });
		expect(rect).toEqual({ x: 15, y: 6, width: 10, height: 5 });
	});
});

describe("cursorBoundary", () => {
	test("clamps to the text length", () => {
		expect(cursorBoundary("abc", 10)).toBe(3);
		expect(cursorBoundary("abc", -1)).toBe(0);
	});

	test("never splits a surrogate pair", () => {
		// "😀" is two UTF-16 units; an index inside it snaps back to its start.
		expect(cursorBoundary("😀a", 1)).toBe(0);
		expect(cursorBoundary("😀a", 2)).toBe(2);
	});
});

describe("clipSpans / clipText", () => {
	test("clips styled spans at the column budget", () => {
		const spans = clipSpans(
			[
				["ab", { color: "cyan" }],
				["cdef", {}],
			],
			4,
		);
		expect(spans).toEqual([
			["ab", { color: "cyan" }],
			["cd", {}],
		]);
	});

	test("drops spans entirely past the budget", () => {
		const spans = clipSpans(
			[
				["abcd", {}],
				["xyz", { bold: true }],
			],
			4,
		);
		expect(spans).toEqual([["abcd", {}]]);
	});

	test("clipText counts characters, not UTF-16 units", () => {
		expect(clipText("😀😀😀", 2)).toBe("😀😀");
		expect(clipText("abc", 0)).toBe("");
	});
});

describe("styleEq", () => {
	test("compares every style channel", () => {
		expect(styleEq({}, {})).toBe(true);
		expect(styleEq({ color: "red" }, { color: "red" })).toBe(true);
		expect(styleEq({ color: "red" }, { color: "blue" })).toBe(false);
		expect(styleEq({ bold: true }, {})).toBe(false);
		expect(styleEq({ inverse: true }, { inverse: true })).toBe(true);
	});
});
