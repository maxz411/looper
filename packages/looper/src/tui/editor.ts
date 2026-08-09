// Vim-like modal editing. Pure tree mutations live in `tree.ts`; this file only
// maps keystrokes to those ops and to the small editor state machine.
// Ink does not expose the SUPER ("command") modifier, so those bindings are
// omitted and `key.meta` represents ALT.

import {
	ALL_BLOCKER,
	DEFAULT_MAX_RETRIES,
	isVariableName,
	nextAgentKind,
	type Blocker,
	type Node,
	type NodeId,
} from "../tree.ts";
import { engagementLabel, nextEngagement } from "../engagement.ts";

import {
	fieldIsVariable,
	fieldToggle,
	type App,
	type Dir,
	type EditorState,
	type EditorAction,
	type Field,
	type PendingCommand,
	type PickerItem,
} from "./store.ts";
import type { Key } from "./keys.ts";
import * as review from "./review/index.ts";
import * as shortcuts from "./shortcuts.ts";

const ACTION_LABELS: Record<EditorAction, string> = {
	"edit-title": "edit title",
	"edit-prompt": "edit prompt",
	"edit-review-instructions": "edit review instructions",
	"add-root": "add root",
	"add-child": "add child",
	"add-sibling": "add sibling",
	"add-parent": "add parent",
	"add-goto": "add goto",
	"add-if": "add if",
	"add-switch": "add switch",
	"delete-node": "delete node (undo: u)",
	"delete-children": "delete children (undo: u)",
	"add-blocker": "add blocker",
	"remove-blocker": "remove blocker",
	"run-here": "run from selected node",
	"copy-prompt": "copy prompt",
};

export function actionLabel(action: EditorAction): string {
	return ACTION_LABELS[action];
}

/** Shared path for context-menu and keyboard editor actions. */
export function executeAction(app: App, action: EditorAction): void {
	switch (action) {
		case "edit-title":
			app.editor.field = "title";
			enterInsert(app);
			break;
		case "edit-prompt":
			app.editor.field = "prompt";
			enterInsert(app);
			break;
		case "edit-review-instructions":
			if (app.selectedNode()?.blockType !== "prompt") {
				app.setStatus("only prompt nodes have review instructions");
				break;
			}
			app.editor.field = "review-instructions";
			enterInsert(app);
			break;
		case "add-root": {
			app.recordUndo();
			const id = addRoot(app);
			selectAndInsert(app, id);
			break;
		}
		case "add-child":
			addChild(app);
			break;
		case "add-sibling":
			addSibling(app);
			break;
		case "add-parent":
			addParent(app);
			break;
		case "add-goto":
			addGoto(app);
			break;
		case "add-if":
			addIf(app);
			break;
		case "add-switch":
			addSwitch(app);
			break;
		case "delete-node":
			deleteNode(app);
			break;
		case "delete-children":
			deleteChildren(app);
			break;
		case "add-blocker":
			if (app.liveEditing() && !app.selectedNodeLiveEditable()) {
				app.setStatus("live edit: selected node already started");
			} else {
				openPicker(app, "blocker");
			}
			break;
		case "remove-blocker":
			if (app.liveEditing() && !app.selectedNodeLiveEditable()) {
				app.setStatus("live edit: selected node already started");
			} else {
				openPicker(app, "remove-blocker");
			}
			break;
		case "run-here":
			void app.startRunHere();
			break;
		case "copy-prompt":
			copyPrompt(app);
			break;
	}
}

export function onKey(app: App, key: Key): void {
	if (app.editor.picker !== undefined) {
		pickerKey(app, key);
		return;
	}
	switch (app.editor.mode) {
		case "normal":
			normalKey(app, key);
			break;
		case "insert":
			insertKey(app, key);
			break;
	}
}

function normalKey(app: App, key: Key): void {
	if (app.liveEditing()) {
		liveNormalKey(app, key);
		return;
	}
	if (app.editor.grabbed !== undefined) {
		grabbedKey(app, key);
		return;
	}
	if (runPendingCommand(app, key)) {
		return;
	}

	switch (key.char) {
		case "q":
			app.requestQuit();
			return;
		case ".":
			review.enter(app);
			return;
		case "r":
			startRunChord(app);
			return;
		case "s":
			app.save();
			return;
		case "t":
			app.showTitles = !app.showTitles;
			return;
		case "j":
			app.moveSelection("down");
			return;
		case "k":
			app.moveSelection("up");
			return;
		case "h":
			app.moveSelection("left");
			return;
		case "l":
			app.moveSelection("right");
			return;
		case "a":
			startAddChord(app);
			return;
		case "v":
			startVariableChord(app);
			return;
		case "u":
			app.undo();
			return;
		case "b":
			openPicker(app);
			return;
		case "B":
			popBlocker(app);
			return;
		case "d":
			startDeleteChord(app);
			return;
		case "c":
			app.enterSelectMode();
			return;
		case "m":
			startGrab(app);
			return;
		case "e":
			cycleEngagement(app);
			return;
		case "g":
			cycleAgent(app);
			return;
		case "F":
			app.toggleCodexFast();
			return;
		case "i":
			enterInsert(app);
			return;
	}
	switch (key.name) {
		case "down":
			app.moveSelection("down");
			break;
		case "up":
			app.moveSelection("up");
			break;
		case "left":
			app.moveSelection("left");
			break;
		case "right":
			app.moveSelection("right");
			break;
		case "enter":
			enterInsert(app);
			break;
		case "tab":
			app.editor.field = fieldToggle(app.editor.field);
			break;
	}
}

