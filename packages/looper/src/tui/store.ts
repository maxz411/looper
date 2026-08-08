// TUI application state and update logic. The view never contains business logic:
// it mutates the `Tree` only through `tree.ts` edit ops and drives runs through
// the `run.ts` command channel.
//
// This is the port of src/tui/app.rs. Rendering is React/Ink; this store is
// framework-free and views subscribe through `subscribe`/`version`.

import { writeFileSync } from "node:fs";

import type { AgentEvent } from "../agent/types.ts";
import * as checkpoint from "../checkpoint.ts";
import { engagementLabel } from "../engagement.ts";
import {
	pendingVariableMap,
	run as runTree,
	runPlanned,
	RunState,
	statePathFor,
	type Command,
	type NodePhase,
	type NodeStatus,
	type RunEvent,
	type VariableEvaluation,
} from "../run.ts";
import {
	Tree,
	type AgentKind,
	type Blocker,
	type Node,
	type NodeId,
	type Variable,
} from "../tree.ts";
import { Channel } from "../util/channel.ts";
import * as graph from "./graph.ts";
import { type Key } from "./keys.ts";
import type { Rect } from "./graph.ts";

export type Mode = "editor" | "runner" | "review";

export type EditMode = "normal" | "insert";

export type Field = "prompt" | "title" | "variable-name" | "variable-prompt";

export function fieldIsVariable(field: Field): boolean {
	return field === "variable-name" || field === "variable-prompt";
}

/**
 * Switch to the sibling field in the same group: node prompt <-> title, or
 * variable name <-> prompt.
 */
export function fieldToggle(field: Field): Field {
	switch (field) {
		case "prompt":
			return "title";
		case "title":
			return "prompt";
		case "variable-name":
			return "variable-prompt";
		case "variable-prompt":
			return "variable-name";
	}
}

export type PendingCommand = "add" | "delete" | "run" | "variable";

export type Dir = "up" | "down" | "left" | "right";

export type LineKind = "assistant" | "activity" | "error" | "system" | "info";

export interface Transcript {
	node: NodeId;
	text: string;
	kind: LineKind;
}

/** Inline autocomplete state. */
export type PickerKind = { kind: "blocker" } | { kind: "variable"; start: number };

export type PickerItem = { kind: "blocker"; blocker: Blocker } | { kind: "variable"; name: string };

export interface Picker {
	kind: PickerKind;
	query: string;
	matches: PickerItem[];
	index: number;
}

export interface EditorState {
	mode: EditMode;
	field: Field;
	buffer: string;
	cursor: number;
	preferredColumn: number | undefined;
	pending: PendingCommand | undefined;
	picker: Picker | undefined;
	grabbed: NodeId | undefined;
}

export const defaultEditorState = (): EditorState => ({
	mode: "normal",
	field: "prompt",
	buffer: "",
	cursor: 0,
	preferredColumn: undefined,
	pending: undefined,
	picker: undefined,
	grabbed: undefined,
});

interface RunHandle {
	commands: Channel<Command>;
}

/** A point-in-time editor snapshot for undo. */
interface EditorSnapshot {
	tree: Tree;
	selected: NodeId | undefined;
	selectedVariable: number | undefined;
}

/**
 * The TUI's projection of a run. The run task owns the authoritative `RunState`
 * and only emits `RunEvent`s, so these four maps are a mirror — grouped here so
 * their reset/retain invariants live in one place rather than being re-derived
 * at each call site.
 */
export class RunView {
	statuses: Map<NodeId, NodeStatus>;
	phases = new Map<NodeId, NodePhase>();
	branches = new Map<NodeId, string>();
	variables: Map<string, VariableEvaluation>;

	/**
	 * A fresh view for `tree`: every node pending, no phases/branches yet, every
	 * declared variable seeded pending.
	 */
	constructor(tree: Tree) {
		this.statuses = new Map(tree.nodes.map((n) => [n.id, "pending" as NodeStatus]));
		this.variables = pendingVariableMap(tree);
	}

	statusOf(id: NodeId): NodeStatus {
		return this.statuses.get(id) ?? "pending";
	}

