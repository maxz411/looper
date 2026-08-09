// Editor behavior driven through the TypeScript `Key` shape.

import { describe, expect, test } from "bun:test";

import type { Command } from "../../src/run.ts";
import { newNode, Tree } from "../../src/tree.ts";
import { Channel } from "../../src/util/channel.ts";
import {
	commitActiveEdit,
	enterInsert,
	executeAction,
	onKey,
	paste,
} from "../../src/tui/editor.ts";
import type { Key } from "../../src/tui/keys.ts";
import * as review from "../../src/tui/review/index.ts";
import { App } from "../../src/tui/store.ts";

function key(c: string): Key {
	return { name: c, char: c, ctrl: false, shift: false, meta: false };
}

function codeKey(name: string): Key {
	return { name, char: undefined, ctrl: false, shift: false, meta: false };
}

function ctrlKey(c: string): Key {
	return { name: c, char: c, ctrl: true, shift: false, meta: false };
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
	return app;
}

function appWithRoot(): App {
	const tree = new Tree();
	tree.addRoot();
	return newApp(tree);
}

function appWithNode(title: string | undefined, prompt: string): App {
	const tree = new Tree();
	tree.nodes.push({ ...newNode("1"), title, prompt });
	return newApp(tree);
}

/** Attach a fake live-run handle (the store's `run` field is private). */
function attachRun(app: App): Channel<Command> {
	const commands = new Channel<Command>();
	(app as unknown as { run: { commands: Channel<Command> } }).run = { commands };
	return commands;
}