function liveNormalKey(app: App, key: Key): void {
	if (app.editor.grabbed !== undefined) {
		app.editor.grabbed = undefined;
		app.setStatus("released grab: live edits cannot move running graphs");
	}
	if (runLivePendingCommand(app, key)) {
		return;
	}

	switch (key.char) {
		case "q":
			app.requestQuit();
			return;
		case "e":
			app.mode = "runner";
			app.setStatus("runner");
			return;
		case "s":
			app.save();
			return;
		case "t":
			app.showTitles = !app.showTitles;
			return;
		case "F":
			app.toggleCodexFast();
			return;
		case "j":
			app.moveSelection("down");
			return;
		case "k":
			app.moveSelection("up");
			return;
		case "h":
			app.moveSelection("left");
			return;
		case "l":
			app.moveSelection("right");
			return;
		case "a":
			startAddChord(app);
			return;
		case "c":
			app.enterSelectMode();
			return;
		case "i":
			enterInsert(app);
			return;
	}
	switch (key.name) {
		case "down":
			app.moveSelection("down");
			break;
		case "up":
			app.moveSelection("up");
			break;
		case "left":
			app.moveSelection("left");
			break;
		case "right":
			app.moveSelection("right");
			break;
		case "enter":
			enterInsert(app);
			break;
		case "tab":
			if (app.selectedNodeLiveEditable()) {
				switch (app.editor.field) {
					case "prompt":
					case "title":
					case "review-instructions":
						app.editor.field = fieldToggle(app.editor.field);
						break;
					case "variable-name":
					case "variable-prompt":
						app.editor.field = "prompt";
						break;
				}
			} else {
				app.setStatus("live edit: selected node already started");
			}
			break;
	}
}

function runLivePendingCommand(app: App, key: Key): boolean {
	const pending = app.editor.pending;
	if (pending === undefined) {
		return false;
	}
	if (pending !== "add") {
		app.editor.pending = undefined;
		app.setStatus("live edit: only add and pending-node prompt edits are allowed");
		return true;
	}
	app.editor.pending = undefined;
	runAddChord(app, key);
	return true;
}

function startGrab(app: App): void {
	const selected = app.selected;
	if (selected === undefined) {
		app.setStatus("select a node to grab");
		return;
	}
	if (app.tree.get(selected) === undefined) {
		app.setStatus(`cannot grab missing node ${selected}`);
		return;
	}
	app.editor.pending = undefined;
	app.editor.grabbed = selected;
	if (fieldIsVariable(app.editor.field)) {
		app.editor.field = "prompt";
	}
	app.setStatus(`grabbed ${selected}: arrows move · m/Esc release`);
}

function grabbedKey(app: App, key: Key): void {
	switch (key.name) {
		case "esc":
		case "m":
			releaseGrab(app);
			break;
		case "j":
		case "down":
			moveGrabbedNode(app, "down");
			break;
		case "k":
		case "up":
			moveGrabbedNode(app, "up");
			break;
		case "h":
		case "left":
			moveGrabbedNode(app, "left");
			break;
		case "l":
		case "right":
			moveGrabbedNode(app, "right");
			break;
	}
}

function releaseGrab(app: App): void {
	const released = app.editor.grabbed;
	app.editor.grabbed = undefined;
	if (released !== undefined) {
		app.setStatus(`released ${released}`);
	} else {
		app.setStatus("ready");
	}
}

function moveGrabbedNode(app: App, dir: Dir): void {
	const grabbed = app.editor.grabbed;
	if (grabbed === undefined) {
		return;
	}
	if (app.tree.get(grabbed) === undefined) {
		app.editor.grabbed = undefined;
		app.setStatus(`released missing node ${grabbed}`);
		return;
	}

	const edited = app.tree.clone();
	let moved: boolean;
	try {
		switch (dir) {
			case "up":
				moved = edited.moveNodeUp(grabbed);
				break;
			case "down":
				moved = edited.moveNodeDown(grabbed);
				break;
			case "left":
				moved = edited.moveNodeLeft(grabbed);
				break;
			case "right":
				moved = edited.moveNodeRight(grabbed);
				break;
		}
	} catch (error) {
		app.setStatus(`grabbed ${grabbed}: cannot move ${dirLabel(dir)}: ${errorText(error)}`);
		return;
	}

	if (moved) {
		app.recordUndo();
		app.tree = edited;
		app.selected = grabbed;
		app.follow = false;
		app.editor.field = "prompt";
		pruneRuntimeState(app);
		app.scrollToSelected();
		app.setStatus(`grabbed ${grabbed}: moved ${dirLabel(dir)} · arrows move · m/Esc release`);
	} else {
		app.setStatus(`grabbed ${grabbed}: cannot move ${dirLabel(dir)}`);
	}
}

function dirLabel(dir: Dir): string {
	return dir;
}

function runPendingCommand(app: App, key: Key): boolean {
	const pending = app.editor.pending;
	if (pending === undefined) {
		return false;
	}
	app.editor.pending = undefined;

	switch (pending) {
		case "add":
			runAddChord(app, key);
			break;
		case "delete":
			runDeleteChord(app, key);
			break;
		case "run":
			runRunChord(app, key);
			break;
		case "variable":
			runVariableChord(app, key);
			break;
	}
	return true;
}

function startAddChord(app: App): void {
	app.editor.pending = "add";
	app.setStatus(shortcuts.chordStatusMessage("add"));
}

function runAddChord(app: App, key: Key): void {
	if (key.name === "esc") {
		app.setStatus("add canceled");
		return;
	}
	switch (key.char) {
		case "a":
		case "c":
			addChild(app);
			break;
		case "s":
			addSibling(app);
			break;
		case "p":
			addParent(app);
			break;
		case "g":
			addGoto(app);
			break;
		case "i":
			addIf(app);
			break;
		case "w":
			addSwitch(app);
			break;
		default:
			app.setStatus(shortcuts.invalidChordMessage("add", keyLabel(key)));
			break;
	}
}

function startDeleteChord(app: App): void {
	app.editor.pending = "delete";
	app.setStatus(shortcuts.chordStatusMessage("delete"));
}

function runDeleteChord(app: App, key: Key): void {
	if (key.name === "esc") {
		app.setStatus("delete canceled");
		return;
	}
	switch (key.char) {
		case "d":
			deleteNode(app);
			break;
		case "a":
			deleteAll(app);
			break;
		case "c":
			deleteChildren(app);
			break;
		default:
			app.setStatus(shortcuts.invalidChordMessage("delete", keyLabel(key)));
			break;
	}
}

function startRunChord(app: App): void {
	app.editor.pending = "run";
	app.setStatus(shortcuts.chordStatusMessage("run"));
}

function runRunChord(app: App, key: Key): void {
	if (key.name === "esc") {
		app.setStatus("run canceled");
		return;
	}
	switch (key.char) {
		case "r":
			void app.startRun();
			break;
		case "n":
			void app.startRunNow();
			break;
		case "h":
			void app.startRunHere();
			break;
		default:
			app.setStatus(shortcuts.invalidChordMessage("run", keyLabel(key)));
			break;
	}
}

