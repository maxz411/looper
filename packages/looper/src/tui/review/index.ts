// Review mode: key handling, async loads, and event application. Rendering
// lives in render.tsx. Each load is an async function whose completion calls
// `onEvent(app, event)` followed by `app.invalidate()` via `sink`. Mouse
// handling (on_mouse) is dropped — Ink has no mouse events — and with no
// key-release events the hold-Space quick search is accepted with Enter.

import { buildAgent } from "../../agent/index.ts";
import type { AgentEvent, Conversation } from "../../agent/types.ts";
import {
	alphabeticalOrder,
	buildReviewPrompt,
	filesFingerprint,
	loadChangedFiles,
	loadFileDiff,
	QuickAccessError,
	quickAccessSlotFromDigit,
	requestAiOrder,
	reviewFileId,
	reviewOrder,
	reviewOrderModeLabel,
	reviewScopeLabel,
	searchFiles,
	searchReviewFiles,
	smartOrder,
	type QuickAccessSlot,
	type ReviewFileId,
	type ReviewOrderMode,
	type RgMatch,
} from "../../review/index.ts";
import { nextAgentKind } from "../../tree.ts";
import { visualRows } from "../components/canvas.ts";
import { rectContains } from "../graph.ts";
import type { Key } from "../keys.ts";
import type { App } from "../store.ts";
import {
	reviewDiffArea,
	reviewScreenLayout,
	sideBySideRows,
	sideBySideTextWidth,
} from "./layout.ts";
import { QuickSearchState } from "./quick-search.ts";
import {
	currentFilesFingerprint,
	defaultSearchState,
	err,
	fileCount,
	ok,
	orderedFiles,
	readyFiles,
	reviewState,
	rightPanelLabel,
	selectedFile,
	selectedIndex,
	toggleRightPanelValue,
	type ReviewChatFinished,
	type ReviewEvent,
} from "./state.ts";

export {
	clipText,
	countChanges,
	diffLineSpans,
	paneTitleSpans,
	resolveRowFace,
	ReviewScreen,
	rowFaceStyle,
	type RowFace,
	type StyledSpan,
} from "./render.tsx";
export * from "./layout.ts";
export { QuickSearchState, type QuickSearchAccept } from "./quick-search.ts";
export * from "./state.ts";

/** Where async loads report back: apply the event, then wake the renderer. */
const sink = (app: App) => (event: ReviewEvent) => {
	onEvent(app, event);
	app.invalidate();
};

export function enter(app: App): void {
	app.mode = "review";
	app.editor.pending = undefined;
	const state = reviewState(app);
	if (state.files.kind === "idle" || state.files.kind === "failed") {
		reloadFiles(app);
	} else {
		ensureSelectedDiff(app);
	}
}

export function onKey(app: App, key: Key): void {
	const state = reviewState(app);
	if (state.quickSearch !== undefined) {
		quickSearchKey(app, key);
		return;
	}
	if (state.chat.input !== undefined) {
		chatInputKey(app, key);
		return;
	}
	if (state.search.mode === "input") {
		searchInputKey(app, key);
		return;
	}
	if (state.search.mode === "results") {
		searchResultsKey(app, key);
		return;
	}
	if (state.pending !== undefined) {
		pendingReviewKey(app, key);
		return;
	}

	switch (key.name) {
		case "q":
			app.requestQuit();
			break;
		case "esc":
		case "e":
			app.mode = "editor";
			app.setStatus("ready");
			break;
		case "tab":
			toggleRightPanel(app);
			break;
		case "u":
			reloadFiles(app);
			break;
		case "space":
			startQuickSearch(app, true);
			break;
		case "p":
			startPinCommand(app);
			break;
		case "m":
			startModeCommand(app);
			break;
		case "/":
		case "s":
			startSearch(app);
			break;
		case "enter":
			startChatInput(app);
			break;
		case "g":
			cycleChatAgent(app);
			break;
		case "j":
		case "down":
			selectRelativeFile(app, 1);
			break;
		case "k":
		case "up":
			selectRelativeFile(app, -1);
			break;
		case "pagedown":
			scrollDiff(app, diffPageLen(app));
			break;
		case "pageup":
			scrollDiff(app, -diffPageLen(app));
			break;
		case "home":
			state.diffScroll = 0;
			break;
		case "end":
			state.diffScroll = maxDiffScroll(app);
			break;
		case "h":
		case "left":
			scrollDiffX(app, -4);
			break;
		case "l":
		case "right":
			scrollDiffX(app, 4);
			break;
		default: {
			const slot = key.char !== undefined ? quickAccessSlotFromDigit(key.char) : undefined;
			if (slot !== undefined) {
				jumpQuickAccess(app, slot);
			}
			break;
		}
	}
}

export function onPaste(app: App, text: string): void {
	const state = reviewState(app);
	if (state.quickSearch !== undefined) {
		const search = state.quickSearch;
		for (const ch of stripTrailingNewlines(text)) {
			if (!isControlChar(ch)) {
				search.insertChar(ch);
			}
		}
		queueQuickSearch(app);
	} else if (state.chat.input !== undefined) {
		state.chat.input += stripTrailingNewlines(text);
	} else if (state.search.mode === "input") {
		state.search.query += stripTrailingNewlines(text);
	}
}

