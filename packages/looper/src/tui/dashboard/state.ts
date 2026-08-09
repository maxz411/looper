// Framework-free dashboard route and interaction state.

import { randomUUID } from "node:crypto";

import {
	escapeAction,
	questionAnswerError,
	shiftTabWorkspace,
	tabWorkspace,
	type AgentQuestion,
	type AppRoute,
	type DashboardViewState,
	type LoopId,
	type LoopMessageId,
	type LoopQuestionMessage,
	type LoopRefreshReason,
	type LoopWorkspaceSnapshot,
	type QuestionAnswer,
} from "../../multi-loop/contracts.ts";
import * as graph from "../graph.ts";
import type { Key } from "../keys.ts";
import { isLeftMousePress, mouseWheelDirection, type TerminalMouseEvent } from "../mouse.ts";
import { App, type ModeHandlers } from "../store.ts";
import type { LoopDashboardAdapter } from "./adapter.ts";
import {
	dashboardGridLayout,
	dashboardMessagesLayout,
	dashboardScreenLayout,
	dashboardWorkspaceLayout,
	loopAtPoint,
	messageAtPoint,
	nextGridIndex,
	scrollRowForSelection,
	type GridDirection,
} from "./layout.ts";

const DOUBLE_CLICK_MS = 400;

export interface DashboardQuestionDraft {
	questionId: string;
	optionIds: string[];
	text: string;
	optionCursor: number;
}

export interface DashboardAnswerDraft {
	messageId: LoopMessageId;
	questionIndex: number;
	responses: DashboardQuestionDraft[];
}

export class DashboardApp {
	readonly adapter: LoopDashboardAdapter;
	view: DashboardViewState = { workspace: "grid", focus: "grid" };
	snapshot: LoopWorkspaceSnapshot;
	status = "ready";
	openingLoopId: LoopId | undefined;
	answeringMessageId: LoopMessageId | undefined;
	submittingMessageId: LoopMessageId | undefined;
	quit = false;
	version = 0;
	gridScrollRow = 0;
	messageScrollRow = 0;
	messageDetailScroll = 0;

	private readonly handlers: ModeHandlers;
	private readonly answerDrafts = new Map<LoopMessageId, DashboardAnswerDraft>();
	private viewportRect: graph.Rect = graph.emptyRect();
	private activeLoopId: LoopId | undefined;
	private activeApp: App | undefined;
	private showingDashboard = true;
	private sourceUnsubscribe: (() => void) | undefined;
	private childUnsubscribe: (() => void) | undefined;
	private listeners = new Set<() => void>();
	private openGeneration = 0;
	private refreshPending = false;
	private lastClick: { loopId: LoopId; at: number } | undefined;

	constructor(adapter: LoopDashboardAdapter, handlers: ModeHandlers) {
		this.adapter = adapter;
		this.handlers = handlers;
		this.snapshot = adapter.getSnapshot();
		this.view.selectedLoopId = this.snapshot.loops[0]?.id;
		this.view.selectedMessageId = this.snapshot.messages[0]?.id;
		this.sourceUnsubscribe = adapter.subscribe(() => this.applySnapshot(adapter.getSnapshot()));
	}

	start(): void {
		void this.refresh("initial");
	}

	dispose(): void {
		this.sourceUnsubscribe?.();
		this.sourceUnsubscribe = undefined;
		this.childUnsubscribe?.();
		this.childUnsubscribe = undefined;
		this.activeApp?.dispose();
		this.adapter.dispose?.();
	}

	subscribe = (listener: () => void): (() => void) => {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	};

	invalidate(): void {
		this.version += 1;
		for (const listener of this.listeners) listener();
	}

	setViewport(area: graph.Rect): void {
		this.viewportRect = area;
		this.activeApp?.setViewport(area);
		this.reconcileScroll();
	}

	viewport(): graph.Rect {
		return this.viewportRect;
	}

	loopApp(): App | undefined {
		return this.showingDashboard ? undefined : this.activeApp;
	}