function startVariableChord(app: App): void {
	app.editor.pending = "variable";
	app.setStatus(shortcuts.chordStatusMessage("variable"));
}

function runVariableChord(app: App, key: Key): void {
	if (key.name === "esc") {
		app.setStatus("variable canceled");
		return;
	}
	if (key.name === "down") {
		moveVariableSelection(app, 1);
		return;
	}
	if (key.name === "up") {
		moveVariableSelection(app, -1);
		return;
	}
	switch (key.char) {
		case "a":
			addVariable(app);
			break;
		case "d":
			deleteVariable(app);
			break;
		case "t":
			cycleVariableType(app);
			break;
		case "n":
			editVariableName(app);
			break;
		case "p":
			editVariablePrompt(app);
			break;
		case "j":
			moveVariableSelection(app, 1);
			break;
		case "k":
			moveVariableSelection(app, -1);
			break;
		default:
			app.setStatus(shortcuts.invalidChordMessage("variable", keyLabel(key)));
			break;
	}
}

/** Human label for the key in an invalid-chord diagnostic. */
export function keyLabel(key: Key): string {
	if (key.char !== undefined) {
		return key.char;
	}
	switch (key.name) {
		case "backspace":
			return "Backspace";
		case "enter":
			return "Enter";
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
		case "tab":
			return "Tab";
		case "delete":
			return "Delete";
		case "esc":
			return "Esc";
		default:
			return key.name;
	}
}

function insertKey(app: App, key: Key): void {
	// Ink cannot observe the SUPER ("command") modifier, so those crossterm
	// bindings are unreachable here; `meta` carries the ALT behaviors.
	const alt = key.meta;
	const control = key.ctrl;

	switch (key.name) {
		case "esc":
			commitInsert(app);
			return;
		case "left":
			if (alt) moveWordLeft(app.editor);
			else moveLeft(app.editor);
			return;
		case "right":
			if (alt) moveWordRight(app.editor);
			else moveRight(app.editor);
			return;
		case "up":
			moveUp(app.editor);
			return;
		case "down":
			moveDown(app.editor);
			return;
		case "home":
			moveToLineStart(app.editor);
			return;
		case "end":
			moveToLineEnd(app.editor);
			return;
		case "backspace":
			if (alt) deleteWordBefore(app.editor);
			else deleteBefore(app.editor);
			return;
		case "delete":
			if (alt) deleteWordAfter(app.editor);
			else deleteAfter(app.editor);
			return;
		case "enter":
			insertChar(app.editor, "\n");
			return;
		case "tab":
			switchInsertField(app);
			return;
	}

	if (control) {
		switch (key.name) {
			case "a":
				moveToLineStart(app.editor);
				break;
			case "e":
				moveToLineEnd(app.editor);
				break;
			case "u":
				deleteToLineStart(app.editor);
				break;
			case "k":
				deleteToLineEnd(app.editor);
				break;
			case "w":
				deleteWordBefore(app.editor);
				break;
			case "d":
				deleteAfter(app.editor);
				break;
		}
		return;
	}

	if (key.char === "%") {
		insertChar(app.editor, "%");
		openVariablePickerAtCursor(app);
		return;
	}
	if (key.char !== undefined) {
		insertChar(app.editor, key.char);
	}
}

function pickerKey(app: App, key: Key): void {
	const kind = app.editor.picker?.kind;
	switch (key.name) {
		case "esc":
			app.editor.picker = undefined;
			return;
		case "enter":
			confirmPicker(app);
			return;
		case "backspace": {
			if (kind?.kind === "variable") {
				variablePickerBackspace(app);
			} else {
				const picker = app.editor.picker;
				if (picker !== undefined) {
					picker.query = picker.query.slice(0, -1);
				}
				refreshMatches(app);
			}
			return;
		}
		case "up": {
			const picker = app.editor.picker;
			if (picker !== undefined) {
				picker.index = Math.max(0, picker.index - 1);
			}
			return;
		}
		case "down": {
			const picker = app.editor.picker;
			if (picker !== undefined && picker.index + 1 < picker.matches.length) {
				picker.index += 1;
			}
			return;
		}
	}
	const c = key.char;
	if (c === undefined) {
		return;
	}
	if (kind?.kind === "variable") {
		if (isVariableQueryChar(c)) {
			variablePickerInsert(app, c);
		}
	} else {
		const picker = app.editor.picker;
		if (picker !== undefined) {
			picker.query += c;
		}
		refreshMatches(app);
	}
}

// --- structural ops --------------------------------------------------------

function addChild(app: App): void {
	app.recordUndo();
	const selected = app.selected;
	const newId = selected !== undefined ? app.tree.addChild(selected) : addRoot(app);
	selectAndInsert(app, newId);
}

function addParent(app: App): void {
	const selected = app.selected;
	if (selected === undefined) {
		app.recordUndo();
		const id = addRoot(app);
		selectAndInsert(app, id);
		return;
	}
	if (app.liveEditing() && app.nodeStarted(selected)) {
		app.setStatus(`live edit: cannot insert a parent before started node ${selected}`);
		return;
	}
	app.recordUndo();
	const newId = app.tree.addParent(selected);
	if (newId !== undefined) {
		selectAndInsert(app, newId);
	}
}

function addSibling(app: App): void {
	app.recordUndo();
	const selected = app.selected;
	const newId = selected !== undefined ? app.tree.addSibling(selected) : addRoot(app);
	selectAndInsert(app, newId);
}

function addGoto(app: App): void {
	const target = app.selected;
	if (target === undefined) {
		app.setStatus("select a target node before adding goto");
		return;
	}
	app.recordUndo();
	const newId = app.tree.addGotoChild(target);
	if (newId === undefined) {
		app.setStatus(`cannot add goto: node \`${target}\` no longer exists`);
		return;
	}
	app.selected = newId;
	app.editor.field = "title";
	app.editor.mode = "normal";
	app.syncLiveRunTree();
	app.setStatus(`added goto node ${newId} -> ${target}`);
}

