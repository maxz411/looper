import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import { newNode, Tree } from "../../src/tree.ts";
import {
	createLoopAssistantTools,
	LOOP_TOML_EXAMPLE,
	type LoopAssistantHost,
	type LoopMonitorSnapshot,
} from "../../src/tui/assistant.ts";
import type { Key } from "../../src/tui/keys.ts";
import { isLeftMousePress, parseTerminalMouse } from "../../src/tui/mouse.ts";
import { screenLayout } from "../../src/tui/graph.ts";
import { App } from "../../src/tui/store.ts";

const temporaryDirectories: string[] = [];

afterEach(() => {
	for (const directory of temporaryDirectories.splice(0)) {
		rmSync(directory, { recursive: true, force: true });
	}
});

function temporaryDirectory(): string {
	const directory = mkdtempSync(join(tmpdir(), "looper-assistant-"));
	temporaryDirectories.push(directory);
	return directory;
}

function treeAt(cwd: string, prompt = "first prompt"): Tree {
	const tree = new Tree();
	tree.cwd = cwd;
	tree.nodes.push({ ...newNode("1"), title: "First", prompt });
	return tree;
}

function key(name: string, char: string | undefined = name): Key {
	return { name, char, ctrl: false, shift: false, meta: false };
}

describe("assistant loop files", () => {
	test("the assistant's loop example stays valid", () => {
		const tree = Tree.fromToml(LOOP_TOML_EXAMPLE);
		expect(tree.variables[0]?.kind).toBe("text");
		expect(tree.nodes[0]?.engagement).toEqual({ kind: "auto", thresholdPct: 75 });
	});

	test("an unnamed loop is saved and becomes active on first read", () => {
		const directory = temporaryDirectory();
		const app = new App(treeAt(directory), undefined, "codex", false);

		const snapshot = app.readLoopFile();

		expect(basename(snapshot.path)).toBe("looper.toml");
		expect(app.activeLoopPath()).toBe(snapshot.path);
		expect(existsSync(snapshot.path)).toBe(true);
		expect(readFileSync(snapshot.path, "utf8")).toBe(snapshot.toml);
	});

	test("an unnamed loop avoids replacing an existing looper.toml", () => {
		const directory = temporaryDirectory();
		writeFileSync(join(directory, "looper.toml"), "user file\n");
		const app = new App(treeAt(directory), undefined, "codex", false);

		const snapshot = app.readLoopFile();

		expect(basename(snapshot.path)).toBe("looper-2.toml");
		expect(readFileSync(join(directory, "looper.toml"), "utf8")).toBe("user file\n");
	});

	test("revision-checked writes validate and hot-apply to the open tree", () => {
		const directory = temporaryDirectory();
		const app = new App(treeAt(directory), undefined, "codex", false);
		const before = app.readLoopFile();
		const replacement = treeAt(directory, "updated by pi").toToml();

		const after = app.writeLoopFile(replacement, before.revision);

		expect(app.tree.get("1")?.prompt).toBe("updated by pi");
		expect(readFileSync(after.path, "utf8")).toContain("updated by pi");
		expect(after.revision).not.toBe(before.revision);
		expect(() => app.writeLoopFile(replacement, before.revision)).toThrow("stale loop revision");
	});

	test("external file edits hot reload, while invalid TOML keeps the current tree", () => {
		const directory = temporaryDirectory();
		const path = join(directory, "open.toml");
		const initial = treeAt(directory);
		writeFileSync(path, initial.toToml());
		const app = new App(initial, path, "codex", false);

		writeFileSync(path, treeAt(directory, "external edit").toToml());
		app.pollLoopFile();
		expect(app.tree.get("1")?.prompt).toBe("external edit");

		writeFileSync(path, "[[nodes]\ninvalid");
		app.pollLoopFile();
		expect(app.tree.get("1")?.prompt).toBe("external edit");
		expect(app.status).toContain("hot reload rejected");
	});
});