	/**
	 * Sync per-node state after a structural edit: surviving nodes keep their
	 * status/phase/branch, removed nodes are dropped, and new nodes start
	 * pending. Variables are re-seeded for the edited tree.
	 */
	retainExisting(tree: Tree): void {
		for (const map of [this.statuses, this.phases, this.branches] as Array<Map<NodeId, unknown>>) {
			for (const id of [...map.keys()]) {
				if (tree.get(id) === undefined) map.delete(id);
			}
		}
		for (const node of tree.nodes) {
			if (!this.statuses.has(node.id)) this.statuses.set(node.id, "pending");
		}
		this.variables = pendingVariableMap(tree);
	}

	/** Re-seed variable evaluations to pending (after a retry or a variable edit). */
	resetVariables(tree: Tree): void {
		this.variables = pendingVariableMap(tree);
	}

	/** On interrupt: anything still running falls back to pending and phases clear. */
	clearRunning(): void {
		for (const [id, status] of this.statuses) {
			if (status === "running") this.statuses.set(id, "pending");
		}
		this.phases.clear();
	}
}

/** Handlers the editor/review modules register so the store can dispatch to them
 * without circular imports at module-load time. */
export interface ModeHandlers {
	editorOnKey(app: App, key: Key): void;
	editorPaste(app: App, text: string): void;
	reviewOnKey(app: App, key: Key): void;
	reviewOnPaste(app: App, text: string): void;
}

export class App {
	tree: Tree;
	path: string | undefined;
	defaultAgent: AgentKind;
	mode: Mode = "editor";
	selected: NodeId | undefined;
	selectedVariable: number | undefined;
	showTitles = false;
	/**
	 * When set, the focused content is rendered borderless and full-width so
	 * native terminal selection/copy stays clean.
	 */
	selectMode = false;
	selectScroll = 0;
	status = "ready";
	editor: EditorState = defaultEditorState();
	private undoStack: EditorSnapshot[] = [];
	runView: RunView;
	transcript: Transcript[] = [];
	transcriptScroll = 0;
	/** Review-mode state; owned and shaped by tui/review. */
	review: unknown;
	checkpoint: checkpoint.Checkpoint | undefined;
	restoreModal = false;
	quitConfirmModal = false;
	/** When set, the runner is capturing a steering message for `selected`. */
	steer: string | undefined;
	/**
	 * While true, selection follows whichever node most recently started; any
	 * manual navigation turns it off so the user can pin a node.
	 */
	follow = true;
	private run: RunHandle | undefined;
	/** Scroll offset (x, y) into the virtual graph canvas. */
	graphScroll: [number, number] = [0, 0];
	/** Last known full screen area, kept so scroll math can run outside render. */
	private viewportRect: Rect = graph.emptyRect();
	/** Redraw counter, advanced each tick; drives spinner animation. */
	frame = 0;
	/** When each in-flight node started (ms), for the live elapsed timer. */
	private startedAt = new Map<NodeId, number>();
	/** When the current run started (ms), for the total elapsed timer. */
	private runStarted: number | undefined;
	quit = false;

	private handlers: ModeHandlers | undefined;
	private listeners = new Set<() => void>();
	version = 0;

	constructor(tree: Tree, path: string | undefined, defaultAgent: AgentKind, startInRunner: boolean) {
		this.tree = tree;
		this.path = path;
		this.defaultAgent = defaultAgent;
		this.selected = tree.nodes[0]?.id;
		this.selectedVariable = tree.variables.length > 0 ? 0 : undefined;
		this.runView = new RunView(tree);
		if (startInRunner) {
			void this.startRun();
		}
	}

	/** Register the editor/review key handlers (called once at TUI startup). */
	setHandlers(handlers: ModeHandlers): void {
		this.handlers = handlers;
	}

	// --- view subscription ---------------------------------------------------

	subscribe = (listener: () => void): (() => void) => {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	};

	/** Signal the view layer that state changed. */
	invalidate(): void {
		this.version += 1;
		for (const listener of this.listeners) listener();
	}

	/** Advance the animation frame; called once per redraw tick. */
	tick(): void {
		this.frame = (this.frame + 1) % Number.MAX_SAFE_INTEGER;
		this.invalidate();
	}