function addIf(app: App): void {
	const target = app.selected;
	if (target === undefined) {
		app.setStatus("select a target node before adding if");
		return;
	}
	app.recordUndo();
	const newId = app.tree.addIfChild(target);
	if (newId === undefined) {
		app.setStatus(`cannot add if: node \`${target}\` no longer exists`);
		return;
	}
	app.selected = newId;
	app.editor.field = "prompt";
	enterInsert(app);
	openVariablePickerAtCursor(app);
	app.setStatus(`added if node ${newId}; true branch targets ${target}`);
}

function addSwitch(app: App): void {
	const target = app.selected;
	if (target === undefined) {
		app.setStatus("select a blocker before adding switch");
		return;
	}
	app.recordUndo();
	const newId = app.tree.addSwitchChild(target);
	if (newId === undefined) {
		app.setStatus(`cannot add switch: node \`${target}\` no longer exists`);
		return;
	}
	app.selected = newId;
	app.editor.field = "prompt";
	enterInsert(app);
	openVariablePickerAtCursor(app);
	app.setStatus(`added switch node ${newId}; add switch_cases/default_target in TOML`);
}

function addRoot(app: App): NodeId {
	return app.tree.addRoot();
}

function deleteNode(app: App): void {
	const selected = app.selected;
	if (selected === undefined) {
		return;
	}
	if (app.liveEditing() && app.nodeStarted(selected)) {
		app.setStatus(`live edit: cannot delete started node ${selected}`);
		return;
	}
	const posIndex = app.tree.nodes.findIndex((n) => n.id === selected);
	const pos = posIndex >= 0 ? posIndex : undefined;
	app.recordUndo();
	app.tree.deleteNodes([selected]);
	if (pos !== undefined) {
		const node = app.tree.nodes[pos] ?? app.tree.nodes[Math.max(0, pos - 1)];
		app.selected = node?.id;
	} else {
		app.selected = app.tree.nodes[0]?.id;
	}
	pruneRuntimeState(app);
	app.syncLiveRunTree();
	app.setStatus(`deleted node ${selected}`);
}

function deleteAll(app: App): void {
	if (app.tree.nodes.length === 0) {
		app.setStatus("nothing to delete");
		return;
	}
	const count = app.tree.nodes.length;
	app.recordUndo();
	app.tree.nodes.length = 0;
	app.selected = undefined;
	pruneRuntimeState(app);
	app.setStatus(`deleted ${count} nodes`);
}

function deleteChildren(app: App): void {
	const selected = app.selected;
	if (selected === undefined) {
		return;
	}
	const descendants = app.tree.descendantsOf(selected);
	if (descendants.length === 0) {
		app.setStatus("no children to delete");
		return;
	}
	if (app.liveEditing()) {
		const started = descendants.find((id) => app.nodeStarted(id));
		if (started !== undefined) {
			app.setStatus(`live edit: cannot delete started descendant ${started}`);
			return;
		}
	}
	const count = descendants.length;
	app.recordUndo();
	app.tree.deleteNodes(descendants);
	pruneRuntimeState(app);
	app.syncLiveRunTree();
	app.setStatus(`deleted ${count} children`);
}

function cycleEngagement(app: App): void {
	if (app.selected === undefined) {
		return;
	}
	app.recordUndo();
	const node = selectedNodeMut(app);
	if (node === undefined) {
		return;
	}
	node.engagement = nextEngagement(node.engagement);
	app.setStatus(`engagement: ${engagementLabel(node.engagement)}`);
}

function cycleAgent(app: App): void {
	if (app.selected === undefined) {
		return;
	}
	app.recordUndo();
	const node = selectedNodeMut(app);
	if (node === undefined) {
		return;
	}
	// Cycle inherit -> codex -> cursor -> claude -> inherit; `nextAgentKind`
	// covers the agent-to-agent steps, the undefined edges express "inherit".
	if (node.agent === undefined) {
		node.agent = "codex";
	} else if (node.agent === "claude") {
		node.agent = undefined;
	} else {
		node.agent = nextAgentKind(node.agent);
	}
	app.setStatus(`agent: ${node.agent ?? "inherit"}`);
}

function popBlocker(app: App): void {
	const selected = app.selected;
	if (selected === undefined) {
		return;
	}
	const blocker = app.tree.get(selected)?.blockers.at(-1);
	if (blocker === undefined) {
		app.setStatus("no blockers to remove");
		return;
	}
	app.recordUndo();
	app.tree.removeBlocker(selected, blocker);
	app.setStatus(`removed blocker ${blocker}`);
}

function copyPrompt(app: App): void {
	const node = app.selectedNode();
	if (node === undefined) {
		app.setStatus("nothing to copy");
		return;
	}
	const text = editableFieldValue(node, "prompt");
	if (text === "") {
		app.setStatus("nothing to copy");
		return;
	}
	try {
		const encoded = Buffer.from(text, "utf8").toString("base64");
		process.stdout.write(`\u001b]52;c;${encoded}\u0007`);
		app.setStatus("copied prompt to clipboard");
	} catch (error) {
		app.setStatus(`clipboard unavailable: ${errorText(error)}; use select mode (c)`);
	}
}

// --- field editing ---------------------------------------------------------

export function enterInsert(app: App): void {
	if (app.liveEditing()) {
		if (fieldIsVariable(app.editor.field)) {
			app.editor.field = "prompt";
		}
		if (!app.selectedNodeLiveEditable()) {
			app.setStatus("live edit: selected node already started");
			return;
		}
	}
	if (loadEditorBuffer(app)) {
		app.editor.mode = "insert";
	}
}

function loadEditorBuffer(app: App): boolean {
	const field = app.editor.field;
	let value: string;
	switch (field) {
		case "prompt":
		case "title":
		case "review-instructions": {
			const node = app.selectedNode();
			if (node === undefined) {
				return false;
			}
			value = editableFieldValue(node, field);
			break;
		}
		case "variable-name": {
			const variable = app.selectedVariableRef();
			if (variable === undefined) {
				return false;
			}
			value = variable.name;
			break;
		}
		case "variable-prompt": {
			const variable = app.selectedVariableRef();
			if (variable === undefined) {
				return false;
			}
			value = variable.prompt;
			break;
		}
	}
	app.editor.buffer = value;
	app.editor.cursor = app.editor.buffer.length;
	app.editor.preferredColumn = undefined;
	return true;
}

function commitInsert(app: App): void {
	commitActiveEdit(app);
}