	selectedMessage(): LoopQuestionMessage | undefined {
		return this.snapshot.messages.find((message) => message.id === this.view.selectedMessageId);
	}

	answerDraft(messageId = this.answeringMessageId): DashboardAnswerDraft | undefined {
		return messageId === undefined ? undefined : this.answerDrafts.get(messageId);
	}

	get route(): AppRoute {
		if (this.showingDashboard || this.activeLoopId === undefined || this.activeApp === undefined) {
			return { kind: "dashboard" };
		}
		return { kind: "loop", loopId: this.activeLoopId, screen: this.activeApp.mode };
	}

	get selectMode(): boolean {
		return this.loopApp()?.selectMode ?? false;
	}

	tick(): void {
		this.loopApp()?.tick();
	}

	pollLoopFile(): void {
		this.loopApp()?.pollLoopFile();
	}

	pollWorkspace(): void {
		if (this.refreshPending) return;
		void this.refresh("filesystem");
	}

	onPaste(text: string): void {
		const app = this.loopApp();
		if (app !== undefined) {
			app.onPaste(text);
			return;
		}
		if (this.answeringMessageId !== undefined) this.appendAnswerText(text);
	}

	onKey(key: Key): void {
		const app = this.loopApp();
		if (app !== undefined) {
			this.loopKey(app, key);
			return;
		}
		if (key.ctrl && key.name === "c") {
			this.quit = true;
			return;
		}
		if (this.answeringMessageId !== undefined) {
			this.answerKey(key);
			return;
		}
		if (key.name === "tab") {
			this.setWorkspace(key.shift ? shiftTabWorkspace(this.view) : tabWorkspace(this.view));
			return;
		}
		if (key.name === "esc") {
			this.dashboardEscape();
			return;
		}
		if (key.name === "q" && !key.ctrl && !key.meta) {
			this.quit = true;
			return;
		}

		if (this.view.focus === "messages" && this.view.workspace !== "grid") {
			this.messagesKey(key);
		} else {
			this.gridKey(key);
		}
	}

	onMouse(event: TerminalMouseEvent, at = Date.now()): void {
		const app = this.loopApp();
		if (app !== undefined) {
			app.onMouse(event);
			return;
		}
		const screen = dashboardScreenLayout(this.viewportRect);
		const panes = dashboardWorkspaceLayout(screen.grid, this.view.workspace);
		const wheel = mouseWheelDirection(event);
		if (wheel !== undefined) {
			if (panes.grid !== undefined && graph.rectContains(panes.grid, event.x, event.y)) {
				const layout = dashboardGridLayout(panes.grid, this.snapshot.loops, this.gridScrollRow);
				this.gridScrollRow = Math.min(
					layout.maxScrollRow,
					Math.max(0, this.gridScrollRow + wheel),
				);
				this.view.focus = "grid";
				this.invalidate();
				return;
			}
			if (panes.messages !== undefined && graph.rectContains(panes.messages, event.x, event.y)) {
				const layout = dashboardMessagesLayout(
					panes.messages,
					this.snapshot.messages,
					this.messageScrollRow,
				);
				if (graph.rectContains(layout.queue, event.x, event.y)) {
					this.messageScrollRow = Math.min(
						layout.maxScrollRow,
						Math.max(0, this.messageScrollRow + wheel),
					);
				} else {
					this.messageDetailScroll = Math.max(0, this.messageDetailScroll + wheel);
				}
				this.view.focus = "messages";
				this.invalidate();
				return;
			}
		}
		if (!isLeftMousePress(event)) return;

		if (panes.messages !== undefined && graph.rectContains(panes.messages, event.x, event.y)) {
			this.view.focus = "messages";
			const layout = dashboardMessagesLayout(
				panes.messages,
				this.snapshot.messages,
				this.messageScrollRow,
			);
			const messageId = messageAtPoint(layout, event.x, event.y);
			if (messageId !== undefined && messageId !== this.view.selectedMessageId) {
				this.view.selectedMessageId = messageId;
				this.messageDetailScroll = 0;
				this.reconcileMessageScroll();
			}
			this.invalidate();
			return;
		}

		if (panes.grid === undefined || !graph.rectContains(panes.grid, event.x, event.y)) return;
		this.view.focus = "grid";
		const layout = dashboardGridLayout(panes.grid, this.snapshot.loops, this.gridScrollRow);
		const loopId = loopAtPoint(layout, event.x, event.y);
		if (loopId === undefined) return;
		const doubleClick =
			this.lastClick?.loopId === loopId &&
			at - this.lastClick.at >= 0 &&
			at - this.lastClick.at <= DOUBLE_CLICK_MS;
		if (loopId !== this.view.selectedLoopId) this.cancelOpen();
		this.view.selectedLoopId = loopId;
		this.lastClick = { loopId, at };
		this.reconcileGridScroll();
		this.invalidate();
		if (doubleClick) void this.openSelected();
	}

