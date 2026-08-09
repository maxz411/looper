import { describe, expect, spyOn, test } from "bun:test";
import { renderToString } from "ink";
import React from "react";

import { newNode, Tree } from "../../src/tree.ts";
import {
	commitActiveEdit,
	executeAction,
	onKey,
	paste,
} from "../../src/tui/editor.ts";
import { nodeAreas, screenLayout, type Rect } from "../../src/tui/graph.ts";
import type { Key } from "../../src/tui/keys.ts";
import {
	contextMenuArea,
	contextMenuInner,
	isMouseMotion,
	isRightMousePress,
	mouseWheelDelta,
	mouseWheelDirection,
	type TerminalMouseEvent,
} from "../../src/tui/mouse.ts";
import * as review from "../../src/tui/review/index.ts";
import { Screen } from "../../src/tui/render.tsx";
import { App, type EditorAction } from "../../src/tui/store.ts";

const VIEWPORT: Rect = { x: 0, y: 0, width: 120, height: 40 };

function mouse(buttonCode: number, x: number, y: number, pressed = true): TerminalMouseEvent {
	return { buttonCode, x, y, pressed };
}

function key(name: string): Key {
	return { name, char: name.length === 1 ? name : undefined, ctrl: false, shift: false, meta: false };
}

function newApp(tree: Tree): App {
	const app = new App(tree, undefined, "codex", false);
	app.setHandlers({
		editorOnKey: onKey,
		editorPaste: paste,
		editorCommitActiveEdit: commitActiveEdit,
		editorExecuteAction: executeAction,
		reviewOnKey: review.onKey,
		reviewOnPaste: review.onPaste,
		reviewOnMouseWheel: review.onMouseWheel,
	});
	app.setViewport(VIEWPORT);
	return app;
}

function appWithRoot(): App {
	const tree = new Tree();
	tree.nodes.push({ ...newNode("1"), prompt: "first task" });
	return newApp(tree);
}

function visibleCardPoint(app: App, id: string): [number, number] {
	const graphArea = screenLayout(app.viewport(), app.tree.variables.length).graphInner;
	const cards = nodeAreas(graphArea, app.tree.layout(), app.tree.nodes, app.showTitles);
	const card = cards.get(id);
	if (card === undefined) throw new Error(`missing card ${id}`);
	return [
		graphArea.x + card.x - app.graphScroll[0],
		graphArea.y + card.y - app.graphScroll[1],
	];
}

function clickMenuAction(app: App, action: EditorAction): void {
	const menu = app.contextMenu;
	if (menu === undefined) throw new Error("context menu is not open");
	const index = menu.items.indexOf(action);
	if (index < 0) throw new Error(`missing context action ${action}`);
	const inner = contextMenuInner(app.viewport(), menu.anchor, menu.items.length);
	app.onMouse(mouse(0, inner.x, inner.y + index - menu.scroll));
}

describe("terminal mouse helpers", () => {
	test("recognizes secondary clicks, motion, and four-direction wheel input", () => {
		expect(isRightMousePress(mouse(2 | 4 | 16, 3, 4))).toBe(true);
		expect(isRightMousePress(mouse(2 | 32, 3, 4))).toBe(false);
		expect(isMouseMotion(mouse(35, 3, 4))).toBe(true);
		expect(mouseWheelDirection(mouse(64, 3, 4))).toBe(-1);
		expect(mouseWheelDirection(mouse(65, 3, 4))).toBe(1);
		expect(mouseWheelDelta(mouse(66, 3, 4))).toEqual({ dx: -1, dy: 0 });
		expect(mouseWheelDelta(mouse(67, 3, 4))).toEqual({ dx: 1, dy: 0 });
		expect(mouseWheelDirection(mouse(66, 3, 4))).toBeUndefined();
	});

	test("context menus stay inside an offset viewport", () => {
		const screen = { x: 5, y: 7, width: 20, height: 6 };
		expect(contextMenuArea(screen, [100, 100], 15)).toEqual({
			x: 5,
			y: 7,
			width: 20,
			height: 6,
		});
	});
});

