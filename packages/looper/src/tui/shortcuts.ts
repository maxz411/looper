// Shortcut help for the TUI. Key dispatch stays in `editor.ts`/`store.ts`; this
// module only describes the active shortcut surface so rendering and diagnostics
// do not drift apart.

import type { BlockType } from "../tree.ts";

import type { App, PendingCommand } from "./store.ts";

export interface ShortcutHint {
	label: string;
	keys: string;
	chord: boolean;
}

const direct = (label: string, keys: string): ShortcutHint => ({ label, keys, chord: false });

const chord = (label: string, keys: string): ShortcutHint => ({ label, keys, chord: true });

interface ChordHelp {
	name: string;
	prefix: string;
	hints: readonly ShortcutHint[];
}

export interface ShortcutFooter {
	title: string | undefined;
	hints: ShortcutHint[];
}

const NORMAL_EDITOR_HINTS: readonly ShortcutHint[] = [
	chord("add", "a*"),
	chord("variables", "v*"),
	chord("delete", "d*"),
	chord("run", "r*"),
	direct("review", "."),
	direct("chat", "A"),
	direct("move", "arrows/hjkl"),
	direct("grab", "m"),
	direct("edit", "i/Enter"),
	direct("save", "s"),
	direct("undo", "u"),
	direct("field", "Tab"),
	direct("titles", "t"),
	direct("blocker", "b"),
	direct("unblock", "B"),
	direct("engage", "e"),
	direct("agent", "g"),
	direct("fast", "F"),
	direct("select", "c"),
	direct("quit", "q"),
];

const LIVE_EDITOR_HINTS: readonly ShortcutHint[] = [
	chord("add", "a*"),
	direct("chat", "A"),
	direct("move", "arrows/hjkl"),
	direct("edit pending", "i/Enter"),
	direct("field", "Tab"),
	direct("runner", "e"),
	direct("save", "s"),
	direct("titles", "t"),
	direct("fast", "F"),
	direct("select", "c"),
	direct("quit", "q"),
];

const ADD_HINTS: readonly ShortcutHint[] = [
	direct("child", "aa/ac"),
	direct("sibling", "as"),
	direct("parent", "ap"),
	direct("goto", "ag"),
	direct("if", "ai"),
	direct("switch", "aw"),
	direct("cancel", "Esc"),
];

const DELETE_HINTS: readonly ShortcutHint[] = [
	direct("node", "dd"),
	direct("all", "da"),
	direct("children", "dc"),
	direct("cancel", "Esc"),
];

const RUN_HINTS: readonly ShortcutHint[] = [
	direct("plan+run", "rr"),
	direct("run now", "rn"),
	direct("run here", "rh"),
	direct("cancel", "Esc"),
];

const VARIABLE_HINTS: readonly ShortcutHint[] = [
	direct("add", "va"),
	direct("delete", "vd"),
	direct("type", "vt"),
	direct("name", "vn"),
	direct("prompt", "vp"),
	direct("select", "vj/vk"),
	direct("cancel", "Esc"),
];

const INSERT_HINTS: readonly ShortcutHint[] = [
	direct("vars", "%"),
	direct("field", "Tab"),
	direct("done", "Esc"),
	direct("move", "arrows/Home/End"),
	direct("delete line", "Cmd+Del"),
	direct("word", "Opt+Left/Right"),
	direct("cut", "Ctrl+U/K"),
];

const PICKER_BLOCKER_HINTS: readonly ShortcutHint[] = [
	direct("filter", "type"),
	direct("move", "Up/Down"),
	direct("add", "Enter"),
	direct("cancel", "Esc"),
];

const PICKER_REMOVE_BLOCKER_HINTS: readonly ShortcutHint[] = [
	direct("filter", "type"),
	direct("move", "Up/Down"),
	direct("remove", "Enter"),
	direct("cancel", "Esc"),
];

const PICKER_VARIABLE_HINTS: readonly ShortcutHint[] = [
	direct("filter", "type"),
	direct("move", "Up/Down"),
	direct("complete", "Enter"),
	direct("cancel", "Esc"),
];

const SELECT_HINTS: readonly ShortcutHint[] = [
	direct("drag to select", "mouse"),
	direct("copy", "Cmd/Ctrl+C"),
	direct("scroll", "Up/Down PgUp/PgDn"),
	direct("exit", "Esc"),
];

const GRAB_HINTS: readonly ShortcutHint[] = [
	direct("move node", "arrows/hjkl"),
	direct("release", "m/Esc"),
	direct("undo", "u after release"),
];

const RESTORE_HINTS: readonly ShortcutHint[] = [
	direct("restore", "r/y/Enter"),
	direct("keep current files", "n/Esc"),
];

const QUIT_CONFIRM_HINTS: readonly ShortcutHint[] = [
	direct("quit", "q/y/Enter"),
	direct("cancel", "n/Esc"),
];

const STEER_HINTS: readonly ShortcutHint[] = [direct("send", "Enter"), direct("cancel", "Esc")];

const CONTEXT_MENU_HINTS: readonly ShortcutHint[] = [
	direct("move", "Up/Down"),
	direct("choose", "Enter/click"),
	direct("close", "Esc"),
];

export function footerText(app: App, maxWidth: number): string {
	return formatFooter(footerBar(app), maxWidth);
}

export function chordStatusMessage(pending: PendingCommand): string {
	const help = chordHelp(pending);
	return `${help.name}: ${formatHints(help.hints, " · ")}`;
}

