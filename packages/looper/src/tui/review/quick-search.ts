// Quick file search state for review mode: the port of
// src/tui/review/quick_search.rs.

import type { ReviewFileId, ReviewSearchResult } from "../../review/index.ts";
import type { LoadState, Result } from "./state.ts";

export type QuickSearchAccept =
	| { kind: "select"; fileId: ReviewFileId }
	| { kind: "empty-query" }
	| { kind: "no-results" }
	| { kind: "pending" }
	| { kind: "failed"; error: string };

export class QuickSearchState {
	query = "";
	results: LoadState<ReviewSearchResult[]> = { kind: "idle" };
	selected = 0;
	requestId: number;
	openedByHeldSpace: boolean;

	constructor(requestId: number, openedByHeldSpace: boolean) {
		this.requestId = requestId;
		this.openedByHeldSpace = openedByHeldSpace;
	}

	insertChar(ch: string): void {
		this.query += ch;
		this.selected = 0;
	}

	backspace(): void {
		const chars = [...this.query];
		chars.pop();
		this.query = chars.join("");
		this.selected = 0;
	}

	startRequest(requestId: number): void {
		this.requestId = requestId;
		this.selected = 0;
		this.results = this.query.trim().length === 0 ? { kind: "idle" } : { kind: "loading" };
	}

	/** Apply a search response; stale request ids are ignored and return false. */
	applyResults(requestId: number, result: Result<ReviewSearchResult[]>): boolean {
		if (requestId !== this.requestId) {
			return false;
		}
		this.results = result.ok
			? { kind: "ready", value: result.value }
			: { kind: "failed", error: result.error };
		this.selected = 0;
		return true;
	}

	moveSelection(delta: number): void {
		const count = this.results.kind === "ready" ? this.results.value.length : 0;
		if (count === 0) {
			return;
		}
		this.selected = Math.min(Math.max(this.selected + delta, 0), Math.max(count - 1, 0));
	}

	accept(): QuickSearchAccept {
		if (this.query.trim().length === 0) {
			return { kind: "empty-query" };
		}
		switch (this.results.kind) {
			case "ready": {
				const result = this.results.value[this.selected];
				return result !== undefined
					? { kind: "select", fileId: result.fileId }
					: { kind: "no-results" };
			}
			case "failed":
				return { kind: "failed", error: this.results.error };
			case "loading":
				return { kind: "pending" };
			case "idle":
				return { kind: "no-results" };
		}
	}
}