	/**
	 * Record the current screen area so graph scroll math can run from input
	 * handlers (which do not otherwise know the terminal size).
	 */
	setViewport(area: Rect): void {
		this.viewportRect = area;
	}

	viewport(): Rect {
		return this.viewportRect;
	}

	/**
	 * The graph pane's inner rect and the laid-out card positions, given the last
	 * known viewport. Shared by scrolling and scroll-into-view.
	 */
	private graphGeometry(): [Rect, Map<NodeId, Rect>] | undefined {
		const layout = this.tree.layout();
		if (layout.cols === 0) return undefined;
		const inner = graph.screenLayout(this.viewportRect, this.tree.variables.length).graphInner;
		if (inner.width === 0 || inner.height === 0) return undefined;
		const areas = graph.nodeAreas(inner, layout, this.tree.nodes, this.showTitles);
		return [inner, areas];
	}

	/** Scroll the graph by a signed cell delta, clamped to the content bounds. */
	scrollGraph(dx: number, dy: number): void {
		const geometry = this.graphGeometry();
		if (geometry === undefined) return;
		const [inner, areas] = geometry;
		const content = graph.contentSize(areas);
		const desired: [number, number] = [
			Math.max(0, this.graphScroll[0] + dx),
			Math.max(0, this.graphScroll[1] + dy),
		];
		this.graphScroll = graph.clampScroll(desired, content, inner);
	}

	/** When following, move the selection to the node that just started. */
	private followTo(id: NodeId): void {
		if (this.follow) {
			this.selected = id;
			this.transcriptScroll = 0;
			this.scrollToSelected();
		}
	}

	/** Pan the graph so the selected node is fully visible (called after navigation). */
	scrollToSelected(): void {
		const selected = this.selected;
		if (selected === undefined) return;
		const geometry = this.graphGeometry();
		if (geometry === undefined) return;
		const [inner, areas] = geometry;
		const content = graph.contentSize(areas);
		const target = areas.get(selected);
		if (target !== undefined) {
			this.graphScroll = graph.scrollIntoView(this.graphScroll, target, inner);
		}
		this.graphScroll = graph.clampScroll(this.graphScroll, content, inner);
	}

	/** How long node `id` has been in flight (ms), if it is currently running/planning. */
	nodeElapsed(id: NodeId): number | undefined {
		const start = this.startedAt.get(id);
		return start !== undefined ? Date.now() - start : undefined;
	}

	/** How long the current run has been going (ms), if one is active. */
	runElapsed(): number | undefined {
		return this.runStarted !== undefined ? Date.now() - this.runStarted : undefined;
	}

	selectedNode(): Node | undefined {
		return this.selected !== undefined ? this.tree.get(this.selected) : undefined;
	}

	effectiveAgent(node: Node): AgentKind {
		return node.agent ?? this.defaultAgent;
	}

	statusOf(id: NodeId): NodeStatus {
		return this.runView.statusOf(id);
	}

	// --- input -------------------------------------------------------------

	onKey(key: Key): void {
		if (this.quitConfirmModal) {
			this.quitConfirmKey(key);
			return;
		}
		if (key.ctrl && key.name === "c") {
			this.requestQuit();
			return;
		}
		if (this.restoreModal) {
			this.restoreKey(key);
			return;
		}
		if (this.steer !== undefined) {
			this.steerKey(key);
			return;
		}
		if (this.selectMode) {
			this.selectKey(key);
			return;
		}
		switch (this.mode) {
			case "editor":
				this.handlers?.editorOnKey(this, key);
				break;
			case "runner":
				this.runnerKey(key);
				break;
			case "review":
				this.handlers?.reviewOnKey(this, key);
				break;
		}
	}

	/** Paste lands in the active text field; ignored outside insert/steer input. */
	onPaste(text: string): void {
		if (this.steer !== undefined) {
			this.steer += text.replace(/[\n\r]+$/, "");
		} else if (this.mode === "editor" && this.editor.mode === "insert") {
			this.handlers?.editorPaste(this, text);
		} else if (this.mode === "review") {
			this.handlers?.reviewOnPaste(this, text);
		}
	}