/** Route wheel input to the review pane beneath the pointer. */
export function onMouseWheel(
	app: App,
	wheel: number,
	x: number,
	y: number,
	horizontal: boolean,
): void {
	const state = reviewState(app);
	const layout = reviewScreenLayout(app.viewport());
	if (rectContains(layout.main, x, y)) {
		if (state.quickSearch !== undefined) {
			moveQuickSearchResult(app, wheel * 3);
		} else if (horizontal) {
			scrollDiffX(app, wheel * 4);
		} else {
			scrollDiff(app, wheel * 3);
		}
		return;
	}
	if (!rectContains(layout.right, x, y)) return;
	if (horizontal) return;
	if (state.rightPanel === "chat") {
		scrollReviewChat(app, wheel * -3);
	} else if (state.search.mode === "results") {
		moveSearchResult(app, wheel * 3);
	} else if (state.search.mode === "idle") {
		selectRelativeFile(app, wheel * 3);
	}
}

export function onEvent(app: App, event: ReviewEvent): void {
	const state = reviewState(app);
	switch (event.kind) {
		case "files-loaded": {
			if (event.result.ok) {
				const files = event.result.value;
				const order = alphabeticalOrder(files);
				state.files = { kind: "ready", value: files };
				state.order = reviewOrder("alphabetical", order);
				selectExistingOrFirst(app);
				state.diffScroll = 0;
				const count = fileCount(app);
				if (count === 0) {
					app.setStatus(`review: no changed files in ${reviewScopeLabel(state.scope)}`);
				} else {
					app.setStatus(`review: loaded ${count} changed file${plural(count)}`);
					ensureSelectedDiff(app);
					startSmartOrder(app);
				}
			} else {
				state.files = { kind: "failed", error: event.result.error };
				state.order = reviewOrder("smart", []);
				state.selected = undefined;
				app.setStatus(`review files failed: ${event.result.error}`);
			}
			break;
		}
		case "diff-loaded": {
			if (event.result.ok) {
				state.diffs.set(event.path, { kind: "ready", value: event.result.value });
			} else {
				state.diffs.set(event.path, { kind: "failed", error: event.result.error });
				app.setStatus(`diff failed for ${event.path}: ${event.result.error}`);
			}
			break;
		}
		case "search-loaded": {
			if (state.search.query !== event.query) {
				return;
			}
			if (event.result.ok) {
				const results = event.result.value;
				state.search.results = { kind: "ready", value: results };
				state.search.selected = 0;
				app.setStatus(
					`rg \`${event.query}\` found ${results.length} match${plural(results.length)} in review files`,
				);
			} else {
				state.search.results = { kind: "failed", error: event.result.error };
				app.setStatus(`rg \`${event.query}\` failed: ${event.result.error}`);
			}
			break;
		}
		case "quick-search-loaded": {
			const applied =
				state.quickSearch !== undefined &&
				state.quickSearch.applyResults(event.requestId, event.result);
			if (!applied) {
				return;
			}
			const results = state.quickSearch?.results;
			if (results?.kind === "ready") {
				app.setStatus(
					`quick search \`${event.query}\` found ${results.value.length} file${plural(results.value.length)}`,
				);
			} else if (results?.kind === "failed") {
				app.setStatus(`quick search \`${event.query}\` failed: ${results.error}`);
			}
			break;
		}
		case "ordering-loaded":
			onOrderingLoaded(app, event.requestId, event.mode, event.fingerprint, event.result);
			break;
		case "chat-agent":
			onAgentEvent(app, event.event);
			break;
		case "chat-finished": {
			state.chat.running = false;
			if (event.result.ok) {
				const done = event.result.value;
				if (done.sessionId !== undefined) {
					state.chat.session = done.sessionId;
				}
				pushFinalMessageIfNew(app, done.finalMessage);
				if (done.failed) {
					state.chat.messages.push({
						role: "system",
						text: "agent finished with failure status",
					});
					state.chat.scroll = 0;
					app.setStatus("review chat failed; see chat panel");
				} else {
					app.setStatus("review chat ready");
				}
			} else {
				state.chat.messages.push({ role: "system", text: event.result.error });
				state.chat.scroll = 0;
				app.setStatus(`review chat failed: ${event.result.error}`);
			}
			break;
		}
	}
}

// --- file loading and selection ---------------------------------------------

function reloadFiles(app: App): void {
	const state = reviewState(app);
	state.files = { kind: "loading" };
	state.selected = undefined;
	state.order = reviewOrder("smart", []);
	state.orderingRequest = undefined;
	state.diffs.clear();
	state.search = defaultSearchState();
	state.quickSearch = undefined;
	state.pending = undefined;
	state.diffScroll = 0;
	state.diffXScroll = 0;
	const cwd = app.tree.cwd;
	const scope = state.scope;
	const emit = sink(app);
	void (async () => {
		try {
			emit({ kind: "files-loaded", result: ok(await loadChangedFiles(cwd, scope)) });
		} catch (error) {
			emit({ kind: "files-loaded", result: err(errorText(error)) });
		}
	})();
	app.setStatus(`loading review files from ${app.tree.cwd}`);
}