	async openSelected(): Promise<void> {
		const loopId = this.view.selectedLoopId;
		if (loopId === undefined || this.openingLoopId !== undefined) return;
		if (loopId === this.activeLoopId && this.activeApp !== undefined) {
			this.showingDashboard = false;
			this.activeApp.setViewport(this.viewportRect);
			this.status = "ready";
			this.invalidate();
			return;
		}
		const generation = ++this.openGeneration;
		this.openingLoopId = loopId;
		this.status = `opening ${loopId}`;
		this.invalidate();
		try {
			const target = await this.adapter.openLoop(loopId);
			if (
				generation !== this.openGeneration ||
				this.view.selectedLoopId !== loopId ||
				!this.snapshot.loops.some((loop) => loop.id === loopId)
			) {
				return;
			}
			const app = new App(target.tree, target.path, target.defaultAgent, false, target.platform);
			app.setHandlers(this.handlers);
			app.mode = target.screen ?? "editor";
			app.setViewport(this.viewportRect);
			this.childUnsubscribe?.();
			if (this.activeApp !== undefined && this.activeApp !== app) this.activeApp.dispose();
			this.childUnsubscribe = app.subscribe(() => this.invalidate());
			this.activeLoopId = loopId;
			this.activeApp = app;
			this.showingDashboard = false;
			this.status = "ready";
		} catch (error) {
			if (generation === this.openGeneration) this.status = `open failed: ${errorText(error)}`;
		} finally {
			if (generation === this.openGeneration) this.openingLoopId = undefined;
			this.invalidate();
		}
	}

	moveSelection(direction: GridDirection): void {
		const pane = this.gridPane();
		if (pane === undefined) return;
		const layout = dashboardGridLayout(pane, this.snapshot.loops, this.gridScrollRow);
		const index = this.snapshot.loops.findIndex((loop) => loop.id === this.view.selectedLoopId);
		const next = nextGridIndex(
			index < 0 ? undefined : index,
			direction,
			this.snapshot.loops.length,
			layout.columns,
		);
		const nextId = next === undefined ? undefined : this.snapshot.loops[next]?.id;
		if (nextId !== this.view.selectedLoopId) this.cancelOpen();
		this.view.selectedLoopId = nextId;
		this.reconcileGridScroll();
		this.invalidate();
	}

	private gridKey(key: Key): void {
		switch (key.name) {
			case "enter":
				void this.openSelected();
				break;
			case "r":
				void this.refresh("manual");
				break;
			case "h":
			case "left":
				this.moveSelection("left");
				break;
			case "j":
			case "down":
				this.moveSelection("down");
				break;
			case "k":
			case "up":
				this.moveSelection("up");
				break;
			case "l":
			case "right": {
				const before = this.view.selectedLoopId;
				this.moveSelection("right");
				if (
					this.view.workspace === "split" &&
					this.view.selectedLoopId === before
				) {
					this.view.focus = "messages";
					this.ensureMessageSelection();
					this.invalidate();
				}
				break;
			}
		}
	}

