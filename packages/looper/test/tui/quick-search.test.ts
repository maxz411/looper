// Port of the unit tests from src/tui/review/quick_search.rs.

import { describe, expect, test } from "bun:test";

import {
	reviewFileId,
	type ReviewFile,
	type ReviewSearchResult,
} from "../../src/review/index.ts";
import { QuickSearchState, err, ok } from "../../src/tui/review/index.ts";

function result(path: string): ReviewSearchResult {
	const file: ReviewFile = { path, oldPath: undefined, status: "modified" };
	return {
		fileId: reviewFileId(file),
		path,
		lineNumber: 1,
		column: 1,
		preview: "match",
		score: 0,
	};
}

describe("tui review quick search", () => {
	test("edits query and resets selection", () => {
		const state = new QuickSearchState(1, true);

		state.insertChar("r");
		state.insertChar("s");
		state.selected = 2;
		state.backspace();

		expect(state.query).toBe("r");
		expect(state.selected).toBe(0);
	});

	test("ignores stale results", () => {
		const state = new QuickSearchState(1, true);
		state.insertChar("r");
		state.startRequest(2);

		const applied = state.applyResults(1, ok([result("old.rs")]));

		expect(applied).toBe(false);
		expect(state.results).toEqual({ kind: "loading" });
	});

	test("moves and accepts selected result", () => {
		const state = new QuickSearchState(1, true);
		state.insertChar("r");
		state.applyResults(1, ok([result("a.rs"), result("b.rs")]));

		state.moveSelection(1);

		const accepted = state.accept();
		expect(accepted.kind).toBe("select");
		if (accepted.kind === "select") {
			const expected = reviewFileId({ path: "b.rs", oldPath: undefined, status: "modified" });
			expect(accepted.fileId.equals(expected)).toBe(true);
		}
	});

	test("empty release does not select", () => {
		const state = new QuickSearchState(1, true);

		expect(state.accept()).toEqual({ kind: "empty-query" });
	});

	test("release without results does not select", () => {
		const state = new QuickSearchState(1, true);
		state.insertChar("x");
		state.applyResults(1, ok([]));

		expect(state.accept()).toEqual({ kind: "no-results" });
	});

	test("failed results surface the error on accept", () => {
		const state = new QuickSearchState(1, true);
		state.insertChar("x");
		state.applyResults(1, err("rg exploded"));

		expect(state.accept()).toEqual({ kind: "failed", error: "rg exploded" });
	});
});