function ensureSelectedDiff(app: App): void {
	const state = reviewState(app);
	const file = selectedFile(app);
	if (file === undefined) {
		return;
	}
	const path = file.path;
	const current = state.diffs.get(path);
	if (current !== undefined && (current.kind === "ready" || current.kind === "loading")) {
		return;
	}
	state.diffs.set(path, { kind: "loading" });

	const cwd = app.tree.cwd;
	const scope = state.scope;
	const emit = sink(app);
	void (async () => {
		try {
			emit({ kind: "diff-loaded", path, result: ok(await loadFileDiff(cwd, scope, file)) });
		} catch (error) {
			emit({ kind: "diff-loaded", path, result: err(errorText(error)) });
		}
	})();
}

function selectRelativeFile(app: App, delta: number): void {
	const count = fileCount(app);
	if (count === 0) {
		app.setStatus("review: no changed files");
		return;
	}
	const current = selectedIndex(app) ?? 0;
	const next = Math.min(Math.max(current + delta, 0), Math.max(count - 1, 0));
	if (next !== selectedIndex(app)) {
		selectFileIndex(app, next);
	}
}

function selectFileIndex(app: App, index: number): void {
	const file = orderedFiles(app)?.[index];
	if (file === undefined) {
		reviewState(app).selected = undefined;
		return;
	}
	try {
		selectFileById(app, reviewFileId(file));
	} catch {
		// Selection races are harmless and can be ignored.
	}
}

function selectFilePath(app: App, path: string): void {
	const files = readyFiles(app);
	if (files === undefined) {
		throw new Error("file list is not ready");
	}
	const file = files.find((candidate) => candidate.path === path);
	if (file === undefined) {
		throw new Error(`result ${path} is not in the current review file list`);
	}
	selectFileById(app, reviewFileId(file));
}

function selectFileById(app: App, fileId: ReviewFileId): void {
	const state = reviewState(app);
	const files = readyFiles(app);
	if (files === undefined) {
		throw new Error("file list is not ready");
	}
	if (!files.some((file) => reviewFileId(file).equals(fileId))) {
		throw new Error(`file ${fileId.toString()} is not in the current review file list`);
	}
	const changed = state.selected === undefined || !state.selected.equals(fileId);
	state.selected = fileId;
	if (changed) {
		state.diffScroll = 0;
		state.diffXScroll = 0;
	}
	ensureSelectedDiff(app);
}

function selectExistingOrFirst(app: App): void {
	const state = reviewState(app);
	const selected = state.selected;
	const stillPresent =
		selected !== undefined && state.order.fileIds.some((fileId) => fileId.equals(selected));
	if (stillPresent) {
		return;
	}
	state.selected = state.order.fileIds[0];
	state.diffScroll = 0;
	state.diffXScroll = 0;
}

// --- ordering -----------------------------------------------------------------

function applyAlphabeticalOrder(app: App): void {
	const files = readyFiles(app);
	if (files === undefined) {
		app.setStatus("alphabetical ordering blocked: review files are not loaded");
		return;
	}
	applyOrder(app, "alphabetical", alphabeticalOrder(files));
	reviewState(app).orderingRequest = undefined;
	app.setStatus("ordering: alphabetical");
}

function startSmartOrder(app: App): void {
	const state = reviewState(app);
	const files = readyFiles(app);
	if (files === undefined) {
		app.setStatus("smart ordering blocked: review files are not loaded");
		return;
	}
	if (files.length === 0) {
		app.setStatus("smart ordering blocked: no changed files");
		return;
	}
	const copies = files.map((file) => ({ ...file }));
	const fingerprint = filesFingerprint(copies);
	const requestId = nextOrderRequest(app);
	state.orderingRequest = { requestId, mode: "smart", fingerprint };
	const cwd = app.tree.cwd;
	const scope = state.scope;
	const emit = sink(app);
	void (async () => {
		let result;
		try {
			result = ok(await smartOrder(cwd, scope, copies));
		} catch (error) {
			result = err<ReviewFileId[]>(errorText(error));
		}
		emit({ kind: "ordering-loaded", requestId, mode: "smart", fingerprint, result });
	})();
	app.setStatus("ordering: smart loading");
}