	private messagesKey(key: Key): void {
		switch (key.name) {
			case "h":
			case "left":
				if (this.view.workspace === "split") {
					this.view.focus = "grid";
					this.ensureLoopSelection();
					this.invalidate();
				}
				break;
			case "j":
			case "down":
				this.moveMessageSelection(1);
				break;
			case "k":
			case "up":
				this.moveMessageSelection(-1);
				break;
			case "pageup":
				this.moveMessageSelection(-this.messagePageSize());
				break;
			case "pagedown":
				this.moveMessageSelection(this.messagePageSize());
				break;
			case "home":
				this.selectMessageIndex(0);
				break;
			case "end":
				this.selectMessageIndex(this.snapshot.messages.length - 1);
				break;
			case "enter":
				this.openAnswer();
				break;
			case "r":
				if (this.selectedMessage()?.state === "resume-failed") void this.retryAnswer();
				else void this.refresh("manual");
				break;
		}
	}

	private openAnswer(): void {
		const message = this.selectedMessage();
		if (message === undefined) return;
		if (message.state === "resume-failed") {
			void this.retryAnswer();
			return;
		}
		if (message.state !== "open") {
			this.status =
				message.state === "stale"
					? "This question is stale and cannot be answered."
					: "This answer is already being dispatched.";
			this.invalidate();
			return;
		}
		if (!this.answerDrafts.has(message.id)) {
			this.answerDrafts.set(message.id, {
				messageId: message.id,
				questionIndex: 0,
				responses: message.request.questions.map((question) => ({
					questionId: question.id,
					optionIds: [],
					text: "",
					optionCursor: 0,
				})),
			});
		}
		this.answeringMessageId = message.id;
		this.messageDetailScroll = 0;
		this.status = "answering question";
		this.invalidate();
	}

	private answerKey(key: Key): void {
		if (key.name === "esc") {
			const action = escapeAction({
				textInputFocused: true,
				overlayOpen: false,
				transientModeActive: false,
				route: { kind: "dashboard" },
				workspace: this.view.workspace,
				gridSelection: this.view.selectedLoopId !== undefined,
			});
			if (action === "blur-input") {
				this.answeringMessageId = undefined;
				this.status = "draft preserved";
				this.invalidate();
			}
			return;
		}
		const current = this.currentDraftQuestion();
		if (current === undefined || this.submittingMessageId !== undefined) return;
		const { draft, response, question } = current;
		if (key.name === "tab") {
			const count = draft.responses.length;
			if (count > 0) {
				draft.questionIndex =
					(draft.questionIndex + (key.shift ? count - 1 : 1)) % count;
				this.messageDetailScroll = 0;
				this.invalidate();
			}
			return;
		}
		if (key.name === "up" || key.name === "k") {
			response.optionCursor = cycle(response.optionCursor, -1, question.options.length);
			this.invalidate();
			return;
		}
		if (key.name === "down" || key.name === "j") {
			response.optionCursor = cycle(response.optionCursor, 1, question.options.length);
			this.invalidate();
			return;
		}
		if (key.name === "space" && question.options.length > 0) {
			this.toggleDraftOption(question, response);
			this.invalidate();
			return;
		}
		if (key.name === "backspace" || key.name === "delete") {
			if (question.allowFreeform) response.text = [...response.text].slice(0, -1).join("");
			this.invalidate();
			return;
		}
		if (key.ctrl && key.name === "u") {
			response.text = "";
			this.invalidate();
			return;
		}
		if (key.name === "enter") {
			void this.submitAnswer();
			return;
		}
		if (key.char !== undefined && !key.ctrl && !key.meta && question.allowFreeform) {
			response.text += key.char;
			this.invalidate();
		}
	}

	private appendAnswerText(text: string): void {
		const current = this.currentDraftQuestion();
		if (current === undefined || !current.question.allowFreeform) return;
		current.response.text += text;
		this.invalidate();
	}