/** Commit an in-progress field before changing selection or opening a menu. */
export function commitActiveEdit(app: App): boolean {
	if (app.editor.mode !== "insert") return true;
	if (!saveEditorBuffer(app)) return false;
	app.editor.mode = "normal";
	app.syncLiveRunTree();
	return true;
}

function switchInsertField(app: App): void {
	if (!saveEditorBuffer(app)) {
		return;
	}
	app.editor.field = fieldToggle(app.editor.field);
	if (app.liveEditing() && fieldIsVariable(app.editor.field)) {
		app.editor.field = "prompt";
	}
	if (!loadEditorBuffer(app)) {
		app.editor.mode = "normal";
	}
}

/**
 * Persist the edit buffer back into the selected node/variable. Returns false
 * only when an invalid variable name blocks the save; an unchanged buffer or a
 * missing target is a successful no-op. Each field owns its own
 * change-check -> validate -> record-undo -> write sequence.
 */
function saveEditorBuffer(app: App): boolean {
	const buffer = app.editor.buffer;
	switch (app.editor.field) {
		case "prompt": {
			if (app.liveEditing() && !app.selectedNodeLiveEditable()) {
				app.setStatus("live edit: selected node already started");
				return false;
			}
			const node = app.selectedNode();
			if (node === undefined) {
				return true;
			}
			if (editableFieldValue(node, "prompt") === buffer) {
				return true;
			}
			app.recordUndo();
			const target = selectedNodeMut(app);
			if (target !== undefined) {
				setEditablePromptField(target, buffer);
			}
			break;
		}
		case "title": {
			if (app.liveEditing() && !app.selectedNodeLiveEditable()) {
				app.setStatus("live edit: selected node already started");
				return false;
			}
			const node = app.selectedNode();
			if (node === undefined) {
				return true;
			}
			if (node.title === titleValue(buffer)) {
				return true;
			}
			app.recordUndo();
			const target = selectedNodeMut(app);
			if (target !== undefined) {
				target.title = titleValue(buffer);
			}
			break;
		}
		case "review-instructions": {
			if (app.liveEditing() && !app.selectedNodeLiveEditable()) {
				app.setStatus("live edit: selected node already started");
				return false;
			}
			const node = app.selectedNode();
			if (node === undefined || node.blockType !== "prompt") return true;
			const instructions = nonEmptyField(buffer);
			if (node.review?.instructions === instructions) return true;
			app.recordUndo();
			const target = selectedNodeMut(app);
			if (target !== undefined) {
				const review = target.review ?? { maxRetries: DEFAULT_MAX_RETRIES };
				target.review = { ...review, instructions };
			}
			break;
		}
		case "variable-name": {
			if (app.liveEditing()) {
				app.setStatus("live edit: variables cannot change while work is running");
				return false;
			}
			const variable = app.selectedVariableRef();
			if (variable === undefined) {
				return true;
			}
			if (variable.name === buffer.trim()) {
				return true;
			}
			if (!validateVariableNameEdit(app, buffer)) {
				return false;
			}
			app.recordUndo();
			const target = app.selectedVariableRef();
			if (target !== undefined) {
				target.name = buffer.trim();
			}
			app.resetVariableEvaluations();
			break;
		}
		case "variable-prompt": {
			if (app.liveEditing()) {
				app.setStatus("live edit: variables cannot change while work is running");
				return false;
			}
			const variable = app.selectedVariableRef();
			if (variable === undefined) {
				return true;
			}
			if (variable.prompt === buffer) {
				return true;
			}
			app.recordUndo();
			const target = app.selectedVariableRef();
			if (target !== undefined) {
				target.prompt = buffer;
			}
			app.resetVariableEvaluations();
			break;
		}
	}
	return true;
}

function validateVariableNameEdit(app: App, buffer: string): boolean {
	const name = buffer.trim();
	if (!isVariableName(name)) {
		app.setStatus(
			`invalid variable name \`${name}\`: use letters, numbers, and _, starting with a letter or _`,
		);
		return false;
	}
	const selected = app.selectedVariable;
	const duplicate = app.tree.variables.some(
		(variable, index) => index !== selected && variable.name === name,
	);
	if (duplicate) {
		app.setStatus(`duplicate variable \`%${name}\``);
		return false;
	}
	return true;
}

export function editableFieldValue(node: Node, field: Field): string {
	switch (field) {
		case "title":
			return node.title ?? "";
		case "prompt":
			switch (node.blockType) {
				case "if":
					return node.condition ?? "";
				case "switch":
					return node.switchRef ?? "";
				case "prompt":
				case "goto":
					return node.prompt;
			}
			break;
		case "review-instructions":
			return node.blockType === "prompt" ? (node.review?.instructions ?? "") : "";
		case "variable-name":
		case "variable-prompt":
			return "";
	}
}

function setEditablePromptField(node: Node, buffer: string): void {
	switch (node.blockType) {
		case "if":
			node.condition = nonEmptyField(buffer);
			break;
		case "switch":
			node.switchRef = nonEmptyField(buffer);
			break;
		case "prompt":
		case "goto":
			node.prompt = buffer;
			break;
	}
}

function addVariable(app: App): void {
	app.recordUndo();
	const index = app.tree.addVariable();
	app.selectedVariable = index;
	app.editor.field = "variable-name";
	app.resetVariableEvaluations();
	enterInsert(app);
	const name = app.selectedVariableRef()?.name ?? "?";
	app.setStatus(`added variable %${name}`);
}

function deleteVariable(app: App): void {
	const index = app.selectedVariable;
	if (index === undefined) {
		app.setStatus("no variable selected");
		return;
	}
	app.recordUndo();
	const variable = app.tree.deleteVariable(index);
	if (variable === undefined) {
		app.clampSelectedVariable();
		app.setStatus("no variable selected");
		return;
	}
	app.clampSelectedVariable();
	app.resetVariableEvaluations();
	app.setStatus(`deleted variable %${variable.name}`);
}

function cycleVariableType(app: App): void {
	const index = app.selectedVariable;
	if (index === undefined) {
		app.setStatus("no variable selected");
		return;
	}
	app.recordUndo();
	const kind = app.tree.cycleVariableType(index);
	if (kind === undefined) {
		app.clampSelectedVariable();
		app.setStatus("no variable selected");
		return;
	}
	app.resetVariableEvaluations();
	const name = app.selectedVariableRef()?.name ?? "?";
	app.setStatus(`variable %${name} type ${kind}`);
}

