// Review-mode state and input tests. Ink has no mouse or key-release events, so
// repeat cases use plain presses that the handler ignores in the same way.

import { describe, expect, test } from "bun:test";

import {
	alphabeticalOrder,
	reviewFileId,
	reviewOrder,
	type FileDiff,
	type ReviewFile,
	type SideBySideRow,
} from "../../src/review/index.ts";
import { Tree } from "../../src/tree.ts";
import type { Key } from "../../src/tui/keys.ts";
import {
	clipText,
	countChanges,
	currentFilesFingerprint,
	diffLineSpans,
	diffPageLen,
	maxDiffScroll,
	maxDiffXScroll,
	onEvent,
	onKey,
	onMouseWheel,
	ok,
	err,
	resolveRowFace,
	reviewScreenLayout,
	reviewState,
	selectedIndex,
	scrollDiffX,
	visibleDiffRows,
} from "../../src/tui/review/index.ts";
import { App } from "../../src/tui/store.ts";

function key(name: string, char?: string): Key {
	return {
		name,
		char: char ?? (name.length === 1 ? name : undefined),
		ctrl: false,
		shift: false,
		meta: false,
	};
}

function appInReview(): App {
	const app = new App(new Tree(), undefined, "codex", false);
	app.mode = "review";
	reviewState(app).files = { kind: "ready", value: [] };
	return app;
}

function setReviewFiles(app: App, files: ReviewFile[]): void {
	const state = reviewState(app);
	const order = alphabeticalOrder(files);
	state.selected = order[0];
	state.order = reviewOrder("alphabetical", order);
	state.files = { kind: "ready", value: files };
}

function reviewFile(path: string): ReviewFile {
	return { path, oldPath: undefined, status: "modified" };
}

function sideRow(kind: SideBySideRow["kind"]): SideBySideRow {
	return { oldLine: 1, newLine: 1, oldText: "x", newText: "x", kind };
}

function textDiff(file: ReviewFile, rowCount: number): FileDiff {
	return {
		file,
		scope: "head-to-working-tree",
		kind: {
			kind: "text",
			rows: Array.from(
				{ length: rowCount },
				(_, index): SideBySideRow => ({
					oldLine: index + 1,
					newLine: index + 1,
					oldText: `old line ${index}`,
					newText: `new line ${index}`,
					kind: "modified",
				}),
			),
			notice: undefined,
		},
	};
}