	private toggleDraftOption(
		question: AgentQuestion,
		response: DashboardQuestionDraft,
	): void {
		const option = question.options[response.optionCursor];
		if (option === undefined) return;
		if (!question.multiple) {
			response.optionIds = response.optionIds[0] === option.id ? [] : [option.id];
			return;
		}
		response.optionIds = response.optionIds.includes(option.id)
			? response.optionIds.filter((id) => id !== option.id)
			: [...response.optionIds, option.id];
	}

	private currentDraftQuestion():
		| {
				draft: DashboardAnswerDraft;
				response: DashboardQuestionDraft;
				question: AgentQuestion;
		  }
		| undefined {
		const message = this.selectedMessage();
		const draft = this.answerDraft();
		if (message === undefined || draft === undefined || message.id !== draft.messageId) return undefined;
		const response = draft.responses[draft.questionIndex];
		const question = message.request.questions[draft.questionIndex];
		return response === undefined || question === undefined ? undefined : { draft, response, question };
	}

	private async submitAnswer(): Promise<void> {
		const message = this.selectedMessage();
		const draft = this.answerDraft();
		if (message === undefined || draft === undefined || message.id !== draft.messageId) return;
		if (this.adapter.submitAnswer === undefined) {
			this.status = "answering is unavailable for this workspace";
			this.invalidate();
			return;
		}
		const answer: QuestionAnswer = {
			submissionId: randomUUID().toLowerCase(),
			responses: draft.responses.map((response) => ({
				questionId: response.questionId,
				text: response.text,
				optionIds: response.optionIds,
			})),
			submittedAt: new Date().toISOString(),
		};
		const validation = questionAnswerError(message.request, answer);
		if (validation !== undefined) {
			this.status = validation;
			this.invalidate();
			return;
		}
		this.submittingMessageId = message.id;
		this.status = "submitting answer…";
		this.invalidate();
		try {
			await this.adapter.submitAnswer({
				loopId: message.loopId,
				messageId: message.id,
				expectedMessageRevision: message.revision,
				answer,
			});
			this.answerDrafts.delete(message.id);
			this.answeringMessageId = undefined;
			this.status = "answer accepted";
		} catch (error) {
			const latest = this.snapshot.messages.find((item) => item.id === message.id);
			if (latest?.state === "resume-failed") {
				this.answerDrafts.delete(message.id);
				this.answeringMessageId = undefined;
				this.status = `answer saved; resume failed: ${errorText(error)}`;
			} else {
				this.status = `answer failed: ${errorText(error)}`;
			}
		} finally {
			this.submittingMessageId = undefined;
			this.invalidate();
		}
	}

	private async retryAnswer(): Promise<void> {
		const message = this.selectedMessage();
		if (message?.state !== "resume-failed" || this.submittingMessageId !== undefined) return;
		if (this.adapter.retryAnswer === undefined) {
			this.status = "retry is unavailable for this workspace";
			this.invalidate();
			return;
		}
		this.submittingMessageId = message.id;
		this.status = "retrying saved answer…";
		this.invalidate();
		try {
			await this.adapter.retryAnswer({
				loopId: message.loopId,
				messageId: message.id,
				expectedMessageRevision: message.revision,
			});
			this.status = "answer resumed";
		} catch (error) {
			this.status = `retry failed: ${errorText(error)}`;
		} finally {
			this.submittingMessageId = undefined;
			this.invalidate();
		}
	}

	private loopKey(app: App, key: Key): void {
		if (key.name === "esc" && this.escapeFromLoopReturnsToGrid(app)) {
			this.showingDashboard = true;
			this.status = "ready";
			this.view.workspace = "grid";
			this.view.focus = "grid";
			void this.refresh("manual");
			this.invalidate();
			return;
		}
		app.onKey(key);
		if (app.quit) this.quit = true;
	}

