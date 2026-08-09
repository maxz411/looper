import { describe, expect, test } from "bun:test";
import { renderToString } from "ink";
import React from "react";

import type {
	LoopQuestionMessage,
	LoopRefreshReason,
	LoopStatus,
	LoopSummary,
	LoopWorkspaceSnapshot,
	QuestionAnswer,
} from "../../src/multi-loop/contracts.ts";
import type {
	RetryQuestionInput,
	SubmitQuestionInput,
	SubmitQuestionResult,
} from "../../src/multi-loop/questions.ts";
import { newNode, Tree } from "../../src/tree.ts";
import type {
	DashboardLoopTarget,
	LoopDashboardAdapter,
} from "../../src/tui/dashboard/adapter.ts";
import {
	loopStatusVisual,
	renderLoopCard,
	sanitizeTerminalText,
} from "../../src/tui/dashboard/card.ts";
import {
	dashboardGridLayout,
	dashboardScreenLayout,
	nextGridIndex,
} from "../../src/tui/dashboard/layout.ts";
import { DashboardScreen } from "../../src/tui/dashboard/render.tsx";
import { DashboardApp } from "../../src/tui/dashboard/state.ts";
import * as editor from "../../src/tui/editor.ts";
import type { Key } from "../../src/tui/keys.ts";
import * as review from "../../src/tui/review/index.ts";
import type { ModeHandlers } from "../../src/tui/store.ts";

const handlers: ModeHandlers = {
	editorOnKey: editor.onKey,
	editorPaste: editor.paste,
	editorCommitActiveEdit: editor.commitActiveEdit,
	editorExecuteAction: editor.executeAction,
	reviewOnKey: review.onKey,
	reviewOnPaste: review.onPaste,
	reviewOnMouseWheel: review.onMouseWheel,
};

const VIEWPORT = { x: 0, y: 0, width: 90, height: 24 };

class FixtureAdapter implements LoopDashboardAdapter {
	snapshot: LoopWorkspaceSnapshot;
	refreshes: LoopRefreshReason[] = [];
	opens: string[] = [];
	answers: SubmitQuestionInput[] = [];
	retries: RetryQuestionInput[] = [];
	private readonly listeners = new Set<() => void>();

	constructor(
		loops: readonly LoopSummary[],
		loading = false,
		messages: readonly LoopQuestionMessage[] = [],
	) {
		this.snapshot = workspaceSnapshot(loops, loading, messages);
	}

	getSnapshot(): LoopWorkspaceSnapshot {
		return this.snapshot;
	}

	async refresh(reason: LoopRefreshReason = "manual"): Promise<void> {
		this.refreshes.push(reason);
	}