describe("add chords", () => {
	test("a starts add chord without mutating tree", () => {
		const app = appWithRoot();

		onKey(app, key("a"));

		expect(app.tree.nodes.length).toBe(1);
		expect(app.selected).toBe("1");
		expect(app.editor.pending).toBe("add");
		expect(app.editor.mode).toBe("normal");
	});

	test("dot enters review without mutating tree", () => {
		const app = appWithRoot();

		onKey(app, key("."));

		expect(app.tree.nodes.length).toBe(1);
		expect(app.selected).toBe("1");
		expect(app.mode).toBe("review");
		expect(app.editor.pending).toBeUndefined();
		expect(app.editor.mode).toBe("normal");
	});

	test("r starts run chord without mutating tree", () => {
		const app = appWithRoot();

		onKey(app, key("r"));

		expect(app.tree.nodes.length).toBe(1);
		expect(app.selected).toBe("1");
		expect(app.editor.pending).toBe("run");
		expect(app.editor.mode).toBe("normal");
	});

	test("v starts variable chord without mutating tree", () => {
		const app = appWithRoot();

		onKey(app, key("v"));

		expect(app.tree.variables.length).toBe(0);
		expect(app.editor.pending).toBe("variable");
		expect(app.editor.mode).toBe("normal");
	});

	test("m grabs selected node and arrows move it", () => {
		const app = appWithRoot();
		app.tree.addRoot();
		app.selected = "1";

		onKey(app, key("m"));
		onKey(app, codeKey("down"));

		expect(app.editor.grabbed).toBe("1");
		expect(app.selected).toBe("1");
		expect(app.tree.nodes[0]?.id).toBe("2");
		expect(app.tree.nodes[1]?.id).toBe("1");

		onKey(app, key("m"));

		expect(app.editor.grabbed).toBeUndefined();
	});

	test("va adds variable and edits name", () => {
		const app = appWithRoot();

		onKey(app, key("v"));
		onKey(app, key("a"));

		expect(app.tree.variables.length).toBe(1);
		expect(app.tree.variables[0]?.name).toBe("var_1");
		expect(app.tree.variables[0]?.kind).toBe("text");
		expect(app.selectedVariable).toBe(0);
		expect(app.editor.field).toBe("variable-name");
		expect(app.editor.mode).toBe("insert");
	});

	test("invalid variable name stays in insert mode", () => {
		const app = appWithRoot();

		onKey(app, key("v"));
		onKey(app, key("a"));
		app.editor.buffer = "bad-name";
		app.editor.cursor = app.editor.buffer.length;
		onKey(app, codeKey("esc"));

		expect(app.tree.variables[0]?.name).toBe("var_1");
		expect(app.editor.field).toBe("variable-name");
		expect(app.editor.mode).toBe("insert");
		expect(app.status).toContain("invalid variable name");
	});

	test("duplicate variable name stays in insert mode", () => {
		const app = appWithRoot();
		const first = app.tree.addVariable();
		const second = app.tree.addVariable();
		const firstVariable = app.tree.variables[first];
		if (firstVariable === undefined) throw new Error("missing variable");
		firstVariable.name = "shared";
		app.selectedVariable = second;
		app.editor.field = "variable-name";

		enterInsert(app);
		app.editor.buffer = "shared";
		app.editor.cursor = app.editor.buffer.length;
		onKey(app, codeKey("esc"));

		expect(app.tree.variables[second]?.name).toBe("var_2");
		expect(app.editor.field).toBe("variable-name");
		expect(app.editor.mode).toBe("insert");
		expect(app.status).toContain("duplicate variable");
	});

	test("vt cycles selected variable type", () => {
		const app = appWithRoot();
		app.tree.addVariable();
		app.selectedVariable = 0;

		onKey(app, key("v"));
		onKey(app, key("t"));

		expect(app.tree.variables[0]?.kind).toBe("integer");
		expect(app.selectedVariable).toBe(0);
	});

	test("vd deletes selected variable", () => {
		const app = appWithRoot();
		app.tree.addVariable();
		app.selectedVariable = 0;

		onKey(app, key("v"));
		onKey(app, key("d"));

		expect(app.tree.variables.length).toBe(0);
		expect(app.selectedVariable).toBeUndefined();
	});

	test("aa and ac add children", () => {
		for (const second of ["a", "c"]) {
			const app = appWithRoot();

			onKey(app, key("a"));
			onKey(app, key(second));

			expect(app.editor.pending).toBeUndefined();
			expect(app.tree.nodes.length).toBe(2);
			expect(app.selected).toBe("2");
			expect(app.tree.nodes[1]?.blockers).toEqual(["1"]);
			expect(app.editor.mode).toBe("insert");
		}
	});

	test("as adds sibling", () => {
		const app = appWithRoot();

		onKey(app, key("a"));
		onKey(app, key("s"));

		expect(app.tree.nodes.length).toBe(2);
		expect(app.selected).toBe("2");
		expect(app.tree.nodes[1]?.blockers).toEqual([]);
		expect(app.editor.mode).toBe("insert");
	});

	test("ap adds parent", () => {
		const app = appWithRoot();

		onKey(app, key("a"));
		onKey(app, key("p"));

		expect(app.tree.nodes.length).toBe(2);
		expect(app.selected).toBe("2");
		expect(app.tree.nodes[1]?.blockers).toEqual([]);
		expect(app.tree.nodes[0]?.blockers).toEqual(["2"]);
		expect(app.editor.mode).toBe("insert");
	});

	test("ag adds goto child targeting selected node", () => {
		const app = appWithRoot();

		onKey(app, key("a"));
		onKey(app, key("g"));

		const node = app.tree.nodes[1];
		expect(app.editor.pending).toBeUndefined();
		expect(node?.blockType).toBe("goto");
		expect(node?.blockers).toEqual(["1"]);
		expect(node?.gotoTarget).toBe("1");
		expect(app.selected).toBe("2");
		expect(app.editor.mode).toBe("normal");
	});

	test("ai adds if child targeting selected node", () => {
		const app = appWithRoot();

		onKey(app, key("a"));
		onKey(app, key("i"));

		const node = app.tree.nodes[1];
		expect(app.editor.pending).toBeUndefined();
		expect(node?.blockType).toBe("if");
		expect(node?.blockers).toEqual(["1"]);
		expect(node?.condition).toBe("%");
		expect(node?.thenTarget).toBe("1");
		expect(app.selected).toBe("2");
		expect(app.editor.mode).toBe("insert");
	});

	test("aw adds switch child for selected node", () => {
		const app = appWithRoot();

		onKey(app, key("a"));
		onKey(app, key("w"));

		const node = app.tree.nodes[1];
		expect(app.editor.pending).toBeUndefined();
		expect(node?.blockType).toBe("switch");
		expect(node?.blockers).toEqual(["1"]);
		expect(node?.switchRef).toBe("%");
		expect(app.selected).toBe("2");
		expect(app.editor.mode).toBe("insert");
	});
});

describe("insert mode", () => {
	test("tab in insert mode switches between prompt and title", () => {
		const app = appWithNode("Initial title", "Initial prompt");

		enterInsert(app);
		app.editor.buffer = "Updated prompt";
		app.editor.cursor = app.editor.buffer.length;

		onKey(app, codeKey("tab"));
		expect(app.editor.mode).toBe("insert");
		expect(app.editor.field).toBe("title");
		expect(app.editor.buffer).toBe("Initial title");
		expect(app.tree.get("1")?.prompt).toBe("Updated prompt");

		app.editor.buffer = "  Updated title  ";
		app.editor.cursor = app.editor.buffer.length;

		onKey(app, codeKey("tab"));
		const node = app.tree.get("1");
		expect(app.editor.mode).toBe("insert");
		expect(app.editor.field).toBe("prompt");
		expect(app.editor.buffer).toBe("Updated prompt");
		expect(node?.title).toBe("Updated title");
	});

	test("percent opens variable autocomplete and completes reference", () => {
		const app = appWithNode(undefined, "");
		app.tree.variables.push({
			name: "needs_loop",
			kind: "boolean",
			prompt: "Whether the loop should continue.",
		});

		enterInsert(app);
		onKey(app, key("%"));
		onKey(app, key("n"));
		onKey(app, codeKey("enter"));

		expect(app.editor.buffer).toBe("%needs_loop");
		expect(app.editor.picker).toBeUndefined();
	});

	test("paste inserts text verbatim at the cursor", () => {
		const app = appWithNode(undefined, "");

		enterInsert(app);
		paste(app, "line one\n\tline two");

		expect(app.editor.buffer).toBe("line one\n\tline two");
		expect(app.editor.cursor).toBe("line one\n\tline two".length);
	});
});

