import { describe, expect, test } from "bun:test";

import {
	TEXT_QUESTION_PREFIX,
	canAnswerQuestion,
	compareQuestions,
	deriveLoopStatus,
	escapeAction,
	isUnresolvedQuestion,
	parseTextQuestionFallback,
	questionAnswerError,
	shiftTabWorkspace,
	tabWorkspace,
	type DashboardWorkspaceView,
	type LoopProgress,
	type LoopQuestionMessage,
	type LoopStatusFacts,
} from "../../src/multi-loop/contracts.ts";

const progress = (overrides: Partial<LoopProgress> = {}): LoopProgress => ({
	total: 2,
	pending: 2,
	running: 0,
	waiting: 0,
	completed: 0,
	failed: 0,
	...overrides,
});

const question = (
	state: LoopQuestionMessage["state"],
	overrides: Partial<LoopQuestionMessage> = {},
): LoopQuestionMessage => ({
	kind: "question",
	id: "message-1",
	loopId: "loop-a",
	runId: "run-1",
	nodeId: "2",
	agent: "codex",
	request: {
		requestId: "request-1",
		questions: [
			{
				id: "q1",
				prompt: "Which database?",
				options: [],
				multiple: false,
				allowFreeform: true,
			},
		],
		source: "native",
	},
	state,
	revision: 1,
	createdAt: "2026-08-08T10:00:00.000Z",
	updatedAt: "2026-08-08T10:00:00.000Z",
	...overrides,
});

const facts = (overrides: Partial<LoopStatusFacts> = {}): LoopStatusFacts => ({
	tree: "ready",
	runtime: "idle",
	progress: progress(),
	messages: [],
	lease: "none",
	...overrides,
});

describe("multi-loop status contract", () => {
	test("uses exact error > input > running > done > draft precedence", () => {
		expect(
			deriveLoopStatus(
				facts({
					tree: "invalid",
					runtime: "running",
					lease: "live",
					messages: [question("open")],
				}),
			),
		).toBe("error");
		expect(
			deriveLoopStatus(
				facts({
					runtime: "waiting",
					progress: progress({ pending: 1, waiting: 1 }),
					messages: [question("open")],
				}),
			),
		).toBe("needs-user-input");
		expect(
			deriveLoopStatus(
				facts({
					runtime: "running",
					lease: "live",
					progress: progress({ pending: 0, running: 1, waiting: 1 }),
					messages: [question("open")],
				}),
			),
		).toBe("needs-user-input");
		expect(deriveLoopStatus(facts({ runtime: "running", lease: "live" }))).toBe("running");
		expect(
			deriveLoopStatus(
				facts({
					runtime: "completed",
					progress: progress({ pending: 0, completed: 2 }),
				}),
			),
		).toBe("done");
		expect(deriveLoopStatus(facts())).toBe("draft");
	});

	test("applies conservative terminal and stale-runtime fallbacks", () => {
		expect(
			deriveLoopStatus(facts({ progress: progress({ pending: 0, completed: 2 }) })),
		).toBe("done");
		expect(
			deriveLoopStatus(
				facts({ progress: progress({ pending: 0, completed: 1, failed: 1 }) }),
			),
		).toBe("error");
		expect(deriveLoopStatus(facts({ runtime: "running", lease: "stale" }))).toBe("error");
		expect(deriveLoopStatus(facts({ runtime: "waiting" }))).toBe("error");
		expect(
			deriveLoopStatus(
				facts({
					runtime: "waiting",
					progress: progress({ pending: 1, waiting: 1 }),
					messages: [question("open")],
				}),
			),
		).toBe("needs-user-input");
	});

	test("rejects inconsistent progress and question lifecycle states", () => {
		expect(
			deriveLoopStatus(facts({ progress: progress({ pending: 1, completed: 2 }) })),
		).toBe("error");
		expect(
			deriveLoopStatus(
				facts({
					runtime: "waiting",
					lease: "live",
					progress: progress({ pending: 1, waiting: 1 }),
					messages: [question("open")],
				}),
			),
		).toBe("error");
		expect(
			deriveLoopStatus(
				facts({
					runtime: "running",
					lease: "live",
					progress: progress({ pending: 0, running: 1, waiting: 1 }),
					messages: [],
				}),
			),
		).toBe("error");
		expect(
			deriveLoopStatus(facts({ messages: [question("resume-failed")] })),
		).toBe("error");
		expect(
			deriveLoopStatus(
				facts({
					runtime: "running",
					lease: "none",
					messages: [question("dispatching")],
				}),
			),
		).toBe("error");
		expect(deriveLoopStatus(facts({ messages: [question("open")] }))).toBe("error");
		expect(
			deriveLoopStatus(
				facts({
					runtime: "completed",
					progress: progress({ pending: 0, completed: 2 }),
					messages: [question("dispatching")],
					lease: "live",
				}),
			),
		).toBe("error");
		expect(
			deriveLoopStatus(
				facts({
					issue: { code: "persistence", message: "write failed", recoverable: true },
				}),
			),
		).toBe("error");
	});
});