describe("editor context menus", () => {
	test("right-clicking a card selects it and exposes every restored node action", () => {
		const app = appWithRoot();
		app.tree.addChild("1");
		app.selected = "1";
		const [x, y] = visibleCardPoint(app, "2");

		app.onMouse(mouse(2, x, y));

		expect(app.selected).toBe("2");
		expect(app.contextMenu?.items).toEqual([
			"edit-title",
			"edit-prompt",
			"edit-review-instructions",
			"add-child",
			"add-sibling",
			"add-parent",
			"add-goto",
			"add-if",
			"add-switch",
			"delete-node",
			"delete-children",
			"add-blocker",
			"remove-blocker",
			"run-here",
			"copy-prompt",
		]);
	});

	test("right-clicking the inspector opens selected-node actions", () => {
		const app = appWithRoot();
		const side = screenLayout(app.viewport(), 0).side;

		app.onMouse(mouse(2, side.x, side.y));

		expect(app.contextMenu?.items).toContain("edit-prompt");
		expect(app.contextMenu?.anchor).toEqual([side.x, side.y]);
	});

	test("the open context menu is painted over the normal screen", () => {
		const app = appWithRoot();
		const [x, y] = visibleCardPoint(app, "1");
		app.onMouse(mouse(2, x, y));

		const output = renderToString(React.createElement(Screen, { app }), { columns: 120 });
		expect(output).toContain("node actions");
		expect(output).toContain("edit title");
		expect(output).toContain("copy prompt");
	});

	test("right-clicking blank graph space offers add root and a click executes it", () => {
		const app = appWithRoot();
		const graphArea = screenLayout(app.viewport(), 0).graphInner;
		const x = graphArea.x + graphArea.width - 1;
		const y = graphArea.y + graphArea.height - 1;
		expect(app.nodeAt(x, y)).toBeUndefined();

		app.onMouse(mouse(2, x, y));
		expect(app.contextMenu?.items).toEqual(["add-root"]);
		clickMenuAction(app, "add-root");

		expect(app.tree.nodes).toHaveLength(2);
		expect(app.selected).toBe("2");
		expect(app.editor.mode).toBe("insert");
	});

	test("menu rows execute structural actions and outside clicks cancel", () => {
		const app = appWithRoot();
		const [x, y] = visibleCardPoint(app, "1");
		app.onMouse(mouse(2, x, y));

		clickMenuAction(app, "add-sibling");
		expect(app.tree.nodes).toHaveLength(2);
		expect(app.tree.get("2")?.blockers).toEqual([]);

		commitActiveEdit(app);
		app.onMouse(mouse(2, x, y));
		app.onMouse(mouse(0, app.viewport().width - 1, 0));
		expect(app.contextMenu).toBeUndefined();
		expect(app.status).toBe("node actions canceled");
	});

	test("motion, wheel, and keyboard all navigate a clamped menu", () => {
		const app = appWithRoot();
		app.setViewport({ x: 0, y: 0, width: 80, height: 10 });
		const [x, y] = visibleCardPoint(app, "1");
		app.onMouse(mouse(2, x, y));
		const menu = app.contextMenu;
		if (menu === undefined) throw new Error("menu did not open");
		const inner = contextMenuInner(app.viewport(), menu.anchor, menu.items.length);

		app.onMouse(mouse(35, inner.x, inner.y + 2));
		expect(app.contextMenu?.index).toBe(2);
		for (let index = 0; index < 12; index++) app.onMouse(mouse(65, inner.x, inner.y));
		expect(app.contextMenu?.scroll).toBeGreaterThan(0);
		app.onKey(key("up"));
		expect(app.contextMenu?.index).toBe(13);
		app.onKey(key("esc"));
		expect(app.contextMenu).toBeUndefined();
	});

	test("context-only review and blocker actions mutate through normal editor paths", () => {
		const app = appWithRoot();
		executeAction(app, "edit-review-instructions");
		app.editor.buffer = "Check behavior and tests.";
		expect(commitActiveEdit(app)).toBe(true);
		expect(app.tree.get("1")?.review).toEqual({
			maxRetries: 2,
			instructions: "Check behavior and tests.",
		});

		app.tree.addRoot();
		app.selected = "2";
		app.tree.addBlocker("2", "1");
		executeAction(app, "remove-blocker");
		expect(app.editor.picker?.kind).toEqual({ kind: "remove-blocker" });
		app.onKey(key("enter"));
		expect(app.tree.get("2")?.blockers).toEqual([]);
	});

	test("copy prompt writes the same OSC 52 clipboard protocol as the Rust app", () => {
		const app = appWithRoot();
		const write = spyOn(process.stdout, "write").mockImplementation(() => true);
		try {
			executeAction(app, "copy-prompt");
			expect(write).toHaveBeenCalledWith("\u001b]52;c;Zmlyc3QgdGFzaw==\u0007");
			expect(app.status).toBe("copied prompt to clipboard");
		} finally {
			write.mockRestore();
		}
	});
});