	enterSelectMode(): void {
		if (this.selected === undefined) {
			this.setStatus("nothing to select");
			return;
		}
		this.selectMode = true;
		this.selectScroll = 0;
		this.setStatus("select: native terminal copy · ↑/↓ scroll · Esc exit");
	}

	private selectKey(key: Key): void {
		switch (key.name) {
			case "esc":
			case "c":
			case "q":
				this.selectMode = false;
				this.setStatus("ready");
				break;
			case "up":
			case "k":
				this.selectScroll = Math.max(0, this.selectScroll - 1);
				break;
			case "down":
			case "j":
				this.selectScroll += 1;
				break;
			case "pageup":
				this.selectScroll = Math.max(0, this.selectScroll - 10);
				break;
			case "pagedown":
				this.selectScroll += 10;
				break;
			case "home":
				this.selectScroll = 0;
				break;
		}
	}

	/** The focused node's content as plain text, for the borderless select view. */
	selectText(): string {
		const node = this.selectedNode();
		if (node === undefined) return "";
		let out = `id: ${node.id}\n`;
		if (node.title !== undefined) {
			out += `title: ${node.title}\n`;
		}
		out += `agent: ${this.effectiveAgent(node)}\n`;
		out += `engagement: ${engagementLabel(node.engagement)}\n`;
		const blockers = node.blockers.length === 0 ? "none" : node.blockers.join(", ");
		out += `blockers: ${blockers}\n\nprompt:\n`;
		switch (node.blockType) {
			case "prompt":
			case "goto":
				out += node.prompt.replace(/\s+$/, "");
				break;
			case "if":
				out += `condition: ${node.condition ?? ""}\nthen_target: ${node.thenTarget ?? "continue"}\nelse_target: ${node.elseTarget ?? "continue"}`;
				break;
			case "switch": {
				out += `switch: ${node.switchRef ?? ""}\ndefault_target: ${node.defaultTarget ?? "continue"}`;
				for (const switchCase of node.switchCases) {
					out += `\ncase ${JSON.stringify(switchCase.value)} -> ${switchCase.target}`;
				}
				break;
			}
		}

		const transcript = this.transcript
			.filter((t) => t.node === this.selected)
			.map((t) => t.text);
		if (transcript.length > 0) {
			out += "\n\n--- transcript ---\n";
			out += transcript.join("\n");
		}
		return out;
	}

	private runnerKey(key: Key): void {
		switch (key.name) {
			case "q":
				this.requestQuit();
				break;
			case "e":
				this.mode = "editor";
				if (this.hasInFlightWork()) {
					this.setStatus("live edit: add nodes or edit prompts that have not started");
				} else {
					this.setStatus("editor");
				}
				break;
			case "c":
				this.enterSelectMode();
				break;
			case "x":
				this.interruptRun();
				break;
			case "R":
				if (this.selected !== undefined) {
					this.sendCommand({ kind: "retry", id: this.selected });
					this.runView.resetVariables(this.tree);
					this.setStatus("retrying node");
				}
				break;
			case "s":
				this.beginSteer();
				break;
			case "f": {
				this.follow = !this.follow;
				if (this.follow) {
					// Jump to a running node immediately so following takes effect.
					for (const [id, status] of this.runView.statuses) {
						if (status === "running") {
							this.selected = id;
							this.scrollToSelected();
							break;
						}
					}
					this.setStatus("following running node");
				} else {
					this.setStatus("follow off");
				}
				break;
			}
			case "pageup":
				this.scrollTranscript(10);
				break;
			case "pagedown":
				this.scrollTranscript(-10);
				break;
			case "home":
				this.scrollTranscriptToTop();
				break;
			case "end":
				this.transcriptScroll = 0;
				break;
			case "j":
			case "down":
				this.moveSelection("down");
				break;
			case "k":
			case "up":
				this.moveSelection("up");
				break;
			case "h":
			case "left":
				this.moveSelection("left");
				break;
			case "l":
			case "right":
				this.moveSelection("right");
				break;
		}
	}

