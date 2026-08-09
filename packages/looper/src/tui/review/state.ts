// Review-mode TUI state.
// Key/event handling lives in index.ts and rendering in render.tsx; this module
// holds the data shapes plus the pure state-derived helpers they share.

import type { AgentEvent, SessionId } from "../../agent/types.ts";
import {
	filesFingerprint,
	filesInOrder,
	QuickAccessSlots,
	reviewFileId,
	reviewOrder,
	type FileDiff,
	type ReviewChatMessage,
	type ReviewFile,
	type ReviewFileId,
	type ReviewOrder,
	type ReviewOrderMode,
	type ReviewScope,
	type ReviewSearchResult,
	type RgMatch,
} from "../../review/index.ts";
import type { AgentKind } from "../../tree.ts";
import type { App } from "../store.ts";
import type { QuickSearchState } from "./quick-search.ts";

/** A result value carried inside review events. */
export type Result<T> = { ok: true; value: T } | { ok: false; error: string };

export const ok = <T>(value: T): Result<T> => ({ ok: true, value });
export const err = <T>(error: string): Result<T> => ({ ok: false, error });

export type LoadState<T> =
	| { kind: "idle" }
	| { kind: "loading" }
	| { kind: "ready"; value: T }
	| { kind: "failed"; error: string };

export type ReviewRightPanel = "files" | "chat";

export function toggleRightPanelValue(panel: ReviewRightPanel): ReviewRightPanel {
	switch (panel) {
		case "files":
			return "chat";
		case "chat":
			return "files";
	}
}

export function rightPanelLabel(panel: ReviewRightPanel): string {
	switch (panel) {
		case "files":
			return "file tree";
		case "chat":
			return "chat";
	}
}

export type SearchMode = "idle" | "input" | "results";

export type ReviewPendingCommand = "pin" | "mode";

export interface OrderingRequest {
	requestId: number;
	mode: ReviewOrderMode;
	fingerprint: string;
}

export interface SearchState {
	mode: SearchMode;
	query: string;
	results: LoadState<RgMatch[]>;
	selected: number;
}

export const defaultSearchState = (): SearchState => ({
	mode: "idle",
	query: "",
	results: { kind: "idle" },
	selected: 0,
});

export class ReviewChatState {
	agent: AgentKind;
	input: string | undefined;
	messages: ReviewChatMessage[] = [];
	session: SessionId | undefined;
	running = false;
	/** Visual rows up from the newest review-chat output. */
	scroll = 0;

	constructor(agent: AgentKind) {
		this.agent = agent;
	}
}

export class ReviewState {
	scope: ReviewScope = "head-to-working-tree";
	files: LoadState<ReviewFile[]> = { kind: "idle" };
	order: ReviewOrder = reviewOrder("smart", []);
	selected: ReviewFileId | undefined;
	diffs = new Map<string, LoadState<FileDiff>>();
	diffScroll = 0;
	diffXScroll = 0;
	rightPanel: ReviewRightPanel = "files";
	search: SearchState = defaultSearchState();
	quickSearch: QuickSearchState | undefined;
	nextQuickSearchRequest = 0;
	quickAccess = new QuickAccessSlots();
	pending: ReviewPendingCommand | undefined;
	orderingRequest: OrderingRequest | undefined;
	nextOrderRequest = 0;
	chat: ReviewChatState;

	constructor(defaultAgent: AgentKind) {
		this.chat = new ReviewChatState(defaultAgent);
	}
}

export type ReviewEvent =
	| { kind: "files-loaded"; result: Result<ReviewFile[]> }
	| { kind: "diff-loaded"; path: string; result: Result<FileDiff> }
	| { kind: "search-loaded"; query: string; result: Result<RgMatch[]> }
	| {
			kind: "quick-search-loaded";
			requestId: number;
			query: string;
			result: Result<ReviewSearchResult[]>;
	  }
	| {
			kind: "ordering-loaded";
			requestId: number;
			mode: ReviewOrderMode;
			fingerprint: string;
			result: Result<ReviewFileId[]>;
	  }
	| { kind: "chat-agent"; event: AgentEvent }
	| { kind: "chat-finished"; result: Result<ReviewChatFinished> };

export interface ReviewChatFinished {
	sessionId: SessionId | undefined;
	finalMessage: string;
	failed: boolean;
}

/**
 * The review state lives on `app.review` (typed `unknown` in the store).
 * Lazily initialize it on first access; the store never touches its shape.
 */
export function reviewState(app: App): ReviewState {
	const existing = app.review;
	if (existing instanceof ReviewState) {
		return existing;
	}
	const created = new ReviewState(app.defaultAgent);
	app.review = created;
	return created;
}

// --- pure state-derived helpers ---------------------------------------------

export function readyFiles(app: App): ReviewFile[] | undefined {
	const files = reviewState(app).files;
	return files.kind === "ready" ? files.value : undefined;
}

export function orderedFiles(app: App): ReviewFile[] | undefined {
	const files = readyFiles(app);
	return files !== undefined ? filesInOrder(files, reviewState(app).order.fileIds) : undefined;
}

export function selectedFile(app: App): ReviewFile | undefined {
	const selected = reviewState(app).selected;
	if (selected === undefined) return undefined;
	return readyFiles(app)?.find((file) => reviewFileId(file).equals(selected));
}

export function selectedIndex(app: App): number | undefined {
	const selected = reviewState(app).selected;
	if (selected === undefined) return undefined;
	const index = reviewState(app).order.fileIds.findIndex((fileId) => fileId.equals(selected));
	return index >= 0 ? index : undefined;
}

export function fileCount(app: App): number {
	return orderedFiles(app)?.length ?? 0;
}

export function currentFilesFingerprint(app: App): string | undefined {
	const files = readyFiles(app);
	return files !== undefined ? filesFingerprint(files) : undefined;
}
