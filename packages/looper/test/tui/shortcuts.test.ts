// Shortcut surface tests.

import { describe, expect, test } from "bun:test";

import { Tree } from "../../src/tree.ts";
import {
	chordStatusMessage,
	footerBar,
	footerText,
	invalidChordMessage,
} from "../../src/tui/shortcuts.ts";
import { App } from "../../src/tui/store.ts";

const MAX = Number.POSITIVE_INFINITY;

function appWithOneNode(): App {
	const tree = Tree.fromToml(`
[[nodes]]
id = "1"
prompt = "do work"
`);
	return new App(tree, undefined, "codex", false);
}

describe("shortcuts", () => {
	test("normal editor mode lists top-level chords first", () => {
		const app = appWithOneNode();
		const footer = footerBar(app);

		expect(footer.hints.slice(0, 5)).toEqual([
			{ label: "add", keys: "a*", chord: true },
			{ label: "variables", keys: "v*", chord: true },
			{ label: "delete", keys: "d*", chord: true },
			{ label: "run", keys: "r*", chord: true },
			{ label: "review", keys: ".", chord: false },
		]);
		expect(
			footerText(app, MAX).startsWith("add: a*  variables: v*  delete: d*  run: r*  review: ."),
		).toBe(true);
	});

	test("pending add shows add children not top-level add", () => {
		const app = appWithOneNode();
		app.editor.pending = "add";

		const text = footerText(app, MAX);

		expect(text).toContain("child: aa/ac");
		expect(text).toContain("parent: ap");
		expect(text).not.toContain("add: a*");
	});

	test("pending chords show their children", () => {
		const app = appWithOneNode();

		app.editor.pending = "delete";
		expect(footerText(app, MAX)).toContain("children: dc");

		app.editor.pending = "run";
		expect(footerText(app, MAX)).toContain("run here: rh");

		app.editor.pending = "variable";
		expect(footerText(app, MAX)).toContain("select: vj/vk");
	});

	test("grabbed node shows grab footer", () => {
		const app = appWithOneNode();
		app.editor.grabbed = "1";

		const text = footerText(app, MAX);

		expect(text.startsWith("GRAB")).toBe(true);
		expect(text).toContain("move node: arrows/hjkl");
		expect(text).toContain("release: m/Esc");
	});

	test("quit confirmation shows quit footer", () => {
		const app = appWithOneNode();
		app.quitConfirmModal = true;

		const text = footerText(app, MAX);

		expect(text.startsWith("QUIT?")).toBe(true);
		expect(text).toContain("quit: q/y/Enter");
		expect(text).toContain("cancel: n/Esc");
	});

	test("insert mode keeps editing shortcuts", () => {
		const app = appWithOneNode();
		app.editor.mode = "insert";

		const text = footerText(app, MAX);

		expect(text.startsWith("INSERT prompt")).toBe(true);
		expect(text).toContain("field: Tab");
		expect(text).toContain("done: Esc");
	});

	test("picker footer matches picker action", () => {
		const app = appWithOneNode();
		app.editor.picker = {
			kind: { kind: "blocker" },
			query: "",
			matches: [],
			index: 0,
		};
		expect(footerText(app, MAX)).toContain("add: Enter");

		app.editor.picker = {
			kind: { kind: "variable", start: 0 },
			query: "",
			matches: [],
			index: 0,
		};
		expect(footerText(app, MAX)).toContain("complete: Enter");

		app.editor.picker = {
			kind: { kind: "remove-blocker" },
			query: "",
			matches: [],
			index: 0,
		};
		expect(footerText(app, MAX)).toContain("remove: Enter");
	});

	test("context menu advertises pointer and keyboard controls", () => {
		const app = appWithOneNode();
		app.contextMenu = {
			anchor: [4, 3],
			items: ["edit-prompt"],
			index: 0,
			scroll: 0,
		};

		const text = footerText(app, MAX);
		expect(text).toContain("NODE ACTIONS");
		expect(text).toContain("choose: Enter/click");
	});

	test("runner advertises selected-node start and current Fast mode", () => {
		const app = appWithOneNode();
		app.mode = "runner";

		expect(footerText(app, MAX)).toContain("start node: R");
		expect(footerText(app, MAX)).toContain("fast off: F");

		app.tree.agentConfigs.codex.fast = true;
		expect(footerText(app, MAX)).toContain("fast on: F");
	});

	test("chord diagnostics share footer labels", () => {
		expect(chordStatusMessage("add")).toBe(
			"add: child: aa/ac · sibling: as · parent: ap · goto: ag · if: ai · switch: aw · cancel: Esc",
		);
		expect(invalidChordMessage("run", "x")).toContain("run here: rh");
	});

	test("footer truncates to the given width with an ellipsis", () => {
		const app = appWithOneNode();

		const text = footerText(app, 20);

		expect([...text].length).toBeLessThanOrEqual(20);
		expect(text.startsWith("add: a*")).toBe(true);
		expect(text.endsWith(" ...")).toBe(true);
		expect(footerText(app, 0)).toBe("");
	});
});