function editVariableName(app: App): void {
	if (app.selectedVariableRef() === undefined) {
		app.setStatus("no variable selected");
		return;
	}
	app.editor.field = "variable-name";
	enterInsert(app);
}

function editVariablePrompt(app: App): void {
	if (app.selectedVariableRef() === undefined) {
		app.setStatus("no variable selected");
		return;
	}
	app.editor.field = "variable-prompt";
	enterInsert(app);
}

function moveVariableSelection(app: App, delta: number): void {
	if (app.tree.variables.length === 0) {
		app.selectedVariable = undefined;
		app.setStatus("no variables defined");
		return;
	}
	const len = app.tree.variables.length;
	const current = app.selectedVariable ?? 0;
	const next = Math.min(Math.max(current + delta, 0), len - 1);
	app.selectedVariable = next;
	app.detailScroll = 0;
	app.scrollSelectedVariableIntoView();
	if (fieldIsVariable(app.editor.field)) {
		app.editor.field = "variable-prompt";
	}
	const variable = app.tree.variables[next];
	if (variable !== undefined) {
		app.setStatus(`selected variable %${variable.name} (${variable.kind})`);
	}
}

function nonEmptyField(buffer: string): string | undefined {
	return buffer.trim() === "" ? undefined : buffer;
}

function titleValue(buffer: string): string | undefined {
	const trimmed = buffer.trim();
	return trimmed === "" ? undefined : trimmed;
}

// --- text editing -----------------------------------------------------------
//
// Cursor positions are UTF-16 code-unit offsets into `buffer`; boundary
// handling keeps the cursor out of the middle of a surrogate pair.

export function insertChar(editor: EditorState, c: string): void {
	editor.cursor = clampBoundary(editor.buffer, editor.cursor);
	editor.buffer = editor.buffer.slice(0, editor.cursor) + c + editor.buffer.slice(editor.cursor);
	editor.cursor += c.length;
	resetPreferredColumn(editor);
}

/** Insert pasted text at the cursor. Newlines and tabs are kept verbatim. */
export function paste(app: App, text: string): void {
	const editor = app.editor;
	editor.cursor = clampBoundary(editor.buffer, editor.cursor);
	editor.buffer = editor.buffer.slice(0, editor.cursor) + text + editor.buffer.slice(editor.cursor);
	editor.cursor += text.length;
	resetPreferredColumn(editor);
}

export function deleteBefore(editor: EditorState): void {
	editor.cursor = clampBoundary(editor.buffer, editor.cursor);
	const prev = prevChar(editor.buffer, editor.cursor);
	if (prev === undefined) {
		return;
	}
	editor.buffer = editor.buffer.slice(0, prev[0]) + editor.buffer.slice(editor.cursor);
	editor.cursor = prev[0];
	resetPreferredColumn(editor);
}

export function deleteAfter(editor: EditorState): void {
	editor.cursor = clampBoundary(editor.buffer, editor.cursor);
	const next = nextChar(editor.buffer, editor.cursor);
	if (next === undefined) {
		return;
	}
	const end = editor.cursor + next[1].length;
	editor.buffer = editor.buffer.slice(0, editor.cursor) + editor.buffer.slice(end);
	resetPreferredColumn(editor);
}

export function deleteWordBefore(editor: EditorState): void {
	editor.cursor = clampBoundary(editor.buffer, editor.cursor);
	const start = prevWordBoundary(editor.buffer, editor.cursor);
	editor.buffer = editor.buffer.slice(0, start) + editor.buffer.slice(editor.cursor);
	editor.cursor = start;
	resetPreferredColumn(editor);
}

export function deleteWordAfter(editor: EditorState): void {
	editor.cursor = clampBoundary(editor.buffer, editor.cursor);
	const end = nextWordBoundary(editor.buffer, editor.cursor);
	editor.buffer = editor.buffer.slice(0, editor.cursor) + editor.buffer.slice(end);
	resetPreferredColumn(editor);
}

export function deleteCurrentLine(editor: EditorState): void {
	editor.cursor = clampBoundary(editor.buffer, editor.cursor);
	if (editor.buffer.length === 0) {
		return;
	}

	const start = lineStart(editor.buffer, editor.cursor);
	const end = lineEnd(editor.buffer, editor.cursor);
	let rangeStart: number;
	let rangeEnd: number;
	let newCursor: number;
	if (end < editor.buffer.length) {
		rangeStart = start;
		rangeEnd = nextBoundary(editor.buffer, end);
		newCursor = start;
	} else if (start > 0) {
		const beforeNewline = start - 1;
		rangeStart = beforeNewline;
		rangeEnd = end;
		newCursor = beforeNewline;
	} else {
		rangeStart = start;
		rangeEnd = end;
		newCursor = start;
	}

	editor.buffer = editor.buffer.slice(0, rangeStart) + editor.buffer.slice(rangeEnd);
	editor.cursor = Math.min(newCursor, editor.buffer.length);
	resetPreferredColumn(editor);
}

export function deleteToLineStart(editor: EditorState): void {
	editor.cursor = clampBoundary(editor.buffer, editor.cursor);
	const start = lineStart(editor.buffer, editor.cursor);
	editor.buffer = editor.buffer.slice(0, start) + editor.buffer.slice(editor.cursor);
	editor.cursor = start;
	resetPreferredColumn(editor);
}

export function deleteToLineEnd(editor: EditorState): void {
	editor.cursor = clampBoundary(editor.buffer, editor.cursor);
	const end = lineEnd(editor.buffer, editor.cursor);
	if (editor.cursor < end) {
		editor.buffer = editor.buffer.slice(0, editor.cursor) + editor.buffer.slice(end);
	} else if (end < editor.buffer.length) {
		const next = nextBoundary(editor.buffer, editor.cursor);
		editor.buffer = editor.buffer.slice(0, editor.cursor) + editor.buffer.slice(next);
	}
	resetPreferredColumn(editor);
}

export function moveLeft(editor: EditorState): void {
	editor.cursor = clampBoundary(editor.buffer, editor.cursor);
	const prev = prevChar(editor.buffer, editor.cursor);
	if (prev !== undefined) {
		editor.cursor = prev[0];
	}
	resetPreferredColumn(editor);
}