describe("pane scrolling", () => {
	test("two-finger vertical and horizontal gestures pan the graph", () => {
		const app = appWithRoot();
		let parent = "1";
		for (let index = 0; index < 8; index++) {
			parent = app.tree.addChild(parent) ?? parent;
		}
		for (let index = 0; index < 12; index++) app.tree.addRoot();
		const graphArea = screenLayout(app.viewport(), 0).graphInner;
		const x = graphArea.x + 1;
		const y = graphArea.y + 1;

		app.onMouse(mouse(67, x, y));
		expect(app.graphScroll[0]).toBeGreaterThan(0);
		app.onMouse(mouse(65, x, y));
		expect(app.graphScroll[1]).toBeGreaterThan(0);

		const [right, down] = app.graphScroll;
		app.onMouse(mouse(66, x, y));
		app.onMouse(mouse(64, x, y));
		expect(app.graphScroll[0]).toBeLessThan(right);
		expect(app.graphScroll[1]).toBeLessThan(down);

		app.onMouse(mouse(65 | 4, x, y));
		expect(app.graphScroll[0]).toBeGreaterThan(0);
	});

	test("clicking runner output opens a transcript-only native selection view", () => {
		const app = appWithRoot();
		app.mode = "runner";
		app.transcript = [
			{ node: "1", kind: "system", text: "session abc" },
			{ node: "1", kind: "error", text: "model is not supported" },
		];
		const transcript = screenLayout(app.viewport(), 0).transcript;

		app.onMouse(mouse(0, transcript.x + 1, transcript.y + 1));

		expect(app.selectMode).toBe(true);
		expect(app.selectTarget).toBe("output");
		expect(app.follow).toBe(false);
		expect(app.selectText()).toBe("session abc\nmodel is not supported");
		const output = renderToString(React.createElement(Screen, { app }), {
			columns: VIEWPORT.width,
		});
		expect(output).toContain("model is not supported");
		expect(output).not.toContain("first task");
	});

	test("the wheel follows assistant history, inspector text, variables, and runner output", () => {
		const app = appWithRoot();
		const node = app.selectedNode();
		if (node === undefined || node.blockType !== "prompt") throw new Error("missing prompt node");
		node.prompt = Array.from({ length: 60 }, (_, index) => `prompt line ${index}`).join("\n");
		app.assistant.lines = Array.from({ length: 60 }, (_, index) => ({
			id: index + 1,
			kind: "assistant" as const,
			text: `assistant line ${index}`,
		}));
		for (let index = 0; index < 20; index++) app.tree.addVariable();

		const initial = renderToString(React.createElement(Screen, { app }), {
			columns: VIEWPORT.width,
		});
		expect(initial).toContain("assistant line 59");
		expect(initial).not.toContain("prompt line 10");
		let areas = screenLayout(app.viewport(), app.tree.variables.length);
		app.onMouse(mouse(64, areas.assistant.x + 1, areas.assistant.y + 1));
		expect(app.assistant.scroll).toBeGreaterThan(0);
		const olderAssistant = renderToString(React.createElement(Screen, { app }), {
			columns: VIEWPORT.width,
		});
		expect(olderAssistant).not.toContain("assistant line 59");
		app.onMouse(mouse(65, areas.assistant.x + 1, areas.assistant.y + 1));
		expect(app.assistant.scroll).toBe(0);

		app.onMouse(mouse(65, areas.side.x + 1, areas.side.y + 1));
		expect(app.detailScroll).toBeGreaterThan(0);
		const scrolledDetail = renderToString(React.createElement(Screen, { app }), {
			columns: VIEWPORT.width,
		});
		expect(scrolledDetail).toContain("prompt line 10");
		app.onMouse(mouse(65, areas.variables.x + 1, areas.variables.y + 1));
		expect(app.variablesScroll).toBeGreaterThan(0);

		app.mode = "runner";
		app.transcript = Array.from({ length: 60 }, (_, index) => ({
			node: "1",
			kind: "assistant" as const,
			text: `output line ${index}`,
		}));
		areas = screenLayout(app.viewport(), app.tree.variables.length);
		app.onMouse(mouse(64, areas.transcript.x + 1, areas.transcript.y + 1));
		expect(app.transcriptScroll).toBeGreaterThan(0);
	});

	test("review chat consumes the wheel in its own pane", () => {
		const app = appWithRoot();
		app.mode = "review";
		const state = review.reviewState(app);
		state.rightPanel = "chat";
		state.chat.messages = Array.from({ length: 60 }, (_, index) => ({
			role: "assistant" as const,
			text: `review line ${index}`,
		}));
		const layout = review.reviewScreenLayout(app.viewport());

		app.onMouse(mouse(64, layout.right.x + 1, layout.right.y + 1));
		expect(state.chat.scroll).toBeGreaterThan(0);
		app.onMouse(mouse(65, layout.right.x + 1, layout.right.y + 1));
		expect(state.chat.scroll).toBe(0);
	});
});