	/** Open the steer input for the selected node, if it is currently running. */
	private beginSteer(): void {
		const id = this.selected;
		if (id !== undefined && this.statusOf(id) === "running") {
			this.steer = "";
			this.setStatus(`steer ${id}: type a message · Enter send · Esc cancel`);
		} else if (id !== undefined) {
			this.setStatus("can only steer a running node");
		} else {
			this.setStatus("select a running node to steer");
		}
	}

	private steerKey(key: Key): void {
		switch (key.name) {
			case "esc":
				this.steer = undefined;
				this.setStatus("steer cancelled");
				break;
			case "enter":
				this.submitSteer();
				break;
			case "backspace":
				if (this.steer !== undefined) {
					this.steer = this.steer.slice(0, -1);
				}
				break;
			default:
				if (key.char !== undefined && !key.ctrl && !key.meta) {
					this.steer = (this.steer ?? "") + key.char;
				}
				break;
		}
	}

	private submitSteer(): void {
		const raw = this.steer;
		this.steer = undefined;
		if (raw === undefined) return;
		const steerMessage = raw.trim();
		const id = this.selected;
		if (id === undefined) {
			this.setStatus("no node selected to steer");
			return;
		}
		if (steerMessage === "") {
			this.setStatus("steer cancelled (empty)");
			return;
		}
		this.sendCommand({ kind: "steer", id, message: steerMessage });
		this.setStatus(`steered ${id}`);
	}

	private restoreKey(key: Key): void {
		switch (key.name) {
			case "r":
			case "y":
			case "enter":
				void this.restoreCheckpoint();
				break;
			case "n":
			case "esc":
				this.keepChanges();
				break;
		}
	}

	requestQuit(): void {
		if (this.hasInFlightWork()) {
			this.quitConfirmModal = true;
			this.setStatus("run in progress; confirm quit?");
			return;
		}
		this.confirmQuit();
	}

	private confirmQuit(): void {
		this.quitConfirmModal = false;
		this.stopRun();
		this.quit = true;
	}

	private cancelQuit(): void {
		this.quitConfirmModal = false;
		this.setStatus("quit canceled");
	}

	private quitConfirmKey(key: Key): void {
		if (key.ctrl && key.name === "c") {
			this.confirmQuit();
			return;
		}
		switch (key.name) {
			case "q":
			case "y":
			case "enter":
				this.confirmQuit();
				break;
			case "n":
			case "esc":
				this.cancelQuit();
				break;
		}
	}

	hasInFlightWork(): boolean {
		for (const status of this.runView.statuses.values()) {
			if (status === "running") return true;
		}
		for (const result of this.runView.variables.values()) {
			if (result.status === "evaluating") return true;
		}
		return false;
	}

	liveEditing(): boolean {
		return this.mode === "editor" && this.run !== undefined && this.hasInFlightWork();
	}

	nodeStarted(id: NodeId): boolean {
		return (
			this.statusOf(id) !== "pending" ||
			this.runView.phases.has(id) ||
			this.runView.branches.has(id)
		);
	}

	selectedNodeLiveEditable(): boolean {
		const id = this.selected;
		if (id === undefined) return false;
		return !this.liveEditing() || !this.nodeStarted(id);
	}

	private keepChanges(): void {
		this.restoreModal = false;
		this.checkpoint = undefined;
		if (this.run !== undefined) {
			this.sendCommand({ kind: "integrate" });
			this.setStatus("keeping changes; integrating branches");
		} else {
			this.setStatus("interrupted; checkpoint kept");
		}
	}

	private offerRestoreModal(reason: string): void {
		if (this.checkpoint !== undefined) {
			this.restoreModal = true;
			this.setStatus(`${reason}; restore checkpoint?`);
		} else {
			this.setStatus(`${reason}; no git checkpoint`);
		}
	}

	// --- run control -------------------------------------------------------

	async startRun(): Promise<void> {
		const sidecar = this.path !== undefined ? statePathFor(this.path) : undefined;
		await this.startRunWith(this.tree.clone(), sidecar, true, "planning");
	}

	async startRunNow(): Promise<void> {
		const sidecar = this.path !== undefined ? statePathFor(this.path) : undefined;
		await this.startRunWith(this.tree.clone(), sidecar, false, "running now");
	}