describe("live-edit guards", () => {
	test("live editor blocks prompt edit for started nodes", () => {
		const app = appWithNode(undefined, "do work");
		attachRun(app);
		app.onRunEvent({ kind: "started", id: "1" });
		app.mode = "editor";

		app.onKey(key("i"));

		expect(app.editor.mode).toBe("normal");
		expect(app.status).toBe("live edit: selected node already started");
	});

	test("live editor can add pending child and sync after commit", () => {
		const app = appWithNode(undefined, "do work");
		const commands = attachRun(app);
		app.onRunEvent({ kind: "started", id: "1" });
		app.mode = "editor";

		app.onKey(key("a"));
		app.onKey(key("a"));
		expect(app.selected).toBe("2");
		expect(app.editor.mode).toBe("insert");
		app.editor.buffer = "new work";
		app.onKey(codeKey("esc"));

		expect(app.tree.nodes.length).toBe(2);
		const command = commands.tryReceive();
		if (command?.kind !== "update-tree") {
			throw new Error(`expected update tree command, got ${JSON.stringify(command)}`);
		}
		expect(command.tree.nodes.length).toBe(2);
		expect(command.tree.get("2")?.prompt).toBe("new work");
	});

	test("live editor blocks parent rewire for started nodes", () => {
		const app = appWithNode(undefined, "do work");
		const commands = attachRun(app);
		app.onRunEvent({ kind: "started", id: "1" });
		app.mode = "editor";

		app.onKey(key("a"));
		app.onKey(key("p"));

		expect(app.tree.nodes.length).toBe(1);
		expect(app.status).toBe("live edit: cannot insert a parent before started node 1");
		expect(commands.tryReceive()).toBeUndefined();
	});
});

describe("runner controls", () => {
	test("R asks the live engine to start the selected node from its current position", () => {
		const app = appWithNode(undefined, "do work");
		const commands = attachRun(app);
		app.mode = "runner";

		app.onKey(key("R"));

		expect(commands.tryReceive()).toEqual({ kind: "start-node", id: "1" });
		expect(app.status).toBe("starting node 1 from current position");
	});

	test("F toggles Fast mode and updates a live runner tree", () => {
		const app = appWithNode(undefined, "do work");
		const commands = attachRun(app);
		app.mode = "runner";

		app.onKey(key("F"));

		expect(app.tree.agentConfigs.codex.fast).toBe(true);
		const command = commands.tryReceive();
		if (command?.kind !== "update-tree") {
			throw new Error(`expected update-tree, got ${JSON.stringify(command)}`);
		}
		expect(command.tree.agentConfigs.codex.fast).toBe(true);
		expect(app.status).toBe("Codex Fast mode on");
	});
});

describe("quit flows", () => {
	test("ctrl+c asks before quitting when work is running", () => {
		const app = appWithNode(undefined, "do work");
		const commands = attachRun(app);
		app.onRunEvent({ kind: "started", id: "1" });

		app.onKey(ctrlKey("c"));

		expect(app.quitConfirmModal).toBe(true);
		expect(app.quit).toBe(false);
		expect(commands.tryReceive()).toBeUndefined();
	});

	test("quit confirmation can cancel or confirm running quit", () => {
		const app = appWithNode(undefined, "do work");
		const commands = attachRun(app);
		app.onRunEvent({ kind: "started", id: "1" });

		app.requestQuit();
		app.onKey(key("n"));

		expect(app.quitConfirmModal).toBe(false);
		expect(app.quit).toBe(false);

		app.requestQuit();
		app.onKey(codeKey("enter"));

		expect(app.quitConfirmModal).toBe(false);
		expect(app.quit).toBe(true);
		expect(commands.tryReceive()).toEqual({ kind: "quit" });
	});

	test("q without running work quits immediately and stops idle run", () => {
		const app = appWithNode(undefined, "do work");
		const commands = attachRun(app);

		app.requestQuit();

		expect(app.quitConfirmModal).toBe(false);
		expect(app.quit).toBe(true);
		expect(commands.tryReceive()).toEqual({ kind: "quit" });
	});
});