	subscribe(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	async openLoop(loopId: string): Promise<DashboardLoopTarget> {
		this.opens.push(loopId);
		const loop = this.snapshot.loops.find((candidate) => candidate.id === loopId);
		if (loop === undefined) throw new Error("missing fixture loop");
		const tree = new Tree();
		tree.nodes.push({ ...newNode("1"), prompt: `edit ${loop.name}` });
		return { tree, path: loop.treePath, defaultAgent: "codex" };
	}

	async submitAnswer(input: SubmitQuestionInput): Promise<SubmitQuestionResult> {
		this.answers.push(input);
		const message = this.snapshot.messages.find((item) => item.id === input.messageId);
		if (message === undefined) throw new Error("missing fixture message");
		return {
			message: { ...message, state: "answered", answer: input.answer },
			idempotent: false,
			dispatched: true,
		};
	}

	async retryAnswer(input: RetryQuestionInput): Promise<SubmitQuestionResult> {
		this.retries.push(input);
		const message = this.snapshot.messages.find((item) => item.id === input.messageId);
		if (message === undefined) throw new Error("missing fixture message");
		return { message, idempotent: false, dispatched: true };
	}

	publish(
		loops: readonly LoopSummary[],
		messages: readonly LoopQuestionMessage[] = this.snapshot.messages,
	): void {
		this.snapshot = {
			...workspaceSnapshot(loops, false, messages),
			revision: this.snapshot.revision + 1,
		};
		for (const listener of this.listeners) listener();
	}
}

describe("dashboard grid geometry", () => {
	test("uses responsive deterministic columns and does not wrap at horizontal edges", () => {
		const loops = summaries(7);
		const gridArea = dashboardScreenLayout(VIEWPORT).grid;
		const layout = dashboardGridLayout(gridArea, loops);

		expect(layout.columns).toBe(3);
		expect(layout.cards.map((card) => [card.index, card.row, card.column])).toEqual([
			[0, 0, 0],
			[1, 0, 1],
			[2, 0, 2],
			[3, 1, 0],
			[4, 1, 1],
			[5, 1, 2],
			[6, 2, 0],
		]);
		expect(nextGridIndex(2, "right", 7, 3)).toBe(2);
		expect(nextGridIndex(3, "left", 7, 3)).toBe(3);
	});

	test("vertical movement picks the nearest card in an uneven final row", () => {
		expect(nextGridIndex(5, "down", 7, 3)).toBe(6);
		expect(nextGridIndex(6, "up", 7, 3)).toBe(3);
		expect(nextGridIndex(6, "down", 7, 3)).toBe(6);
		expect(nextGridIndex(undefined, "right", 7, 3)).toBe(0);
	});
});

describe("dashboard card semantics", () => {
	test("maps every contract status to its required border and redundant label", () => {
		const color = { color: true, unicode: true };
		expect(loopStatusVisual("draft", color)).toMatchObject({ color: "white", border: "plain" });
		expect(loopStatusVisual("running", color)).toMatchObject({ color: "green", border: "dashed" });
		expect(loopStatusVisual("done", color)).toMatchObject({ color: "green", border: "solid" });
		expect(loopStatusVisual("needs-user-input", color)).toMatchObject({
			color: "yellow",
			border: "solid",
		});
		expect(loopStatusVisual("error", color)).toMatchObject({ color: "red", border: "solid" });
	});

	test("NO_COLOR/ASCII cards retain selection, status, progress, and dashed running borders", () => {
		const card = renderLoopCard(summary("a", "running"), 30, true, {
			color: false,
			unicode: false,
		});
		const text = card.lines.join("\n");

		expect(card.color).toBeUndefined();
		expect(text).toContain(">........");
		expect(text).toContain("........");
		expect(text).toContain(":R running");
		expect(text).toContain("2/5 complete");
		expect(text).toContain("/workspace/a.toml");
	});

	test("narrow cards prioritize the complete literal status over a decorative symbol", () => {
		const card = renderLoopCard(summary("input", "needs-user-input"), 18, false, {
			color: false,
			unicode: false,
		});
		expect(card.lines.join("\n")).toContain("needs-user-input");
	});

	test("card fields cannot inject terminal controls or extra rows", () => {
		expect(sanitizeTerminalText("bad\nname\u001b[31m")).toBe("bad name [31m");
		const unsafe = { ...summary("safe"), name: "bad\nname", treePath: "bad\u001bpath" };
		const card = renderLoopCard(unsafe, 24, false, { color: false, unicode: false });
		expect(card.lines).toHaveLength(6);
		expect(card.lines.join("\n")).not.toContain("\u001b");
	});
});

describe("dashboard state and routing", () => {
	test("Tab cycles workspaces and Shift+Tab preserves then toggles split focus", () => {
		const adapter = new FixtureAdapter([summary("loop-1")], false, [question("message-1")]);
		const app = new DashboardApp(adapter, handlers);
		app.setViewport(VIEWPORT);

		app.onKey(key("tab"));
		expect(app.view).toMatchObject({ workspace: "messages", focus: "messages" });
		app.onKey({ ...key("tab"), shift: true });
		expect(app.view).toMatchObject({ workspace: "split", focus: "messages" });
		app.onKey({ ...key("tab"), shift: true });
		expect(app.view).toMatchObject({ workspace: "split", focus: "grid" });
		app.onKey(key("tab"));
		expect(app.view).toMatchObject({ workspace: "grid", focus: "grid" });
	});

	test("composes a complete answer and retries only a stored failed answer", async () => {
		const open = question("message-open");
		const failed = question("message-failed", "resume-failed", {
			answer: answer("stored-answer"),
			resumeAttempt: {
				id: "attempt-1",
				startedAt: "2026-08-08T20:00:00.000Z",
				finishedAt: "2026-08-08T20:00:01.000Z",
				error: "runtime unavailable",
			},
			error: "runtime unavailable",
		});
		const adapter = new FixtureAdapter([summary("loop-1", "needs-user-input")], false, [open, failed]);
		const app = new DashboardApp(adapter, handlers);
		app.setViewport(VIEWPORT);
		app.onKey(key("tab"));

		app.onKey(key("enter"));
		expect(app.answeringMessageId).toBe("message-open");
		app.onKey(key("space"));
		app.onKey(key("enter"));
		await Promise.resolve();
		await Promise.resolve();
		expect(adapter.answers).toHaveLength(1);
		expect(adapter.answers[0]?.messageId).toBe("message-open");
		expect(adapter.answers[0]?.answer.responses[0]?.optionIds).toEqual(["yes"]);
		expect(app.answeringMessageId).toBeUndefined();

		app.onKey(key("down"));
		app.onKey(key("enter"));
		await Promise.resolve();
		await Promise.resolve();
		expect(adapter.retries).toEqual([
			{
				loopId: "loop-1",
				messageId: "message-failed",
				expectedMessageRevision: 1,
			},
		]);
	});

	test("Escape preserves an answer draft before collapsing Messages to Grid", () => {
		const adapter = new FixtureAdapter([summary("loop-1")], false, [question("message-1")]);
		const app = new DashboardApp(adapter, handlers);
		app.setViewport(VIEWPORT);
		app.onKey(key("tab"));
		app.onKey(key("enter"));
		app.onKey(key("space"));
		app.onKey(key("esc"));
		expect(app.answeringMessageId).toBeUndefined();
		expect(app.answerDraft("message-1")?.responses[0]?.optionIds).toEqual(["yes"]);
		expect(app.view.workspace).toBe("messages");
		app.onKey(key("esc"));
		expect(app.view.workspace).toBe("grid");
	});

	test("keyboard movement follows rendered geometry and Escape clears only selection", () => {
		const adapter = new FixtureAdapter(summaries(7));
		const app = new DashboardApp(adapter, handlers);
		app.setViewport(VIEWPORT);

		app.onKey(key("l"));
		app.onKey(key("right"));
		app.onKey(key("j"));
		app.onKey(key("down"));
		expect(app.view.selectedLoopId).toBe("loop-7");

		app.onKey(key("esc"));
		expect(app.view.selectedLoopId).toBeUndefined();
		expect(app.quit).toBe(false);
		app.onKey(key("esc"));
		expect(app.quit).toBe(false);
	});

	test("snapshot refresh preserves identity then selects next-at-old-index when removed", () => {
		const adapter = new FixtureAdapter(summaries(4));
		const app = new DashboardApp(adapter, handlers);
		app.setViewport(VIEWPORT);
		app.onKey(key("right"));
		expect(app.view.selectedLoopId).toBe("loop-2");

		adapter.publish([summary("loop-1"), summary("loop-3"), summary("loop-4")]);
		expect(app.view.selectedLoopId).toBe("loop-3");

		adapter.publish([summary("loop-1"), summary("loop-3")]);
		expect(app.view.selectedLoopId).toBe("loop-3");
	});

	test("single click selects and double click opens through the adapter", async () => {
		const adapter = new FixtureAdapter(summaries(2));
		const app = new DashboardApp(adapter, handlers);
		app.setViewport(VIEWPORT);
		const screen = dashboardScreenLayout(VIEWPORT);
		const second = dashboardGridLayout(screen.grid, adapter.snapshot.loops).cards[1];
		if (second === undefined) throw new Error("missing second card");
		const click = { buttonCode: 0, x: second.x + 1, y: second.y + 1, pressed: true };

		app.onMouse(click, 1_000);
		expect(app.view.selectedLoopId).toBe("loop-2");
		expect(adapter.opens).toEqual([]);
		app.onMouse(click, 1_200);
		await Promise.resolve();
		await Promise.resolve();

		expect(adapter.opens).toEqual(["loop-2"]);
		expect(app.route).toMatchObject({ kind: "loop", loopId: "loop-2", screen: "editor" });
	});

	test("Escape consumes input, overlay, review, graph, and grid layers one press at a time", async () => {
		const adapter = new FixtureAdapter([summary("loop-1")]);
		const app = new DashboardApp(adapter, handlers);
		app.setViewport(VIEWPORT);
		await app.openSelected();
		const loop = app.loopApp();
		if (loop === undefined) throw new Error("loop did not open");

		loop.assistant.focus();
		app.onKey(key("esc"));
		expect(loop.assistant.focused).toBe(false);
		expect(app.route.kind).toBe("loop");

		loop.contextMenu = { anchor: [1, 1], items: ["add-root"], index: 0, scroll: 0 };
		loop.selectMode = true;
		app.onKey(key("esc"));
		expect(loop.contextMenu).toBeUndefined();
		expect(loop.selectMode).toBe(true);
		expect(app.route.kind).toBe("loop");
		app.onKey(key("esc"));
		expect(loop.selectMode).toBe(false);
		expect(app.route.kind).toBe("loop");

		loop.mode = "review";
		app.onKey(key("esc"));
		expect(String(loop.mode)).toBe("editor");
		expect(app.route.kind).toBe("loop");

		app.onKey(key("esc"));
		expect(app.route).toEqual({ kind: "dashboard" });
		expect(app.view.selectedLoopId).toBe("loop-1");

		await app.openSelected();
		expect(app.loopApp()).toBe(loop);
		expect(adapter.opens).toEqual(["loop-1"]);
		app.onKey(key("esc"));

		app.onKey(key("esc"));
		expect(app.view.selectedLoopId).toBeUndefined();
	});
});

describe("dashboard rendering", () => {
	test("renders loading and empty states", () => {
		const loading = new DashboardApp(new FixtureAdapter([], true), handlers);
		loading.setViewport(VIEWPORT);
		const loadingText = renderToString(React.createElement(DashboardScreen, { app: loading }), {
			columns: VIEWPORT.width,
		});
		expect(loadingText).toContain("Loading loops");

		const empty = new DashboardApp(new FixtureAdapter([]), handlers);
		empty.setViewport(VIEWPORT);
		const emptyText = renderToString(React.createElement(DashboardScreen, { app: empty }), {
			columns: VIEWPORT.width,
		});
		expect(emptyText).toContain("No loops found");
	});

	test("renders navigable cards with required fields and literal statuses", () => {
		const app = new DashboardApp(
			new FixtureAdapter([
				summary("draft-loop", "draft"),
				summary("running-loop", "running"),
				summary("done-loop", "done"),
				summary("input-loop", "needs-user-input"),
				summary("error-loop", "error"),
			]),
			handlers,
		);
		app.setViewport({ ...VIEWPORT, width: 120 });
		const text = renderToString(React.createElement(DashboardScreen, { app }), { columns: 120 });

		for (const status of ["draft", "running", "done", "needs-user-input", "error"]) {
			expect(text).toContain(status);
		}
		expect(text).toContain("/workspace/draft-loop.t");
		expect(text).toContain("2/5 complete");
	});

	test("renders queue context, error recovery, and split panes on a narrow terminal", () => {
		const message = question("message-1", "resume-failed", {
			answer: answer("answer-1"),
			resumeAttempt: {
				id: "attempt-1",
				startedAt: "2026-08-08T20:00:00.000Z",
				finishedAt: "2026-08-08T20:00:01.000Z",
				error: "runtime unavailable",
			},
			error: "runtime unavailable",
		});
		const app = new DashboardApp(
			new FixtureAdapter([summary("loop-1", "error")], false, [message]),
			handlers,
		);
		app.setViewport({ x: 0, y: 0, width: 58, height: 22 });
		app.onKey({ ...key("tab"), shift: true });
		app.messageDetailScroll = 7;
		const text = renderToString(React.createElement(DashboardScreen, { app }), { columns: 58 });

		expect(text).toContain("Split");
		expect(text).toContain("MESSAGES");
		expect(text).toContain("runtime unavailable");
		expect(text).toContain("retry");
	});
});

function key(name: string): Key {
	return {
		name,
		char: name.length === 1 ? name : undefined,
		ctrl: false,
		shift: false,
		meta: false,
	};
}

function summaries(count: number): LoopSummary[] {
	return Array.from({ length: count }, (_, index) => summary(`loop-${index + 1}`));
}

function summary(id: string, status: LoopStatus = "draft"): LoopSummary {
	return {
		id,
		name: id,
		treePath: `/workspace/${id}.toml`,
		cwd: "/workspace",
		status,
		progress: { total: 5, pending: 2, running: 1, waiting: 0, completed: 2, failed: 0 },
		unresolvedQuestions: status === "needs-user-input" ? 1 : 0,
		updatedAt: "2026-08-08T20:00:00.000Z",
	};
}

function workspaceSnapshot(
	loops: readonly LoopSummary[],
	loading = false,
	messages: readonly LoopQuestionMessage[] = [],
): LoopWorkspaceSnapshot {
	return {
		revision: 1,
		root: "/workspace",
		loading,
		loops,
		messages,
		issues: [],
		refreshedAt: "2026-08-08T20:00:00.000Z",
	};
}

function question(
	id: string,
	state: LoopQuestionMessage["state"] = "open",
	overrides: Partial<LoopQuestionMessage> = {},
): LoopQuestionMessage {
	return {
		kind: "question",
		id,
		loopId: "loop-1",
		runId: "run-1",
		nodeId: "1",
		agent: "codex",
		request: {
			requestId: `${id}-request`,
			source: "native",
			context: "The deployment is ready except for this decision.",
			questions: [
				{
					id: "confirm",
					prompt: "Proceed with the deployment?",
					options: [
						{ id: "yes", label: "Yes" },
						{ id: "no", label: "No" },
					],
					multiple: false,
					allowFreeform: true,
				},
			],
		},
		state,
		revision: 1,
		createdAt: "2026-08-08T20:00:00.000Z",
		updatedAt: "2026-08-08T20:00:00.000Z",
		...overrides,
	};
}

function answer(submissionId: string): QuestionAnswer {
	return {
		submissionId,
		submittedAt: "2026-08-08T20:00:00.000Z",
		responses: [{ questionId: "confirm", text: "", optionIds: ["yes"] }],
	};
}