describe("tui review", () => {
	test("clip_text applies horizontal scroll", () => {
		expect(clipText("abcdef", 3, 0)).toBe("abc");
		expect(clipText("abcdef", 3, 2)).toBe("cde");
	});

	test("review state starts with default agent and files panel", () => {
		const app = new App(new Tree(), undefined, "claude", false);
		const state = reviewState(app);

		expect(state.scope).toBe("head-to-working-tree");
		expect(state.chat.agent).toBe("claude");
		expect(state.rightPanel).toBe("files");
	});

	test("tab toggles review right panel", () => {
		const app = appInReview();

		onKey(app, key("tab"));
		expect(reviewState(app).rightPanel).toBe("chat");
		expect(app.status).toBe("review right pane: chat");

		onKey(app, key("tab"));
		expect(reviewState(app).rightPanel).toBe("files");
		expect(app.status).toBe("review right pane: file tree");
	});

	test("chat entry switches review right panel to chat", () => {
		const app = appInReview();

		onKey(app, key("enter"));

		expect(reviewState(app).rightPanel).toBe("chat");
		expect(reviewState(app).chat.input).toBeDefined();
	});

	test("search entry switches review right panel to files", () => {
		const app = appInReview();
		reviewState(app).rightPanel = "chat";

		onKey(app, key("/"));

		expect(reviewState(app).rightPanel).toBe("files");
		expect(reviewState(app).search.mode).toBe("input");
	});

	test("g cycles review chat agent like editor agent shortcut", () => {
		const app = appInReview();

		onKey(app, key("g"));

		expect(reviewState(app).chat.agent).toBe("cursor");
		expect(reviewState(app).rightPanel).toBe("chat");
		expect(app.status).toContain("cursor");
	});

	test("space press opens quick search in review", () => {
		const app = appInReview();

		onKey(app, key("space", " "));

		expect(reviewState(app).quickSearch).toBeDefined();
	});

	test("space repeat does not add to quick search query", () => {
		const app = appInReview();

		onKey(app, key("space", " "));
		onKey(app, key("space", " "));

		expect(reviewState(app).quickSearch?.query).toBe("");
	});

	test("chat input keeps space as text", () => {
		const app = appInReview();
		reviewState(app).chat.input = "";

		onKey(app, key("space", " "));

		expect(reviewState(app).quickSearch).toBeUndefined();
		expect(reviewState(app).chat.input).toBe(" ");
	});

	test("pin chord assigns selected file to slot", () => {
		const app = appInReview();
		const files = [reviewFile("src/first.rs"), reviewFile("src/second.rs")];
		const first = files[0] as ReviewFile;
		const firstId = reviewFileId(first);
		setReviewFiles(app, files);

		onKey(app, key("p"));
		onKey(app, key("1"));

		expect(reviewState(app).pending).toBeUndefined();
		expect(reviewState(app).quickAccess.slotFor(firstId)).toBe(1);
		expect(app.status).toBe("quick access slot 1: pinned M src/first.rs");
	});

	test("bare digit jumps to pinned slot", () => {
		const app = appInReview();
		const files = [reviewFile("src/first.rs"), reviewFile("src/second.rs")];
		const firstId = reviewFileId(files[0] as ReviewFile);
		const secondId = reviewFileId(files[1] as ReviewFile);
		setReviewFiles(app, files);
		reviewState(app).selected = secondId;
		reviewState(app).diffs.set("src/first.rs", { kind: "loading" });
		reviewState(app).quickAccess.pin(1, firstId);

		onKey(app, key("1"));

		expect(reviewState(app).selected?.equals(firstId)).toBe(true);
		expect(app.status).toBe("quick access slot 1: selected M src/first.rs");
	});

	test("bare digit reports empty slot", () => {
		const app = appInReview();
		setReviewFiles(app, [reviewFile("src/first.rs")]);

		onKey(app, key("1"));

		expect(app.status).toBe("quick access slot 1 is empty");
	});

	test("invalid pin chord clears pending", () => {
		const app = appInReview();

		onKey(app, key("p"));
		onKey(app, key("x"));

		expect(reviewState(app).pending).toBeUndefined();
		expect(app.status).toBe("invalid pin chord px; use p1..p9 or Esc");
	});

	test("digit inside chat input is text, not jump", () => {
		const app = appInReview();
		const first = reviewFile("src/first.rs");
		const firstId = reviewFileId(first);
		setReviewFiles(app, [first]);
		reviewState(app).chat.input = "";

		onKey(app, key("1"));

		expect(reviewState(app).chat.input).toBe("1");
		expect(reviewState(app).selected?.equals(firstId)).toBe(true);
	});

	test("digit inside quick search is query text, not jump", () => {
		const app = appInReview();
		reviewState(app).files = { kind: "loading" };

		onKey(app, key("space", " "));
		onKey(app, key("1"));

		expect(reviewState(app).quickSearch?.query).toBe("1");
	});

	test("mode chord m2 applies alphabetical order and keeps selection", () => {
		const app = appInReview();
		const zed = reviewFile("z.rs");
		const alpha = reviewFile("a.rs");
		const zedId = reviewFileId(zed);
		const alphaId = reviewFileId(alpha);
		setReviewFiles(app, [zed, alpha]);
		reviewState(app).order = reviewOrder("smart", [zedId, alphaId]);
		reviewState(app).selected = zedId;
		reviewState(app).diffs.set(zed.path, { kind: "loading" });

		onKey(app, key("m"));
		onKey(app, key("2"));

		const state = reviewState(app);
		expect(state.pending).toBeUndefined();
		expect(state.order.mode).toBe("alphabetical");
		expect(state.order.fileIds.map((id) => id.toString())).toEqual([
			alphaId.toString(),
			zedId.toString(),
		]);
		expect(state.selected?.equals(zedId)).toBe(true);
	});

	test("pending mode digit wins over quick access jump", () => {
		const app = appInReview();
		const zed = reviewFile("z.rs");
		const alpha = reviewFile("a.rs");
		const zedId = reviewFileId(zed);
		const alphaId = reviewFileId(alpha);
		setReviewFiles(app, [zed, alpha]);
		reviewState(app).order = reviewOrder("smart", [zedId, alphaId]);
		reviewState(app).selected = zedId;
		reviewState(app).diffs.set(zed.path, { kind: "loading" });
		reviewState(app).quickAccess.pin(2, alphaId);

		onKey(app, key("m"));
		onKey(app, key("2"));

		expect(reviewState(app).order.mode).toBe("alphabetical");
		expect(reviewState(app).selected?.equals(zedId)).toBe(true);
	});

	test("ordering loaded keeps selected file when present", () => {
		const app = appInReview();
		const first = reviewFile("first.rs");
		const second = reviewFile("second.rs");
		const firstId = reviewFileId(first);
		const secondId = reviewFileId(second);
		setReviewFiles(app, [first, second]);
		reviewState(app).selected = secondId;
		reviewState(app).diffs.set(second.path, { kind: "loading" });
		const fingerprint = currentFilesFingerprint(app);
		if (fingerprint === undefined) throw new Error("fingerprint");
		reviewState(app).orderingRequest = { requestId: 7, mode: "smart", fingerprint };

		onEvent(app, {
			kind: "ordering-loaded",
			requestId: 7,
			mode: "smart",
			fingerprint,
			result: ok([secondId, firstId]),
		});

		expect(reviewState(app).order.mode).toBe("smart");
		expect(reviewState(app).selected?.equals(secondId)).toBe(true);
		expect(app.status).toBe("ordering: smart");
	});

	test("ai ordering failure keeps previous order", () => {
		const app = appInReview();
		const first = reviewFile("first.rs");
		setReviewFiles(app, [first]);
		const previousMode = reviewState(app).order.mode;
		const previousIds = reviewState(app).order.fileIds.map((id) => id.toString());
		const fingerprint = currentFilesFingerprint(app);
		if (fingerprint === undefined) throw new Error("fingerprint");
		reviewState(app).orderingRequest = { requestId: 3, mode: "ai", fingerprint };

		onEvent(app, {
			kind: "ordering-loaded",
			requestId: 3,
			mode: "ai",
			fingerprint,
			result: err("duplicate file id M first.rs in structured response"),
		});

		expect(reviewState(app).order.mode).toBe(previousMode);
		expect(reviewState(app).order.fileIds.map((id) => id.toString())).toEqual(previousIds);
		expect(app.status).toContain("AI ordering failed");
		expect(app.status).toContain("press m3 to try again");
	});

	test("modified row reads as removed then added", () => {
		expect(resolveRowFace("modified", true)).toBe("removed");
		expect(resolveRowFace("modified", false)).toBe("added");
	});

	test("pure add/remove show filler on the empty side", () => {
		expect(resolveRowFace("added", true)).toBe("filler");
		expect(resolveRowFace("added", false)).toBe("added");
		expect(resolveRowFace("removed", false)).toBe("filler");
		expect(resolveRowFace("removed", true)).toBe("removed");
	});

	test("count_changes tallies each kind", () => {
		const rows = [
			sideRow("context"),
			sideRow("added"),
			sideRow("added"),
			sideRow("removed"),
			sideRow("modified"),
		];

		expect(countChanges(rows)).toEqual([2, 1, 1]);
	});

	test("diff line carries change sign and fills pane width", () => {
		const added = diffLineSpans(3, "hi", "added", false, 20, 0);
		const signs = added.map((span) => span.text).join("");
		expect(signs).toContain("+");

		// The filler side of an add is one full-width blank span, so the absent
		// line reads as empty rather than as a stray gutter.
		const filler = diffLineSpans(undefined, "", "added", true, 20, 0);
		expect(filler).toHaveLength(1);
		expect([...(filler[0]?.text ?? "")]).toHaveLength(20);
	});

	test("max diff scroll leaves full viewport at bottom", () => {
		const app = appInReview();
		app.setViewport({ x: 0, y: 0, width: 100, height: 40 });
		const file = reviewFile("src/long.rs");
		setReviewFiles(app, [file]);
		reviewState(app).diffs.set(file.path, { kind: "ready", value: textDiff(file, 40) });

		expect(maxDiffScroll(app)).toBe(Math.max(0, 40 - visibleDiffRows(app)));
	});

	test("page down scrolls by visible diff page", () => {
		const app = appInReview();
		app.setViewport({ x: 0, y: 0, width: 100, height: 40 });
		const file = reviewFile("src/long.rs");
		setReviewFiles(app, [file]);
		reviewState(app).diffs.set(file.path, { kind: "ready", value: textDiff(file, 80) });

		onKey(app, key("pagedown"));

		expect(reviewState(app).diffScroll).toBe(diffPageLen(app));
	});

	test("wheel input scrolls the diff and file list under the pointer", () => {
		const app = appInReview();
		app.setViewport({ x: 0, y: 0, width: 120, height: 40 });
		const files = Array.from({ length: 8 }, (_, index) => reviewFile(`src/${index}.ts`));
		setReviewFiles(app, files);
		const selected = files[0] as ReviewFile;
		reviewState(app).selected = reviewFileId(selected);
		for (const file of files) {
			reviewState(app).diffs.set(file.path, { kind: "ready", value: textDiff(file, 100) });
		}
		const layout = reviewScreenLayout(app.viewport());

		onMouseWheel(app, 1, layout.main.x + 1, layout.main.y + 1, false);
		expect(reviewState(app).diffScroll).toBe(3);
		onMouseWheel(app, 1, layout.right.x + 1, layout.right.y + 1, false);
		expect(selectedIndex(app)).toBe(3);
	});

	test("horizontal diff scroll clamps to longest visible line", () => {
		const app = appInReview();
		app.setViewport({ x: 0, y: 0, width: 100, height: 40 });
		const file = reviewFile("src/long.rs");
		setReviewFiles(app, [file]);
		const diff = textDiff(file, 1);
		if (diff.kind.kind === "text" && diff.kind.rows[0] !== undefined) {
			diff.kind.rows[0].newText = "x".repeat(120);
		}
		reviewState(app).diffs.set(file.path, { kind: "ready", value: diff });

		scrollDiffX(app, 10_000);

		expect(reviewState(app).diffXScroll).toBe(maxDiffXScroll(app));
	});
});