function startAiOrder(app: App): void {
	const state = reviewState(app);
	const files = readyFiles(app);
	if (files === undefined) {
		app.setStatus("AI ordering blocked: review files are not loaded");
		return;
	}
	if (files.length === 0) {
		app.setStatus("AI ordering blocked: no changed files");
		return;
	}
	const contexts = files.map((file) => ({
		file: { ...file },
		diffSummary: diffSummaryForFile(app, file.path),
	}));
	const fingerprint = filesFingerprint(files);
	const requestId = nextOrderRequest(app);
	state.orderingRequest = { requestId, mode: "ai", fingerprint };

	const cwd = app.tree.cwd;
	const scope = state.scope;
	const agent = buildAgent(state.chat.agent, app.tree.agentConfigs);
	const emit = sink(app);
	void (async () => {
		let result;
		try {
			result = ok(await requestAiOrder(agent, { cwd, scope, files: contexts }));
		} catch (error) {
			result = err<ReviewFileId[]>(errorText(error));
		}
		emit({ kind: "ordering-loaded", requestId, mode: "ai", fingerprint, result });
	})();
	app.setStatus(`ordering: ai loading with ${state.chat.agent}`);
}

function onOrderingLoaded(
	app: App,
	requestId: number,
	mode: ReviewOrderMode,
	fingerprint: string,
	result: { ok: true; value: ReviewFileId[] } | { ok: false; error: string },
): void {
	const state = reviewState(app);
	const request = state.orderingRequest;
	if (request === undefined) {
		return;
	}
	if (request.requestId !== requestId) {
		return;
	}
	const current = currentFilesFingerprint(app);
	state.orderingRequest = undefined;
	if (request.mode !== mode || request.fingerprint !== fingerprint) {
		app.setStatus(
			`ignored stale ${reviewOrderModeLabel(mode)} ordering response for a superseded request`,
		);
		return;
	}
	if (current !== fingerprint) {
		app.setStatus(
			`ignored stale ${reviewOrderModeLabel(mode)} ordering response because the review file set changed`,
		);
		return;
	}

	if (result.ok) {
		applyOrder(app, mode, result.value);
		app.setStatus(`ordering: ${reviewOrderModeLabel(mode)}`);
	} else {
		console.error(
			`review ${reviewOrderModeLabel(mode)} ordering failed: ${result.error}; scope=${reviewScopeLabel(state.scope)}; selected_file=${selectedFileIdForLog(app)}; file_count=${fileCount(app)}`,
		);
		app.setStatus(
			`${modeErrorLabel(mode)} ordering failed: ${result.error}; press m${modeChordDigit(mode)} to try again`,
		);
	}
}

function applyOrder(app: App, mode: ReviewOrderMode, fileIds: ReviewFileId[]): void {
	reviewState(app).order = reviewOrder(mode, fileIds);
	selectExistingOrFirst(app);
	ensureSelectedDiff(app);
}

function nextOrderRequest(app: App): number {
	const state = reviewState(app);
	state.nextOrderRequest += 1;
	return state.nextOrderRequest;
}

function diffSummaryForFile(app: App, path: string): string | undefined {
	const diff = reviewState(app).diffs.get(path);
	if (diff === undefined) {
		return undefined;
	}
	switch (diff.kind) {
		case "ready": {
			const kind = diff.value.kind;
			if (kind.kind === "binary") {
				return `binary diff: ${kind.message}`;
			}
			let added = 0;
			let removed = 0;
			let modified = 0;
			for (const row of kind.rows) {
				if (row.kind === "added") added += 1;
				else if (row.kind === "removed") removed += 1;
				else if (row.kind === "modified") modified += 1;
			}
			const notice = kind.notice ?? "text diff";
			return `${notice}: ${kind.rows.length} rows, ${added} added, ${removed} removed, ${modified} modified`;
		}
		case "loading":
			return "diff loading";
		case "failed":
			return `diff load failed: ${diff.error}`;
		case "idle":
			return undefined;
	}
}

function modeErrorLabel(mode: ReviewOrderMode): string {
	switch (mode) {
		case "ai":
			return "AI";
		case "smart":
			return "smart";
		case "alphabetical":
			return "alphabetical";
	}
}

function modeChordDigit(mode: ReviewOrderMode): string {
	switch (mode) {
		case "smart":
			return "1";
		case "alphabetical":
			return "2";
		case "ai":
			return "3";
	}
}

// --- pending chords (pin, mode) -----------------------------------------------

function startPinCommand(app: App): void {
	reviewState(app).pending = "pin";
	app.setStatus("pin quick access: press p1..p9 or Esc");
}

function startModeCommand(app: App): void {
	reviewState(app).pending = "mode";
	app.setStatus("ordering mode: press m1 smart, m2 alphabetical, m3 ai, or Esc");
}

function pendingReviewKey(app: App, key: Key): void {
	switch (reviewState(app).pending) {
		case "pin":
			pinPendingKey(app, key);
			break;
		case "mode":
			modePendingKey(app, key);
			break;
		case undefined:
			break;
	}
}

function pinPendingKey(app: App, key: Key): void {
	reviewState(app).pending = undefined;
	if (key.name === "esc") {
		app.setStatus("pin quick access canceled");
		return;
	}
	if (key.char !== undefined) {
		const slot = quickAccessSlotFromDigit(key.char);
		if (slot !== undefined) {
			pinQuickAccess(app, slot);
		} else {
			invalidPinChord(app, key);
		}
		return;
	}
	invalidPinChord(app, key);
}