	async startRunHere(): Promise<void> {
		const root = this.selected;
		if (root === undefined) {
			this.setStatus("nothing selected to run from");
			return;
		}
		const tree = this.tree.rootedAt(root);
		if (tree === undefined) {
			this.setStatus(`cannot run here: node \`${root}\` no longer exists`);
			return;
		}
		await this.startRunWith(tree, undefined, false, `running from node ${root}`);
	}

	private async startRunWith(
		tree: Tree,
		sidecar: string | undefined,
		planFirst: boolean,
		statusPrefix: string,
	): Promise<void> {
		if (tree.nodes.length === 0) {
			this.setStatus("nothing to run: add a node first");
			return;
		}
		try {
			tree.validate();
		} catch (error) {
			this.setStatus(`invalid graph: ${errorText(error)}`);
			return;
		}
		this.stopRun();

		let checkpointMessage: string;
		try {
			const init = await checkpoint.create(tree.cwd);
			if (init.kind === "created") {
				checkpointMessage = `checkpoint ${checkpoint.summary(init.checkpoint)}`;
				this.checkpoint = init.checkpoint;
			} else {
				this.checkpoint = undefined;
				checkpointMessage = init.reason;
			}
		} catch (error) {
			this.setStatus(`checkpoint failed: ${errorText(error)}`);
			return;
		}

		this.runView = new RunView(this.tree);
		this.startedAt.clear();
		this.runStarted = Date.now();
		this.transcript = [];
		this.transcriptScroll = 0;

		const state = RunState.forTree(tree);
		const commands = new Channel<Command>();
		const events = (event: RunEvent) => {
			this.onRunEvent(event);
			this.invalidate();
		};
		const defaultAgent = this.defaultAgent;
		void (planFirst
			? runPlanned(tree, defaultAgent, state, events, commands, false, sidecar)
			: runTree(tree, defaultAgent, state, events, commands, false, sidecar));

		this.run = { commands };
		this.mode = "runner";
		this.setStatus(`${statusPrefix} · ${checkpointMessage}`);
		this.invalidate();
	}

	private stopRun(): void {
		const handle = this.run;
		this.run = undefined;
		if (handle !== undefined) {
			handle.commands.send({ kind: "quit" });
		}
	}

	private interruptRun(): void {
		if (this.run === undefined) {
			this.setStatus("nothing running");
			return;
		}
		this.sendCommand({ kind: "pause" });
		this.runView.clearRunning();
		this.startedAt.clear();
		this.runStarted = undefined;
	}

	private async restoreCheckpoint(): Promise<void> {
		const saved = this.checkpoint;
		if (saved === undefined) {
			this.restoreModal = false;
			this.setStatus("no checkpoint to restore");
			return;
		}
		try {
			await checkpoint.restore(saved);
			this.restoreModal = false;
			this.checkpoint = undefined;
			this.runView.branches.clear();
			this.setStatus("restored checkpoint");
		} catch (error) {
			this.restoreModal = false;
			this.setStatus(`restore failed: ${errorText(error)}`);
		}
		this.invalidate();
	}

	private sendCommand(command: Command): void {
		this.run?.commands.send(command);
	}

	syncLiveRunTree(): void {
		if (this.run === undefined) return;
		try {
			this.tree.validate();
		} catch (error) {
			this.setStatus(`live run not updated: invalid graph after edit: ${errorText(error)}`);
			return;
		}
		this.runView.retainExisting(this.tree);
		this.sendCommand({ kind: "update-tree", tree: this.tree.clone() });
		this.setStatus("live run update queued");
	}