describe("question contract", () => {
	test("retains unresolved states but only open questions accept answers", () => {
		for (const state of ["open", "dispatching", "resume-failed", "stale"] as const) {
			expect(isUnresolvedQuestion(question(state))).toBe(true);
		}
		expect(isUnresolvedQuestion(question("answered"))).toBe(false);
		expect(canAnswerQuestion(question("open"))).toBe(true);
		expect(canAnswerQuestion(question("resume-failed"))).toBe(false);
	});

	test("orders the global queue deterministically", () => {
		const messages = [
			question("open", { id: "b", loopId: "loop-b" }),
			question("open", { id: "c", loopId: "loop-a" }),
			question("open", {
				id: "a",
				loopId: "loop-z",
				createdAt: "2026-08-07T10:00:00.000Z",
			}),
		];
		expect(messages.sort(compareQuestions).map((message) => message.id)).toEqual(["a", "c", "b"]);
		const offsets = [
			question("open", { id: "later", createdAt: "2026-08-08T00:00:00.000Z" }),
			question("open", { id: "earlier", createdAt: "2026-08-08T01:00:00.000+02:00" }),
		];
		expect(offsets.sort(compareQuestions).map((message) => message.id)).toEqual([
			"earlier",
			"later",
		]);
	});

	test("validates a complete, option-safe, idempotent answer payload", () => {
		const message = question("open", {
			request: {
				requestId: "request-2",
				questions: [
					{
						id: "db",
						prompt: "Database?",
						options: [
							{ id: "pg", label: "Postgres" },
							{ id: "sqlite", label: "SQLite" },
						],
						multiple: false,
						allowFreeform: false,
					},
				],
				source: "native",
			},
		});
		const answer = {
			submissionId: "submit-1",
			responses: [{ questionId: "db", text: "", optionIds: ["pg"] }],
			submittedAt: "2026-08-08T10:01:00.000Z",
		};
		expect(questionAnswerError(message.request, answer)).toBeUndefined();
		expect(
			questionAnswerError(message.request, {
				...answer,
				responses: [{ questionId: "db", text: "", optionIds: ["unknown"] }],
			}),
		).toContain("unknown option");
		expect(
			questionAnswerError(message.request, { ...answer, responses: [] }),
		).toContain("exactly one response");
	});

		test("parses only a valid explicit text fallback marker", () => {
		const parsed = parseTextQuestionFallback(
			`Some context\n${TEXT_QUESTION_PREFIX}{"request_id":"request-1","questions":[{"id":"q1","prompt":"Choose one","options":[{"id":"a","label":"A"}],"allow_freeform":false}]}`,
		);
		expect(parsed).toEqual({
			requestId: "request-1",
			questions: [
				{
					id: "q1",
					prompt: "Choose one",
					options: [{ id: "a", label: "A" }],
					multiple: false,
					allowFreeform: false,
				},
			],
			source: "text-fallback",
		});
		expect(parseTextQuestionFallback("Could you clarify?")).toBeUndefined();
		expect(parseTextQuestionFallback(`${TEXT_QUESTION_PREFIX}{bad json}`)).toBeUndefined();
			expect(
			parseTextQuestionFallback(
				`${TEXT_QUESTION_PREFIX}{"questions":[{"id":"q1","prompt":"x","surprise":true}]}`,
			),
			).toBeUndefined();
			expect(
				parseTextQuestionFallback(
					`  ${TEXT_QUESTION_PREFIX}{"questions":[{"id":"q1","prompt":"x"}]}`,
				),
			).toBeUndefined();
			expect(
				parseTextQuestionFallback(
					`${TEXT_QUESTION_PREFIX}{"request_id":null,"questions":[{"id":"q1","prompt":"x"}]}`,
				),
			).toBeUndefined();
			expect(
				parseTextQuestionFallback(
					`${TEXT_QUESTION_PREFIX}{"questions":[{"id":"q1","prompt":"x","multiple":true,"options":[],"allow_freeform":true}]}`,
				)?.questions[0]?.multiple,
			).toBe(true);
		});
});

describe("workspace interaction contract", () => {
	test("Tab cycles grid, messages, split, grid", () => {
		let view: DashboardWorkspaceView = { workspace: "grid", focus: "grid" };
		view = tabWorkspace(view);
		expect(view).toEqual({ workspace: "messages", focus: "messages" });
		view = tabWorkspace(view);
		expect(view).toEqual({ workspace: "split", focus: "messages" });
		view = tabWorkspace(view);
		expect(view).toEqual({ workspace: "grid", focus: "grid" });
	});

	test("Shift+Tab enters split and then toggles split focus", () => {
		expect(shiftTabWorkspace({ workspace: "grid", focus: "grid" })).toEqual({
			workspace: "split",
			focus: "grid",
		});
		expect(shiftTabWorkspace({ workspace: "messages", focus: "messages" })).toEqual({
			workspace: "split",
			focus: "messages",
		});
		expect(shiftTabWorkspace({ workspace: "split", focus: "messages" })).toEqual({
			workspace: "split",
			focus: "grid",
		});
	});

	test("Escape consumes exactly one layer in the published precedence", () => {
		const base = {
			textInputFocused: false,
			overlayOpen: false,
			transientModeActive: false,
			route: { kind: "dashboard" } as const,
			workspace: "grid" as const,
			gridSelection: false,
		};
		expect(
			escapeAction({ ...base, textInputFocused: true, overlayOpen: true, gridSelection: true }),
		).toBe("blur-input");
		expect(escapeAction({ ...base, overlayOpen: true, transientModeActive: true })).toBe(
			"close-overlay",
		);
		expect(escapeAction({ ...base, transientModeActive: true })).toBe("clear-transient-mode");
		expect(
			escapeAction({
				...base,
				route: { kind: "loop", loopId: "loop-a", screen: "review" },
			}),
		).toBe("leave-loop-subview");
		expect(
			escapeAction({
				...base,
				route: { kind: "loop", loopId: "loop-a", screen: "editor" },
			}),
		).toBe("return-to-dashboard");
		expect(escapeAction({ ...base, workspace: "split" })).toBe("show-grid");
		expect(escapeAction({ ...base, gridSelection: true })).toBe("clear-grid-selection");
		expect(escapeAction(base)).toBe("none");
	});
});