function modePendingKey(app: App, key: Key): void {
	reviewState(app).pending = undefined;
	switch (key.name) {
		case "esc":
			app.setStatus("ordering mode canceled");
			break;
		case "1":
			startSmartOrder(app);
			break;
		case "2":
			applyAlphabeticalOrder(app);
			break;
		case "3":
			startAiOrder(app);
			break;
		default:
			invalidModeChord(app, key);
			break;
	}
}

function invalidModeChord(app: App, key: Key): void {
	const detail = `invalid mode chord m${keyLabel(key)}; use m1 smart, m2 alphabetical, m3 ai`;
	console.error(
		`review ordering mode chord failed: ${detail}; scope=${reviewScopeLabel(reviewState(app).scope)}; selected_file=${selectedFileIdForLog(app)}; file_count=${fileCount(app)}`,
	);
	app.setStatus(detail);
}

// --- quick access ---------------------------------------------------------------

function pinQuickAccess(app: App, slot: QuickAccessSlot): void {
	const state = reviewState(app);
	const file = selectedFile(app);
	if (file === undefined) {
		const error = new QuickAccessError({ kind: "no-selected-file", slot, scope: state.scope });
		logQuickAccessFailure(app, "pin", error.message);
		app.setStatus(error.message);
		return;
	}
	const fileId = reviewFileId(file);
	state.quickAccess.pin(slot, fileId);
	app.setStatus(`quick access slot ${slot}: pinned ${fileId.toString()}`);
}

function jumpQuickAccess(app: App, slot: QuickAccessSlot): void {
	const state = reviewState(app);
	const files = readyFiles(app);
	if (files === undefined) {
		const detail = quickAccessFilesUnreadyStatus(app, slot);
		logQuickAccessFailure(app, "jump", detail);
		app.setStatus(detail);
		return;
	}
	let fileId: ReviewFileId;
	try {
		fileId = state.quickAccess.resolve(slot, files);
	} catch (error) {
		const detail = errorText(error);
		logQuickAccessFailure(app, "jump", detail);
		app.setStatus(detail);
		return;
	}

	try {
		selectFileById(app, fileId);
		app.setStatus(`quick access slot ${slot}: selected ${fileId.toString()}`);
	} catch (error) {
		const detail = `quick access slot ${slot} resolved ${fileId.toString()} but selection failed: ${errorText(error)}`;
		logQuickAccessFailure(app, "jump", detail);
		app.setStatus(detail);
	}
}

function invalidPinChord(app: App, key: Key): void {
	const detail = `invalid pin chord p${keyLabel(key)}; use p1..p9 or Esc`;
	logQuickAccessFailure(app, "pin chord", detail);
	app.setStatus(detail);
}

function quickAccessFilesUnreadyStatus(app: App, slot: QuickAccessSlot): string {
	const files = reviewState(app).files;
	switch (files.kind) {
		case "idle":
			return `quick access slot ${slot} blocked: review files are not loaded`;
		case "loading":
			return `quick access slot ${slot} blocked: review files are still loading`;
		case "failed":
			return `quick access slot ${slot} blocked: review file load failed: ${files.error}`;
		case "ready":
			return `quick access slot ${slot} blocked: review files are unavailable`;
	}
}

function logQuickAccessFailure(app: App, action: string, detail: string): void {
	console.error(
		`review quick access ${action} failed: ${detail}; scope=${reviewScopeLabel(reviewState(app).scope)}; selected_file=${selectedFileIdForLog(app)}; file_count=${fileCount(app)}`,
	);
}

function selectedFileIdForLog(app: App): string {
	const file = selectedFile(app);
	return file !== undefined ? reviewFileId(file).toString() : "-";
}

/** Human label for a key in chord error messages. */
function keyLabel(key: Key): string {
	if (key.char !== undefined) {
		return key.char;
	}
	switch (key.name) {
		case "esc":
			return "Esc";
		case "enter":
			return "Enter";
		case "backspace":
			return "Backspace";
		case "tab":
			return "Tab";
		case "left":
			return "Left";
		case "right":
			return "Right";
		case "up":
			return "Up";
		case "down":
			return "Down";
		case "home":
			return "Home";
		case "end":
			return "End";
		case "pageup":
			return "PageUp";
		case "pagedown":
			return "PageDown";
		case "delete":
			return "Delete";
		default:
			return key.name;
	}
}

// --- diff scrolling --------------------------------------------------------------

function scrollDiff(app: App, delta: number): void {
	const state = reviewState(app);
	state.diffScroll = Math.min(Math.max(0, state.diffScroll + delta), maxDiffScroll(app));
}

export function scrollDiffX(app: App, delta: number): void {
	const state = reviewState(app);
	state.diffXScroll = Math.min(Math.max(0, state.diffXScroll + delta), maxDiffXScroll(app));
}

export function visibleDiffRows(app: App): number {
	const area = reviewDiffArea(app.viewport());
	return area !== undefined ? sideBySideRows(area) : 0;
}