export function invalidChordMessage(pending: PendingCommand, attemptedKey: string): string {
	const help = chordHelp(pending);
	return `invalid ${help.name} chord ${help.prefix}${attemptedKey}; use ${formatHints(help.hints, ", ")}`;
}

export function footerBar(app: App): ShortcutFooter {
	if (app.quitConfirmModal) {
		return { title: "QUIT?", hints: [...QUIT_CONFIRM_HINTS] };
	}
	if (app.restoreModal) {
		return { title: "RESTORE", hints: [...RESTORE_HINTS] };
	}
	if (app.selectMode) {
		return { title: "SELECT", hints: [...SELECT_HINTS] };
	}
	if (app.steer !== undefined) {
		return { title: "STEER", hints: [...STEER_HINTS] };
	}
	if (app.contextMenu !== undefined) {
		return { title: "NODE ACTIONS", hints: [...CONTEXT_MENU_HINTS] };
	}

	switch (app.mode) {
		case "editor":
			return editorFooter(app);
		case "runner":
			return runnerFooter(app);
		case "review":
			return { title: undefined, hints: [] };
	}
}

function editorFooter(app: App): ShortcutFooter {
	const picker = app.editor.picker;
	if (picker !== undefined) {
		const hints =
			picker.kind.kind === "blocker"
				? PICKER_BLOCKER_HINTS
				: picker.kind.kind === "remove-blocker"
					? PICKER_REMOVE_BLOCKER_HINTS
					: PICKER_VARIABLE_HINTS;
		return { title: undefined, hints: [...hints] };
	}
	if (app.editor.grabbed !== undefined) {
		return { title: "GRAB", hints: [...GRAB_HINTS] };
	}

	switch (app.editor.mode) {
		case "insert":
			return { title: insertTitle(app), hints: [...INSERT_HINTS] };
		case "normal": {
			const pending = app.editor.pending;
			if (pending !== undefined) {
				return { title: undefined, hints: [...chordHelp(pending).hints] };
			}
			if (app.liveEditing()) {
				return { title: "LIVE EDIT", hints: [...LIVE_EDITOR_HINTS] };
			}
			return { title: undefined, hints: [...NORMAL_EDITOR_HINTS] };
		}
	}
}

function runnerFooter(app: App): ShortcutFooter {
	const follow = app.follow ? direct("follow on", "f") : direct("follow off", "f");
	return {
		title: undefined,
		hints: [
			direct("chat", "A"),
			direct("steer", "s"),
			direct("start node", "R"),
			direct(`fast ${app.tree.agentConfigs.codex.fast ? "on" : "off"}`, "F"),
			direct("interrupt", "x"),
			follow,
			direct("move", "arrows/hjkl"),
			direct("output", "PgUp/PgDn"),
			direct("edit", "e"),
			direct("select", "c"),
			direct("quit", "q"),
		],
	};
}

function chordHelp(pending: PendingCommand): ChordHelp {
	switch (pending) {
		case "add":
			return { name: "add", prefix: "a", hints: ADD_HINTS };
		case "delete":
			return { name: "delete", prefix: "d", hints: DELETE_HINTS };
		case "run":
			return { name: "run", prefix: "r", hints: RUN_HINTS };
		case "variable":
			return { name: "variable", prefix: "v", hints: VARIABLE_HINTS };
	}
}

function insertTitle(app: App): string {
	switch (app.editor.field) {
		case "prompt": {
			const node = app.selectedNode();
			const label = node !== undefined ? promptFieldLabel(node.blockType) : "prompt";
			switch (label) {
				case "condition":
					return "INSERT condition";
				case "switch":
					return "INSERT switch";
				default:
					return "INSERT prompt";
			}
		}
		case "title":
			return "INSERT title";
		case "review-instructions":
			return "INSERT review instructions";
		case "variable-name":
			return "INSERT variable name";
		case "variable-prompt":
			return "INSERT variable prompt";
	}
}

function promptFieldLabel(blockType: BlockType): string {
	switch (blockType) {
		case "if":
			return "condition";
		case "switch":
			return "switch";
		case "prompt":
		case "goto":
			return "prompt";
	}
}

function formatFooter(footer: ShortcutFooter, maxWidth: number): string {
	const parts: string[] = [];
	if (footer.title !== undefined) {
		parts.push(footer.title);
	}
	parts.push(...footer.hints.map(formatHint));
	return fitParts(parts, maxWidth);
}

function formatHints(hints: readonly ShortcutHint[], separator: string): string {
	return hints.map(formatHint).join(separator);
}

function formatHint(hint: ShortcutHint): string {
	return `${hint.label}: ${hint.keys}`;
}

function fitParts(parts: string[], maxWidth: number): string {
	if (maxWidth === 0) {
		return "";
	}

	let out = "";
	let used = 0;
	for (let index = 0; index < parts.length; index++) {
		const part = parts[index] as string;
		const separatorWidth = out === "" ? 0 : 2;
		const partWidth = textWidth(part);
		if (used + separatorWidth + partWidth <= maxWidth) {
			if (out !== "") {
				out += "  ";
			}
			out += part;
			used += separatorWidth + partWidth;
			continue;
		}

		if (out === "") {
			return truncateEnd(part, maxWidth);
		}
		if (used + 4 <= maxWidth) {
			out += " ...";
		}
		return out;
	}
	return out;
}

function truncateEnd(text: string, maxWidth: number): string {
	if (textWidth(text) <= maxWidth) {
		return text;
	}
	if (maxWidth <= 3) {
		return [...text].slice(0, maxWidth).join("");
	}
	return `${[...text].slice(0, maxWidth - 3).join("")}...`;
}

function textWidth(text: string): number {
	return [...text].length;
}