	onRunEvent(event: RunEvent): void {
		switch (event.kind) {
			case "plan-started":
				this.runView.statuses.set(event.id, "running");
				this.runView.phases.set(event.id, "planning");
				this.startedAt.set(event.id, Date.now());
				this.followTo(event.id);
				break;
			case "plan-finished":
				this.runView.statuses.set(event.id, "pending");
				this.runView.phases.set(event.id, "planned");
				this.startedAt.delete(event.id);
				break;
			case "plan-failed":
				this.runView.statuses.set(event.id, "pending");
				this.runView.phases.set(event.id, "plan-failed");
				this.startedAt.delete(event.id);
				break;
			case "started":
				this.runView.statuses.set(event.id, "running");
				this.runView.phases.set(event.id, "preparing");
				this.startedAt.set(event.id, Date.now());
				this.followTo(event.id);
				break;
			case "reset":
				this.runView.statuses.set(event.id, "pending");
				this.runView.phases.delete(event.id);
				this.runView.branches.delete(event.id);
				this.startedAt.delete(event.id);
				break;
			case "phase":
				this.runView.phases.set(event.id, event.phase);
				break;
			case "worktree":
				this.runView.branches.set(event.id, event.branch);
				this.pushLine(event.id, `⎇ ${event.branch}`, "system");
				break;
			case "merge": {
				const line = event.report.clean
					? `merged ${event.report.branch} (clean)`
					: `merged ${event.report.branch} — ${event.report.conflicts.length} conflicts, resolving`;
				this.pushLine(event.id, line, "info");
				break;
			}
			case "transcript":
				this.onAgentEvent(event.id, event.event);
				break;
			case "finished":
				this.runView.statuses.set(event.id, event.status);
				this.runView.phases.delete(event.id);
				this.startedAt.delete(event.id);
				break;
			case "variable-started":
				this.runView.variables.set(event.name, { status: "evaluating" });
				this.setStatus(`evaluating variable %${event.name}`);
				break;
			case "variable-finished": {
				const failed = event.result.status === "failed";
				this.runView.variables.set(event.name, event.result);
				if (failed) {
					this.setStatus(
						`variable %${event.name} failed: ${event.result.error ?? "unknown error"}`,
					);
				}
				break;
			}
			case "notice":
				if (event.text.startsWith("integrated ")) {
					this.runView.branches.clear();
				}
				this.setStatus(event.text);
				break;
			case "paused":
				this.offerRestoreModal("interrupted");
				break;
			case "idle": {
				this.setIdleStatus();
				let anyFailed = false;
				for (const status of this.runView.statuses.values()) {
					if (status === "failed") anyFailed = true;
				}
				if (anyFailed) {
					this.offerRestoreModal("run failed");
				}
				break;
			}
		}
	}

	private onAgentEvent(id: NodeId, event: AgentEvent): void {
		let text: string;
		let kind: LineKind;
		switch (event.kind) {
			case "session-started":
				text = `session ${event.sessionId}`;
				kind = "system";
				break;
			case "assistant":
				text = event.text;
				kind = "assistant";
				break;
			case "activity":
				text = `· ${event.text}`;
				kind = "activity";
				break;
			case "todos": {
				const done = event.todos.filter((t) => t.completed).length;
				text = `plan: ${done}/${event.todos.length} done`;
				kind = "activity";
				break;
			}
			case "system":
				text = event.text;
				kind = "system";
				break;
			case "error":
				text = event.text;
				kind = "error";
				break;
		}
		this.pushLine(id, text, kind);
	}

	pushLine(node: NodeId, text: string, kind: LineKind): void {
		this.transcript.push({ node, text, kind });
		// Keep memory bounded on long runs.
		if (this.transcript.length > 4000) {
			this.transcript.splice(0, 1000);
		}
		this.clampTranscriptScroll();
	}

	// --- helpers -----------------------------------------------------------

	setStatus(status: string): void {
		this.status = status;
	}

	private setIdleStatus(): void {
		for (const [name, result] of this.runView.variables) {
			if (result.status === "failed") {
				this.setStatus(`idle; variable %${name} failed: ${result.error ?? "unknown error"}`);
				return;
			}
		}
		this.setStatus("idle");
	}

	/** Remember the current tree before a mutating edit. */
	recordUndo(): void {
		const MAX = 50;
		if (this.undoStack.length >= MAX) {
			this.undoStack.shift();
		}
		this.undoStack.push({
			tree: this.tree.clone(),
			selected: this.selected,
			selectedVariable: this.selectedVariable,
		});
	}

	undo(): void {
		const snapshot = this.undoStack.pop();
		if (snapshot === undefined) {
			this.setStatus("nothing to undo");
			return;
		}
		this.tree = snapshot.tree;
		this.selected = snapshot.selected;
		this.selectedVariable = snapshot.selectedVariable;
		this.clampSelectedVariable();
		this.runView.retainExisting(this.tree);
		this.setStatus("undone");
	}