export function visibleDiffTextWidth(app: App): number {
	const area = reviewDiffArea(app.viewport());
	return area !== undefined ? sideBySideTextWidth(area) : 0;
}

export function maxDiffScroll(app: App): number {
	const file = selectedFile(app);
	if (file === undefined) {
		return 0;
	}
	const diff = reviewState(app).diffs.get(file.path);
	if (diff?.kind !== "ready" || diff.value.kind.kind !== "text") {
		return 0;
	}
	return Math.max(0, diff.value.kind.rows.length - Math.max(visibleDiffRows(app), 1));
}

export function maxDiffXScroll(app: App): number {
	const file = selectedFile(app);
	if (file === undefined) {
		return 0;
	}
	const diff = reviewState(app).diffs.get(file.path);
	if (diff?.kind !== "ready" || diff.value.kind.kind !== "text") {
		return 0;
	}
	let longest = 0;
	for (const row of diff.value.kind.rows) {
		longest = Math.max(longest, [...row.oldText].length, [...row.newText].length);
	}
	return Math.max(0, longest - visibleDiffTextWidth(app));
}

export function diffPageLen(app: App): number {
	return Math.max(visibleDiffRows(app) - 1, 1);
}

// --- right panel / quick search ----------------------------------------------------

function toggleRightPanel(app: App): void {
	const state = reviewState(app);
	state.rightPanel = toggleRightPanelValue(state.rightPanel);
	app.setStatus(`review right pane: ${rightPanelLabel(state.rightPanel)}`);
}

function startQuickSearch(app: App, openedByHeldSpace: boolean): void {
	const requestId = nextQuickSearchRequest(app);
	reviewState(app).quickSearch = new QuickSearchState(requestId, openedByHeldSpace);
	app.setStatus("quick search: type to search review files");
}

function quickSearchKey(app: App, key: Key): void {
	const state = reviewState(app);
	switch (key.name) {
		case "esc":
			cancelQuickSearch(app, "quick search canceled");
			return;
		case "enter":
			acceptQuickSearch(app, "enter");
			return;
		case "backspace":
			state.quickSearch?.backspace();
			queueQuickSearch(app);
			return;
		case "up":
			moveQuickSearchResult(app, -1);
			return;
		case "down":
			moveQuickSearchResult(app, 1);
			return;
		case "space":
			// A held Space repeats as presses; never part of the query.
			return;
		default:
			break;
	}
	if (key.char !== undefined && plainTextKey(key)) {
		state.quickSearch?.insertChar(key.char);
		queueQuickSearch(app);
	}
}

function queueQuickSearch(app: App): void {
	const state = reviewState(app);
	const search = state.quickSearch;
	if (search === undefined) {
		return;
	}
	const requestId = nextQuickSearchRequest(app);
	search.startRequest(requestId);
	const query = search.query.trim();
	if (query.length === 0) {
		app.setStatus("quick search: type to search review files");
		return;
	}

	const filesState = state.files;
	if (filesState.kind === "loading") {
		search.applyResults(requestId, err("review files are still loading"));
		app.setStatus("quick search blocked: review files are still loading");
		return;
	}
	if (filesState.kind === "failed") {
		search.applyResults(requestId, err(`review file load failed: ${filesState.error}`));
		app.setStatus(`quick search blocked: review file load failed: ${filesState.error}`);
		return;
	}
	if (filesState.kind === "idle") {
		search.applyResults(requestId, err("review files are not loaded"));
		app.setStatus("quick search blocked: review files are not loaded");
		return;
	}
	const files = filesState.value.map((file) => ({ ...file }));

	const cwd = app.tree.cwd;
	const emit = sink(app);
	void (async () => {
		try {
			emit({
				kind: "quick-search-loaded",
				requestId,
				query,
				result: ok(await searchReviewFiles(cwd, files, query)),
			});
		} catch (error) {
			emit({ kind: "quick-search-loaded", requestId, query, result: err(errorText(error)) });
		}
	})();
}

function acceptQuickSearch(app: App, source: string): void {
	const state = reviewState(app);
	const outcome = state.quickSearch?.accept() ?? { kind: "empty-query" as const };
	switch (outcome.kind) {
		case "select":
			try {
				selectFileById(app, outcome.fileId);
				state.quickSearch = undefined;
				app.setStatus(`quick search ${source}: selected ${outcome.fileId.displayPath()}`);
			} catch (error) {
				app.setStatus(`quick search ${source} failed: ${errorText(error)}`);
			}
			break;
		case "empty-query":
			state.quickSearch = undefined;
			app.setStatus("quick search closed: query was empty");
			break;
		case "no-results":
			state.quickSearch = undefined;
			app.setStatus("quick search closed: no results");
			break;
		case "pending":
			app.setStatus("quick search still loading; Enter selects when results are ready");
			break;
		case "failed":
			app.setStatus(`quick search failed: ${outcome.error}`);
			break;
	}
}