	private escapeFromLoopReturnsToGrid(app: App): boolean {
		if (app.mode === "review") return false;
		const textInputFocused =
			app.assistant.focused ||
			app.steer !== undefined ||
			(app.mode === "editor" && app.editor.mode === "insert");
		const overlayOpen =
			app.quitConfirmModal ||
			app.restoreModal ||
			app.contextMenu !== undefined ||
			app.editor.picker !== undefined;
		const transientModeActive =
			app.selectMode || app.editor.grabbed !== undefined || app.editor.pending !== undefined;
		return (
			escapeAction({
				textInputFocused,
				overlayOpen,
				transientModeActive,
				route: this.route,
				workspace: this.view.workspace,
				gridSelection: this.view.selectedLoopId !== undefined,
			}) === "return-to-dashboard"
		);
	}

	private dashboardEscape(): void {
		const action = escapeAction({
			textInputFocused: this.answeringMessageId !== undefined,
			overlayOpen: false,
			transientModeActive: false,
			route: { kind: "dashboard" },
			workspace: this.view.workspace,
			gridSelection: this.view.selectedLoopId !== undefined,
		});
		if (action === "blur-input") {
			this.answeringMessageId = undefined;
			this.status = "draft preserved";
		} else if (action === "show-grid") {
			this.view.workspace = "grid";
			this.view.focus = "grid";
		} else if (action === "clear-grid-selection") {
			this.cancelOpen();
			this.view.selectedLoopId = undefined;
		}
		this.invalidate();
	}

	private setWorkspace(next: Pick<DashboardViewState, "workspace" | "focus">): void {
		this.view.workspace = next.workspace;
		this.view.focus = next.focus;
		if (next.focus === "messages") this.ensureMessageSelection();
		else this.ensureLoopSelection();
		this.reconcileScroll();
		this.invalidate();
	}

	private moveMessageSelection(delta: number): void {
		if (this.snapshot.messages.length === 0) return;
		const current = this.snapshot.messages.findIndex(
			(message) => message.id === this.view.selectedMessageId,
		);
		this.selectMessageIndex(
			Math.min(this.snapshot.messages.length - 1, Math.max(0, (current < 0 ? 0 : current) + delta)),
		);
	}

	private selectMessageIndex(index: number): void {
		const message = this.snapshot.messages[index];
		if (message === undefined || message.id === this.view.selectedMessageId) return;
		this.answeringMessageId = undefined;
		this.view.selectedMessageId = message.id;
		this.messageDetailScroll = 0;
		this.reconcileMessageScroll();
		this.invalidate();
	}

	private messagePageSize(): number {
		const pane = this.messagesPane();
		if (pane === undefined) return 1;
		return dashboardMessagesLayout(pane, this.snapshot.messages, this.messageScrollRow).visibleRows;
	}

	private async refresh(reason: LoopRefreshReason): Promise<void> {
		if (this.refreshPending) return;
		this.refreshPending = true;
		try {
			await this.adapter.refresh(reason);
			this.applySnapshot(this.adapter.getSnapshot());
		} catch (error) {
			this.status = `refresh failed: ${errorText(error)}`;
			this.invalidate();
		} finally {
			this.refreshPending = false;
		}
	}

	private applySnapshot(next: LoopWorkspaceSnapshot): void {
		if (next === this.snapshot) return;
		const previousLoops = this.snapshot.loops;
		const previousMessages = this.snapshot.messages;
		const selectedLoopId = this.view.selectedLoopId;
		const selectedMessageId = this.view.selectedMessageId;
		const previousLoopIndex = previousLoops.findIndex((loop) => loop.id === selectedLoopId);
		const previousMessageIndex = previousMessages.findIndex(
			(message) => message.id === selectedMessageId,
		);
		this.snapshot = next;
		if (selectedLoopId !== undefined && !next.loops.some((loop) => loop.id === selectedLoopId)) {
			this.cancelOpen();
			const fallbackIndex = Math.min(Math.max(0, previousLoopIndex), next.loops.length - 1);
			this.view.selectedLoopId = next.loops[fallbackIndex]?.id;
		}
		if (
			selectedMessageId !== undefined &&
			!next.messages.some((message) => message.id === selectedMessageId)
		) {
			this.answeringMessageId = undefined;
			this.answerDrafts.delete(selectedMessageId);
			const fallbackIndex = Math.min(
				Math.max(0, previousMessageIndex),
				next.messages.length - 1,
			);
			this.view.selectedMessageId = next.messages[fallbackIndex]?.id;
			this.messageDetailScroll = 0;
		}
		for (const messageId of this.answerDrafts.keys()) {
			if (!next.messages.some((message) => message.id === messageId)) {
				this.answerDrafts.delete(messageId);
			}
		}
		const answering = next.messages.find((message) => message.id === this.answeringMessageId);
		if (answering !== undefined && answering.state !== "open") this.answeringMessageId = undefined;
		this.ensureSelectionsForWorkspace();
		this.reconcileScroll();
		this.invalidate();
	}