describe("assistant UI and tools", () => {
	test("A focuses the far-right agent input and Esc returns to the loop", () => {
		const app = new App(treeAt(temporaryDirectory()), undefined, "codex", false);

		app.onKey(key("A"));
		app.onKey(key("h"));
		app.onKey(key("i"));

		expect(app.assistant.focused).toBe(true);
		expect(app.assistant.input).toBe("hi");
		app.onKey(key("esc", undefined));
		expect(app.assistant.focused).toBe(false);
	});

	test("the composer preserves explicit multiline input", () => {
		const app = new App(treeAt(temporaryDirectory()), undefined, "codex", false);
		app.assistant.focus();
		app.assistant.input = "first line";
		app.assistant.onKey({ name: "enter", char: undefined, ctrl: false, shift: true, meta: false });
		app.assistant.onKey(key("s"));
		app.assistant.onKey(key("e"));
		app.assistant.onKey(key("c"));
		app.assistant.onKey(key("o"));
		app.assistant.onKey(key("n"));
		app.assistant.onKey(key("d"));
		expect(app.assistant.input).toBe("first line\nsecond");
	});

	test("tool-only Pi turns do not create empty chat messages", () => {
		const app = new App(treeAt(temporaryDirectory()), undefined, "codex", false);
		const emit = (
			app.assistant as unknown as { onAgentEvent(event: unknown): void }
		).onAgentEvent.bind(app.assistant);
		const initialCount = app.assistant.lines.length;

		emit({ type: "message_start", message: { role: "assistant" } });
		emit({
			type: "message_end",
			message: { role: "assistant", content: [{ type: "toolCall" }] },
		});
		expect(app.assistant.lines.length).toBe(initialCount);

		emit({
			type: "message_update",
			assistantMessageEvent: { type: "text_delta", delta: "visible reply" },
		});
		expect(app.assistant.lines.at(-1)?.text).toBe("visible reply");
	});

	test("clicking the far-right panel focuses its composer and clicking away blurs it", () => {
		const app = new App(treeAt(temporaryDirectory()), undefined, "codex", false);
		const viewport = { x: 0, y: 0, width: 100, height: 30 };
		app.setViewport(viewport);
		const areas = screenLayout(viewport, 0);

		app.onMouseClick(areas.assistant.x + 2, areas.assistant.y + 4);
		app.onKey(key("h"));

		expect(app.assistant.focused).toBe(true);
		expect(app.assistant.input).toBe("h");
		app.onMouseClick(areas.graph.x + 2, areas.graph.y + 2);
		expect(app.assistant.focused).toBe(false);
	});

	test("Pi receives only the scoped loop planning and monitoring tools", async () => {
		const monitor: LoopMonitorSnapshot = {
			cursor: 4,
			active: false,
			mode: "editor",
			status: "ready",
			path: "/repo/loop.toml",
			nodes: [],
			variables: [],
			recentTranscript: [],
		};
		let written: { toml: string; revision: string } | undefined;
		const linted: string[] = [];
		const host: LoopAssistantHost = {
			loopCwd: () => "/repo",
			activeLoopPath: () => monitor.path,
			assistantContext: () => "mode: editor",
			readLoopFile: () => ({ path: monitor.path as string, revision: "abc", toml: "x", summary: "one" }),
			lintLoopFile: async (toml) => {
				linted.push(toml);
				return {
					ok: toml !== "bad",
					errors: toml === "bad" ? ["bad model"] : [],
					warnings: [],
					verified: [],
				};
			},
			writeLoopFile: (toml, revision) => {
				written = { toml, revision };
				return { path: monitor.path as string, revision: "def", toml, summary: "one" };
			},
			loopMonitorSnapshot: () => monitor,
			waitForLoopUpdate: async () => monitor,
			controlLoop: async () => monitor,
			invalidate: () => undefined,
			setStatus: () => undefined,
		};

		const tools = createLoopAssistantTools(host);
		expect(tools.map((tool) => tool.name)).toEqual([
			"read_loop",
			"lint_loop",
			"write_loop",
			"list_files",
			"read_file",
			"search_files",
			"get_loop_status",
			"wait_for_loop_update",
			"control_loop",
		]);
		const lint = tools.find((tool) => tool.name === "lint_loop");
		const write = tools.find((tool) => tool.name === "write_loop");
		await lint?.execute("lint", { toml: "new" }, undefined);
		await write?.execute("call", { toml: "new", expected_revision: "abc" }, undefined);
		expect(linted).toEqual(["new"]);
		expect(written).toEqual({ toml: "new", revision: "abc" });

		await expect(
			write?.execute("bad", { toml: "bad", expected_revision: "abc" }, undefined),
		).rejects.toThrow("loop lint failed");
		expect(written).toEqual({ toml: "new", revision: "abc" });
	});

	test("project tools list, read, and search within cwd while excluding secrets", async () => {
		const directory = temporaryDirectory();
		mkdirSync(join(directory, "src"));
		writeFileSync(join(directory, "src", "example.ts"), "alpha\nneedle here\nomega\n");
		writeFileSync(join(directory, ".env"), "SECRET=hidden\n");
		const app = new App(treeAt(directory), undefined, "codex", false);
		const tools = createLoopAssistantTools(app);
		const execute = async (name: string, params: unknown): Promise<string> => {
			const tool = tools.find((candidate) => candidate.name === name);
			if (tool === undefined) throw new Error(`missing tool ${name}`);
			const result = await tool.execute("call", params, undefined);
			const first = result.content[0];
			return first?.type === "text" ? first.text : "";
		};

		const listed = await execute("list_files", { path: ".", max_depth: 2 });
		expect(listed).toContain("src/example.ts");
		expect(listed).not.toContain(".env");
		expect(await execute("read_file", { path: "src/example.ts", start_line: 2, end_line: 2 })).toContain(
			"2 | needle here",
		);
		expect(await execute("search_files", { query: "needle" })).toContain(
			"src/example.ts:2: needle here",
		);

		const read = tools.find((candidate) => candidate.name === "read_file");
		await expect(read?.execute("call", { path: ".env" }, undefined)).rejects.toThrow("sensitive");
		const list = tools.find((candidate) => candidate.name === "list_files");
		await expect(list?.execute("call", { path: ".." }, undefined)).rejects.toThrow("outside");
	});
});

describe("terminal mouse decoding", () => {
	test("parses one-based SGR coordinates and recognizes modified left clicks", () => {
		const click = parseTerminalMouse("\u001b[<4;73;6M");
		expect(click).toEqual({ buttonCode: 4, x: 72, y: 5, pressed: true });
		expect(click === undefined ? false : isLeftMousePress(click)).toBe(true);
	});

	test("recognizes releases but does not treat them or wheel events as clicks", () => {
		const release = parseTerminalMouse("[<0;73;6m");
		const wheel = parseTerminalMouse("[<64;73;6M");
		expect(release === undefined ? true : isLeftMousePress(release)).toBe(false);
		expect(wheel === undefined ? true : isLeftMousePress(wheel)).toBe(false);
		expect(parseTerminalMouse("plain text")).toBeUndefined();
	});
});