export function moveRight(editor: EditorState): void {
	editor.cursor = nextBoundary(editor.buffer, editor.cursor);
	resetPreferredColumn(editor);
}

export function moveWordLeft(editor: EditorState): void {
	editor.cursor = prevWordBoundary(editor.buffer, editor.cursor);
	resetPreferredColumn(editor);
}

export function moveWordRight(editor: EditorState): void {
	editor.cursor = nextWordBoundary(editor.buffer, editor.cursor);
	resetPreferredColumn(editor);
}

export function moveUp(editor: EditorState): void {
	const column = editor.preferredColumn ?? currentColumn(editor.buffer, editor.cursor);
	editor.cursor = moveVertical(editor.buffer, editor.cursor, column, -1);
	editor.preferredColumn = column;
}

export function moveDown(editor: EditorState): void {
	const column = editor.preferredColumn ?? currentColumn(editor.buffer, editor.cursor);
	editor.cursor = moveVertical(editor.buffer, editor.cursor, column, 1);
	editor.preferredColumn = column;
}

export function moveToLineStart(editor: EditorState): void {
	editor.cursor = lineStart(editor.buffer, editor.cursor);
	resetPreferredColumn(editor);
}

export function moveToLineEnd(editor: EditorState): void {
	editor.cursor = lineEnd(editor.buffer, editor.cursor);
	resetPreferredColumn(editor);
}

export function moveToBufferStart(editor: EditorState): void {
	editor.cursor = 0;
	resetPreferredColumn(editor);
}

export function moveToBufferEnd(editor: EditorState): void {
	editor.cursor = editor.buffer.length;
	resetPreferredColumn(editor);
}

function resetPreferredColumn(editor: EditorState): void {
	editor.preferredColumn = undefined;
}

function isHighSurrogate(code: number | undefined): boolean {
	return code !== undefined && code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number | undefined): boolean {
	return code !== undefined && code >= 0xdc00 && code <= 0xdfff;
}

function isCharBoundary(text: string, index: number): boolean {
	if (index <= 0 || index >= text.length) {
		return true;
	}
	return !(isLowSurrogate(text.charCodeAt(index)) && isHighSurrogate(text.charCodeAt(index - 1)));
}

function clampBoundary(text: string, index: number): number {
	let clamped = Math.min(index, text.length);
	while (clamped > 0 && !isCharBoundary(text, clamped)) {
		clamped -= 1;
	}
	return clamped;
}

function prevChar(text: string, index: number): [number, string] | undefined {
	const at = clampBoundary(text, index);
	if (at === 0) {
		return undefined;
	}
	let start = at - 1;
	if (isLowSurrogate(text.charCodeAt(start)) && isHighSurrogate(text.charCodeAt(start - 1))) {
		start -= 1;
	}
	return [start, text.slice(start, at)];
}

function nextChar(text: string, index: number): [number, string] | undefined {
	const at = clampBoundary(text, index);
	const code = text.codePointAt(at);
	if (code === undefined) {
		return undefined;
	}
	return [at, String.fromCodePoint(code)];
}

function nextBoundary(text: string, index: number): number {
	const at = clampBoundary(text, index);
	const next = nextChar(text, at);
	return next !== undefined ? at + next[1].length : text.length;
}

function lineStart(text: string, cursor: number): number {
	const at = clampBoundary(text, cursor);
	const newline = text.lastIndexOf("\n", at - 1);
	return at === 0 ? 0 : newline >= 0 ? newline + 1 : 0;
}

function lineEnd(text: string, cursor: number): number {
	const at = clampBoundary(text, cursor);
	const newline = text.indexOf("\n", at);
	return newline >= 0 ? newline : text.length;
}

function currentColumn(text: string, cursor: number): number {
	const at = clampBoundary(text, cursor);
	return [...text.slice(lineStart(text, at), at)].length;
}

function cursorForColumn(text: string, start: number, column: number): number {
	let cursor = start;
	let currentCol = 0;
	let offset = start;
	while (offset < text.length) {
		const code = text.codePointAt(offset);
		if (code === undefined) {
			break;
		}
		const ch = String.fromCodePoint(code);
		if (ch === "\n" || currentCol === column) {
			return offset;
		}
		cursor = offset + ch.length;
		offset += ch.length;
		currentCol += 1;
	}
	return cursor;
}

function moveVertical(text: string, cursor: number, column: number, direction: number): number {
	const at = clampBoundary(text, cursor);
	const start = lineStart(text, at);
	if (direction < 0) {
		if (start === 0) {
			return at;
		}
		const previousEnd = start - 1;
		const previousStart = lineStart(text, previousEnd);
		return cursorForColumn(text, previousStart, column);
	}
	const end = lineEnd(text, at);
	if (end >= text.length) {
		return at;
	}
	return cursorForColumn(text, end + 1, column);
}

function prevWordBoundary(text: string, cursor: number): number {
	let at = clampBoundary(text, cursor);

	for (;;) {
		const prev = prevChar(text, at);
		if (prev === undefined || !isWhitespace(prev[1])) {
			break;
		}
		at = prev[0];
	}

	const boundary = prevChar(text, at);
	if (boundary === undefined) {
		return 0;
	}
	const word = isWordChar(boundary[1]);
	for (;;) {
		const prev = prevChar(text, at);
		if (prev === undefined || isWhitespace(prev[1]) || isWordChar(prev[1]) !== word) {
			break;
		}
		at = prev[0];
	}
	return at;
}

function nextWordBoundary(text: string, cursor: number): number {
	let at = clampBoundary(text, cursor);

	for (;;) {
		const next = nextChar(text, at);
		if (next === undefined || !isWhitespace(next[1])) {
			break;
		}
		at += next[1].length;
	}

	const boundary = nextChar(text, at);
	if (boundary === undefined) {
		return text.length;
	}
	const word = isWordChar(boundary[1]);
	for (;;) {
		const next = nextChar(text, at);
		if (next === undefined || isWhitespace(next[1]) || isWordChar(next[1]) !== word) {
			break;
		}
		at += next[1].length;
	}
	return at;
}

function isWhitespace(ch: string): boolean {
	return /\s/u.test(ch);
}

function isWordChar(ch: string): boolean {
	return ch === "_" || /[\p{L}\p{N}]/u.test(ch);
}

// --- blocker picker --------------------------------------------------------