	save(): void {
		const path = this.path;
		if (path === undefined) {
			this.setStatus("no file path set");
			return;
		}
		try {
			writeFileSync(path, this.tree.toToml());
			this.setStatus(`saved ${path}`);
		} catch (error) {
			this.setStatus(`save failed: ${errorText(error)}`);
		}
	}

	moveSelection(dir: Dir): void {
		const layout = this.tree.layout();
		const selected = this.selected;
		if (selected === undefined) {
			this.selected = this.tree.nodes[0]?.id;
			return;
		}
		const position = layout.positions.get(selected);
		if (position === undefined) return;
		const [col, row] = position;

		let best: [NodeId, number] | undefined;
		for (const node of this.tree.nodes) {
			const candidatePos = layout.positions.get(node.id);
			if (candidatePos === undefined) continue;
			const [c, r] = candidatePos;
			let distance: number | undefined;
			switch (dir) {
				case "down":
					distance = c === col && r > row ? r - row : undefined;
					break;
				case "up":
					distance = c === col && r < row ? row - r : undefined;
					break;
				case "left":
					distance = c < col ? (col - c) * 1000 + Math.abs(r - row) : undefined;
					break;
				case "right":
					distance = c > col ? (c - col) * 1000 + Math.abs(r - row) : undefined;
					break;
			}
			if (distance !== undefined && (best === undefined || distance < best[1])) {
				best = [node.id, distance];
			}
		}
		if (best !== undefined) {
			this.selected = best[0];
			if (fieldIsVariable(this.editor.field)) {
				this.editor.field = "prompt";
			}
			this.transcriptScroll = 0;
			this.follow = false; // manual navigation pins the selection
			this.scrollToSelected();
		}
	}

	selectedVariableRef(): Variable | undefined {
		return this.selectedVariable !== undefined
			? this.tree.variables[this.selectedVariable]
			: undefined;
	}

	resetVariableEvaluations(): void {
		this.runView.resetVariables(this.tree);
	}

	clampSelectedVariable(): void {
		if (this.tree.variables.length === 0) {
			this.selectedVariable = undefined;
			if (fieldIsVariable(this.editor.field)) {
				this.editor.field = "prompt";
			}
			return;
		}
		const index = this.selectedVariable ?? 0;
		this.selectedVariable = Math.min(index, this.tree.variables.length - 1);
	}

	selectedTranscriptLen(): number {
		const [width] = this.transcriptInnerSize();
		return this.selectedTranscriptVisualRows(width);
	}

	selectedTranscriptVisualRows(width: number): number {
		const selected = this.selected;
		if (selected === undefined) return 0;
		let rows = 0;
		for (const t of this.transcript) {
			if (t.node === selected) rows += transcriptVisualRows(t.text, width);
		}
		return rows;
	}

	maxTranscriptScroll(): number {
		const [width, height] = this.transcriptInnerSize();
		return this.maxTranscriptScrollFor(width, height);
	}

	maxTranscriptScrollFor(width: number, height: number): number {
		return Math.max(0, this.selectedTranscriptVisualRows(width) - height);
	}

	scrollTranscript(delta: number): void {
		this.transcriptScroll = Math.max(0, this.transcriptScroll + delta);
		this.clampTranscriptScroll();
	}

	private scrollTranscriptToTop(): void {
		this.transcriptScroll = this.maxTranscriptScroll();
	}

	private clampTranscriptScroll(): void {
		this.transcriptScroll = Math.min(this.transcriptScroll, this.maxTranscriptScroll());
	}

	private transcriptInnerSize(): [number, number] {
		const area = graph.screenLayout(this.viewportRect, this.tree.variables.length).transcript;
		return [Math.max(1, area.width - 2), Math.max(1, area.height - 2)];
	}
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function transcriptVisualRows(text: string, width: number): number {
	const effective = Math.max(1, width);
	let rows = 0;
	for (const line of text.split("\n")) {
		const chars = Math.max(1, [...line].length);
		rows += Math.ceil(chars / effective);
	}
	return rows;
}