	private ensureSelectionsForWorkspace(): void {
		if (this.view.workspace !== "messages") this.ensureLoopSelection();
		if (this.view.workspace !== "grid") this.ensureMessageSelection();
	}

	private ensureLoopSelection(): void {
		if (
			this.view.selectedLoopId === undefined ||
			!this.snapshot.loops.some((loop) => loop.id === this.view.selectedLoopId)
		) {
			this.view.selectedLoopId = this.snapshot.loops[0]?.id;
		}
	}

	private ensureMessageSelection(): void {
		if (
			this.view.selectedMessageId === undefined ||
			!this.snapshot.messages.some((message) => message.id === this.view.selectedMessageId)
		) {
			this.view.selectedMessageId = this.snapshot.messages[0]?.id;
		}
	}

	private reconcileScroll(): void {
		this.reconcileGridScroll();
		this.reconcileMessageScroll();
	}

	private reconcileGridScroll(): void {
		const pane = this.gridPane();
		if (pane === undefined) return;
		const layout = dashboardGridLayout(pane, this.snapshot.loops, this.gridScrollRow);
		const selectedIndex = this.snapshot.loops.findIndex(
			(loop) => loop.id === this.view.selectedLoopId,
		);
		this.gridScrollRow = scrollRowForSelection(
			selectedIndex < 0 ? undefined : selectedIndex,
			layout.columns,
			layout.visibleRows,
			this.gridScrollRow,
			layout.totalRows,
		);
	}

	private reconcileMessageScroll(): void {
		const pane = this.messagesPane();
		if (pane === undefined) return;
		const layout = dashboardMessagesLayout(pane, this.snapshot.messages, this.messageScrollRow);
		const selectedIndex = this.snapshot.messages.findIndex(
			(message) => message.id === this.view.selectedMessageId,
		);
		if (selectedIndex < 0) {
			this.messageScrollRow = Math.min(this.messageScrollRow, layout.maxScrollRow);
		} else if (selectedIndex < this.messageScrollRow) {
			this.messageScrollRow = selectedIndex;
		} else if (selectedIndex >= this.messageScrollRow + layout.visibleRows) {
			this.messageScrollRow = Math.min(
				layout.maxScrollRow,
				selectedIndex - layout.visibleRows + 1,
			);
		} else {
			this.messageScrollRow = Math.min(this.messageScrollRow, layout.maxScrollRow);
		}
	}

	private gridPane(): graph.Rect | undefined {
		const screen = dashboardScreenLayout(this.viewportRect);
		return dashboardWorkspaceLayout(screen.grid, this.view.workspace).grid;
	}

	private messagesPane(): graph.Rect | undefined {
		const screen = dashboardScreenLayout(this.viewportRect);
		return dashboardWorkspaceLayout(screen.grid, this.view.workspace).messages;
	}

	private cancelOpen(): void {
		if (this.openingLoopId === undefined) return;
		this.openGeneration += 1;
		this.openingLoopId = undefined;
		this.status = "ready";
	}
}

function cycle(current: number, delta: number, count: number): number {
	if (count < 1) return 0;
	return (current + delta + count) % count;
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