function openPicker(app: App, kind: "blocker" | "remove-blocker" = "blocker"): void {
	if (app.selected === undefined) {
		return;
	}
	app.editor.picker = {
		kind: { kind },
		query: "",
		matches: [],
		index: 0,
	};
	refreshMatches(app);
}

function refreshMatches(app: App): void {
	const selected = app.selected;
	if (selected === undefined) {
		return;
	}
	const kind = app.editor.picker?.kind ?? { kind: "blocker" as const };
	const query = app.editor.picker?.query.toLowerCase() ?? "";

	let matches: PickerItem[];
	switch (kind.kind) {
		case "blocker":
			matches = blockerMatches(app, selected, query);
			break;
		case "remove-blocker":
			matches = removableBlockerMatches(app, selected, query);
			break;
		case "variable":
			matches = variableMatches(app, query);
			break;
	}

	const picker = app.editor.picker;
	if (picker !== undefined) {
		picker.index = Math.min(picker.index, Math.max(0, matches.length - 1));
		picker.matches = matches;
	}
}

function confirmPicker(app: App): void {
	const selected = app.selected;
	if (selected === undefined) {
		app.editor.picker = undefined;
		return;
	}
	const picker = app.editor.picker;
	if (picker === undefined) {
		return;
	}
	const item = picker.matches[picker.index];
	if (item === undefined) {
		app.editor.picker = undefined;
		return;
	}
	if (item.kind === "variable") {
		confirmVariablePicker(app, item.name);
		return;
	}
	const blocker = item.blocker;
	if (picker.kind.kind === "remove-blocker") {
		app.recordUndo();
		app.tree.removeBlocker(selected, blocker);
		app.syncLiveRunTree();
		app.setStatus(`removed blocker ${blocker}`);
		app.editor.picker = undefined;
		return;
	}
	app.recordUndo();
	try {
		app.tree.addBlocker(selected, blocker);
		app.syncLiveRunTree();
		app.setStatus(`blocked ${selected} by ${blocker}`);
	} catch (error) {
		app.setStatus(errorText(error));
	}
	app.editor.picker = undefined;
}

function blockerMatches(app: App, selected: NodeId, query: string): PickerItem[] {
	const existing: Blocker[] = app.tree.get(selected)?.blockers ?? [];

	const matches: PickerItem[] = [];
	if (!existing.includes(ALL_BLOCKER) && "all".includes(query)) {
		matches.push({ kind: "blocker", blocker: ALL_BLOCKER });
	}
	for (const n of app.tree.nodes) {
		if (n.id === selected || existing.includes(n.id)) {
			continue;
		}
		const matchesQuery =
			query === "" ||
			n.id.toLowerCase().includes(query) ||
			(n.title?.toLowerCase().includes(query) ?? false);
		if (matchesQuery) {
			matches.push({ kind: "blocker", blocker: n.id });
		}
	}
	return matches;
}

function removableBlockerMatches(app: App, selected: NodeId, query: string): PickerItem[] {
	return (app.tree.get(selected)?.blockers ?? [])
		.filter((blocker) => {
			if (query === "") return true;
			if (blocker.toLowerCase().includes(query)) return true;
			const node = blocker === ALL_BLOCKER ? undefined : app.tree.get(blocker);
			return node?.title?.toLowerCase().includes(query) ?? false;
		})
		.map((blocker) => ({ kind: "blocker" as const, blocker }));
}

function variableMatches(app: App, query: string): PickerItem[] {
	return app.tree.variables
		.filter(
			(variable) =>
				query === "" ||
				variable.name.toLowerCase().includes(query) ||
				variable.kind.includes(query),
		)
		.map((variable) => ({ kind: "variable" as const, name: variable.name }));
}

function openVariablePickerAtCursor(app: App): void {
	if (app.tree.variables.length === 0) {
		return;
	}
	const cursor = app.editor.cursor;
	const start = Math.max(0, cursor - 1);
	app.editor.picker = {
		kind: { kind: "variable", start },
		query: "",
		matches: [],
		index: 0,
	};
	refreshMatches(app);
}

function variablePickerInsert(app: App, c: string): void {
	const kind = app.editor.picker?.kind;
	if (kind?.kind !== "variable") {
		return;
	}
	if (app.editor.cursor < kind.start + 1) {
		app.editor.picker = undefined;
		return;
	}
	insertChar(app.editor, c);
	updateVariableQuery(app, kind.start);
}

function variablePickerBackspace(app: App): void {
	const kind = app.editor.picker?.kind;
	if (kind?.kind !== "variable") {
		return;
	}
	if (app.editor.cursor <= kind.start + 1) {
		app.editor.picker = undefined;
		return;
	}
	deleteBefore(app.editor);
	updateVariableQuery(app, kind.start);
}

function updateVariableQuery(app: App, start: number): void {
	const cursor = Math.min(app.editor.cursor, app.editor.buffer.length);
	const queryStart = Math.min(start + 1, cursor);
	const query = app.editor.buffer.slice(queryStart, cursor);
	const picker = app.editor.picker;
	if (picker !== undefined) {
		picker.query = query;
	}
	refreshMatches(app);
}

function confirmVariablePicker(app: App, name: string): void {
	const kind = app.editor.picker?.kind;
	if (kind?.kind !== "variable") {
		return;
	}
	const start = kind.start;
	const end = Math.min(app.editor.cursor, app.editor.buffer.length);
	if (
		start <= end &&
		isCharBoundary(app.editor.buffer, start) &&
		isCharBoundary(app.editor.buffer, end)
	) {
		app.editor.buffer =
			app.editor.buffer.slice(0, start) + `%${name}` + app.editor.buffer.slice(end);
		app.editor.cursor = start + name.length + 1;
		resetPreferredColumn(app.editor);
	}
	app.editor.picker = undefined;
}

function isVariableQueryChar(ch: string): boolean {
	return /^[a-zA-Z0-9_]$/.test(ch);
}

// --- helpers ---------------------------------------------------------------

function selectedNodeMut(app: App): Node | undefined {
	const id = app.selected;
	return id !== undefined ? app.tree.get(id) : undefined;
}

function selectAndInsert(app: App, id: NodeId): void {
	app.selected = id;
	app.editor.field = "prompt";
	enterInsert(app);
}

function pruneRuntimeState(app: App): void {
	app.runView.retainExisting(app.tree);
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