function cancelQuickSearch(app: App, status: string): void {
	reviewState(app).quickSearch = undefined;
	app.setStatus(status);
}

function moveQuickSearchResult(app: App, delta: number): void {
	reviewState(app).quickSearch?.moveSelection(delta);
}

function nextQuickSearchRequest(app: App): number {
	const state = reviewState(app);
	state.nextQuickSearchRequest += 1;
	return state.nextQuickSearchRequest;
}

// --- rg search pane ------------------------------------------------------------------

function startSearch(app: App): void {
	const state = reviewState(app);
	state.rightPanel = "files";
	state.search.mode = "input";
	state.search.query = "";
	state.search.results = { kind: "idle" };
	state.search.selected = 0;
	app.setStatus("review search: type an rg query");
}

function searchInputKey(app: App, key: Key): void {
	const state = reviewState(app);
	switch (key.name) {
		case "esc":
			state.search = defaultSearchState();
			app.setStatus("review search canceled");
			return;
		case "enter":
			submitSearch(app);
			return;
		case "backspace": {
			const chars = [...state.search.query];
			chars.pop();
			state.search.query = chars.join("");
			return;
		}
		default:
			break;
	}
	if (key.char !== undefined && plainTextKey(key)) {
		state.search.query += key.char;
	}
}

function submitSearch(app: App): void {
	const state = reviewState(app);
	const query = state.search.query.trim();
	if (query.length === 0) {
		app.setStatus("review search failed: query is empty");
		return;
	}
	const filesState = state.files;
	if (filesState.kind === "loading") {
		app.setStatus("review search blocked: files are still loading");
		return;
	}
	if (filesState.kind === "failed") {
		app.setStatus(`review search blocked: file load failed: ${filesState.error}`);
		return;
	}
	if (filesState.kind === "idle") {
		app.setStatus("review search blocked: files are not loaded");
		return;
	}
	const files = filesState.value.map((file) => ({ ...file }));

	state.search.mode = "results";
	state.search.results = { kind: "loading" };
	state.search.selected = 0;
	const cwd = app.tree.cwd;
	const emit = sink(app);
	void (async () => {
		try {
			emit({ kind: "search-loaded", query, result: ok(await searchFiles(cwd, query, files)) });
		} catch (error) {
			emit({ kind: "search-loaded", query, result: err(errorText(error)) });
		}
	})();
	app.setStatus("running rg --json for review files");
}

function searchResultsKey(app: App, key: Key): void {
	const state = reviewState(app);
	switch (key.name) {
		case "esc":
			state.search = defaultSearchState();
			app.setStatus("review search closed");
			break;
		case "enter":
			selectSearchResult(app);
			break;
		case "j":
		case "down":
			moveSearchResult(app, 1);
			break;
		case "k":
		case "up":
			moveSearchResult(app, -1);
			break;
		case "/":
		case "s":
			startSearch(app);
			break;
		default:
			break;
	}
}

function moveSearchResult(app: App, delta: number): void {
	const state = reviewState(app);
	const count = state.search.results.kind === "ready" ? state.search.results.value.length : 0;
	if (count === 0) {
		return;
	}
	state.search.selected = Math.min(
		Math.max(state.search.selected + delta, 0),
		Math.max(count - 1, 0),
	);
}

function selectSearchResult(app: App): void {
	const state = reviewState(app);
	const result = currentSearchResult(app);
	if (result === undefined) {
		app.setStatus("review search has no result to select");
		return;
	}
	const path = result.path;
	try {
		selectFilePath(app, path);
		state.search.mode = "idle";
		app.setStatus(`selected ${path}`);
	} catch (error) {
		app.setStatus(`review search cannot select: ${errorText(error)}`);
	}
}

export function currentSearchResult(app: App): RgMatch | undefined {
	const search = reviewState(app).search;
	return search.results.kind === "ready" ? search.results.value[search.selected] : undefined;
}

// --- chat -------------------------------------------------------------------------------

function startChatInput(app: App): void {
	const state = reviewState(app);
	if (state.chat.running) {
		app.setStatus("review chat is already waiting for the agent");
		return;
	}
	state.rightPanel = "chat";
	state.chat.input = "";
	app.setStatus(`review chat: composing message for ${state.chat.agent}`);
}

function chatInputKey(app: App, key: Key): void {
	const state = reviewState(app);
	switch (key.name) {
		case "esc":
			state.chat.input = undefined;
			app.setStatus("review chat canceled");
			return;
		case "enter":
			submitChat(app);
			return;
		case "backspace": {
			if (state.chat.input !== undefined) {
				const chars = [...state.chat.input];
				chars.pop();
				state.chat.input = chars.join("");
			}
			return;
		}
		case "pageup":
			scrollReviewChat(app, 8);
			return;
		case "pagedown":
			scrollReviewChat(app, -8);
			return;
		default:
			break;
	}
	if (key.char !== undefined && plainTextKey(key) && state.chat.input !== undefined) {
		state.chat.input += key.char;
	}
}

function scrollReviewChat(app: App, linesUp: number): void {
	const state = reviewState(app);
	const right = reviewScreenLayout(app.viewport()).right;
	const innerWidth = Math.max(1, right.width - 2);
	const innerHeight = Math.max(0, right.height - 2);
	const inputHeight = Math.min(3, innerHeight);
	const messagesHeight = Math.max(0, innerHeight - inputHeight);
	let rowCount = 0;
	for (const message of state.chat.messages) {
		rowCount += visualRows(
			`${reviewChatRoleLabel(message.role)}: ${message.text}`,
			innerWidth,
		).length;
	}
	const limit = Math.max(0, rowCount - messagesHeight);
	state.chat.scroll = Math.min(limit, Math.max(0, state.chat.scroll + linesUp));
}

function reviewChatRoleLabel(role: "user" | "assistant" | "system"): string {
	switch (role) {
		case "user":
			return "you";
		case "assistant":
			return "agent";
		case "system":
			return "system";
	}
}

function submitChat(app: App): void {
	const state = reviewState(app);
	const input = state.chat.input;
	if (input === undefined) {
		return;
	}
	state.chat.input = undefined;
	const userMessage = input.trim();
	if (userMessage.length === 0) {
		app.setStatus("review chat canceled: empty message");
		return;
	}

	const kind = state.chat.agent;
	const agent = buildAgent(kind, app.tree.agentConfigs);
	const session = state.chat.session;
	const conversation: Conversation =
		agent.supportsResume() && session !== undefined
			? { kind: "resume", sessionId: session }
			: { kind: "new" };
	const includeHistory = conversation.kind !== "resume";
	const selected = selectedFile(app);
	const prompt = buildReviewPrompt({
		scope: state.scope,
		selectedFile: selected,
		recentMessages: state.chat.messages,
		userMessage,
		includeHistory,
	});

	state.chat.messages.push({ role: "user", text: userMessage });
	state.chat.scroll = 0;
	state.chat.running = true;

	const cwd = app.tree.cwd;
	const emit = sink(app);
	void (async () => {
		try {
			const outcome = await agent.engage(
				{ cwd, sandbox: "read-only", conversation, prompt },
				(event) => emit({ kind: "chat-agent", event }),
			);
			const done: ReviewChatFinished = {
				sessionId: outcome.sessionId,
				finalMessage: outcome.finalMessage,
				failed: outcome.failed,
			};
			emit({ kind: "chat-finished", result: ok(done) });
		} catch (error) {
			emit({ kind: "chat-finished", result: err(errorText(error)) });
		}
	})();
	app.setStatus(`review chat sent to ${kind}`);
}

function cycleChatAgent(app: App): void {
	const state = reviewState(app);
	if (state.chat.running) {
		app.setStatus("cannot switch agent while review chat is running");
		return;
	}
	state.rightPanel = "chat";
	state.chat.agent = nextAgentKind(state.chat.agent);
	state.chat.session = undefined;
	app.setStatus(`review chat agent: ${state.chat.agent} (new conversation)`);
}

function onAgentEvent(app: App, event: AgentEvent): void {
	const chat = reviewState(app).chat;
	switch (event.kind) {
		case "session-started":
			chat.session = event.sessionId;
			chat.messages.push({ role: "system", text: `session ${event.sessionId}` });
			break;
		case "assistant":
			chat.messages.push({ role: "assistant", text: event.text });
			break;
		case "activity":
			chat.messages.push({ role: "system", text: `activity: ${event.text}` });
			break;
		case "todos": {
			const done = event.todos.filter((item) => item.completed).length;
			chat.messages.push({
				role: "system",
				text: `plan: ${done}/${event.todos.length} done`,
			});
			break;
		}
		case "system":
		case "error":
			chat.messages.push({ role: "system", text: event.text });
			break;
		case "input-request":
			chat.messages.push({
				role: "system",
				text: `input required: ${event.request.questions.map((question) => question.prompt).join(" / ")}`,
			});
			break;
	}
	chat.scroll = 0;
}

function pushFinalMessageIfNew(app: App, finalMessage: string): void {
	const chat = reviewState(app).chat;
	const trimmed = finalMessage.trim();
	if (trimmed.length === 0) {
		return;
	}
	const last = chat.messages[chat.messages.length - 1];
	const alreadySeen =
		last !== undefined && last.role === "assistant" && last.text.trim() === trimmed;
	if (!alreadySeen) {
		chat.messages.push({ role: "assistant", text: trimmed });
		chat.scroll = 0;
	}
}

// --- small helpers ----------------------------------------------------------------------

function plainTextKey(key: Key): boolean {
	return !key.ctrl && !key.meta;
}

function plural(count: number): string {
	return count === 1 ? "" : "s";
}

function stripTrailingNewlines(text: string): string {
	return text.replace(/[\n\r]+$/, "");
}

function isControlChar(ch: string): boolean {
	const code = ch.codePointAt(0) ?? 0;
	return code < 0x20 || (code >= 0x7f && code <= 0x9f);
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
