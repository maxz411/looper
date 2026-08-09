import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	LOOP_LEASE_TIMEOUT_MS,
	LoopQuestionService,
	LoopResumeRouter,
	LoopStateStore,
	QuestionConflictError,
	deriveLoopStatus,
	newLoopState,
	type AgentQuestionRequest,
	type LoopId,
	type LoopProgress,
	type LoopRuntimeState,
	type QuestionAnswer,
} from "../../src/multi-loop/index.ts";

const LOOP_A = "11111111-1111-4111-8111-111111111111";
const LOOP_B = "22222222-2222-4222-8222-222222222222";
const NOW = "2026-08-08T12:00:00.000Z";
const roots: string[] = [];

afterEach(async () => {
	await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function stores(): Promise<{ states: LoopStateStore; router: LoopResumeRouter }> {
	const root = await mkdtemp(join(tmpdir(), "looper-question-test-"));
	roots.push(root);
	return { states: new LoopStateStore(root), router: new LoopResumeRouter() };
}

const request = (prompt = "Which database?"): AgentQuestionRequest => ({
	requestId: "request-1",
	source: "native",
	questions: [
		{
			id: "db",
			prompt,
			options: [
				{ id: "pg", label: "Postgres" },
				{ id: "sqlite", label: "SQLite" },
			],
			multiple: false,
			allowFreeform: true,
		},
	],
});

const progress = (running = 1): LoopProgress => ({
	total: 2,
	pending: 2 - running,
	running,
	waiting: 0,
	completed: 0,
	failed: 0,
});

const runtime = (running = 1): LoopRuntimeState => ({
	phase: "running",
	runId: "run-7",
	progress: progress(running),
	lease: { ownerId: "owner-a", acquiredAt: NOW, heartbeatAt: NOW },
	updatedAt: NOW,
});

const answer = (submissionId = "submit-1"): QuestionAnswer => ({
	submissionId,
	submittedAt: "2026-08-08T12:01:00.000Z",
	responses: [{ questionId: "db", optionIds: ["pg"], text: "" }],
});

async function initialize(states: LoopStateStore, loopId: LoopId, running = 1): Promise<void> {
	await states.create(newLoopState(loopId, runtime(running)));
}

async function openQuestion(
	service: LoopQuestionService,
	loopId: LoopId = LOOP_A,
): Promise<Awaited<ReturnType<LoopQuestionService["recordQuestion"]>>> {
	return service.recordQuestion({
		loopId,
		runId: "run-7",
		nodeId: "node-1",
		agent: "codex",
		sessionId: "session-1",
		request: request(),
	});
}

describe("durable question lifecycle", () => {
	test("persists before notification, dedupes, and transitions only its owner to waiting", async () => {
		const { states, router } = await stores();
		await initialize(states, LOOP_A, 2);
		const service = new LoopQuestionService(states, router, { now: () => new Date(NOW) });
		const first = await openQuestion(service);
		const persisted = await states.read(LOOP_A);
		expect(first.created).toBe(true);
		expect(first.event).toEqual({ kind: "input-request", request: request() });
		expect(persisted?.messages[0]).toEqual(first.message);
		expect(persisted?.runtime.progress).toEqual({
			total: 2,
			pending: 0,
			running: 1,
			waiting: 1,
			completed: 0,
			failed: 0,
		});
		expect(persisted?.runtime.phase).toBe("running");
		expect(
			deriveLoopStatus({
				tree: "ready",
				runtime: persisted?.runtime.phase ?? "idle",
				progress: persisted?.runtime.progress ?? progress(),
				messages: persisted?.messages ?? [],
				lease: "live",
			}),
		).toBe("needs-user-input");

		const beforeRevision = persisted?.revision;
		const duplicate = await openQuestion(service);
		expect(duplicate.created).toBe(false);
		expect(duplicate.message.id).toBe(first.message.id);
		expect((await states.read(LOOP_A))?.revision).toBe(beforeRevision);

		await expect(
			service.recordQuestion({
				loopId: LOOP_A,
				runId: "run-7",
				nodeId: "node-1",
				agent: "codex",
				request: request("A conflicting prompt"),
			}),
		).rejects.toBeInstanceOf(QuestionConflictError);
	});

	test("does not charge a second running node for another unresolved request", async () => {
		const { states, router } = await stores();
		await initialize(states, LOOP_A, 2);
		const service = new LoopQuestionService(states, router, { now: () => new Date(NOW) });
		await openQuestion(service);

		await expect(
			service.recordQuestion({
				loopId: LOOP_A,
				runId: "run-7",
				nodeId: "node-1",
				agent: "codex",
				request: { ...request("A second request"), requestId: "request-2" },
			}),
		).rejects.toThrow("already owns unresolved question");
		expect((await states.read(LOOP_A))?.runtime.progress).toEqual({
			total: 2,
			pending: 0,
			running: 1,
			waiting: 1,
			completed: 0,
			failed: 0,
		});
		expect((await states.read(LOOP_A))?.messages).toHaveLength(1);
	});

	test("submits with CAS, routes exact loop/run/node, and is idempotent", async () => {
		const { states, router } = await stores();
		await initialize(states, LOOP_A);
		const service = new LoopQuestionService(states, router, {
			now: (() => {
				let tick = 0;
				return () => new Date(Date.parse(NOW) + tick++ * 1_000);
			})(),
		});
		const open = await openQuestion(service);
		const dispatched: unknown[] = [];
		const unregister = router.register({
			loopId: LOOP_A,
			runId: "run-7",
			ownerId: "owner-a",
			async dispatch(command) {
				dispatched.push(command);
			},
		});
		const result = await service.submitAnswer({
			loopId: LOOP_A,
			messageId: open.message.id,
			expectedMessageRevision: open.message.revision,
			answer: answer(),
		});
		expect(result.message.state).toBe("answered");
		expect(result.dispatched).toBe(true);
		expect(dispatched).toHaveLength(1);
		expect(dispatched[0]).toMatchObject({
			loopId: LOOP_A,
			runId: "run-7",
			nodeId: "node-1",
			messageId: open.message.id,
			sessionId: "session-1",
		});
		expect(String((dispatched[0] as { prompt: string }).prompt)).toContain(
			"Which database?: Postgres",
		);
		unregister();

		const repeated = await service.submitAnswer({
			loopId: LOOP_A,
			messageId: open.message.id,
			expectedMessageRevision: open.message.revision,
			answer: answer(),
		});
		expect(repeated.idempotent).toBe(true);
		expect(repeated.dispatched).toBe(false);
		expect(dispatched).toHaveLength(1);
	});

	test("retains an answer when restart routing is unavailable", async () => {
		const { states } = await stores();
		await initialize(states, LOOP_A);
		const initial = new LoopQuestionService(states, new LoopResumeRouter(), {
			now: () => new Date(NOW),
		});
		const open = await openQuestion(initial);
		const restarted = new LoopQuestionService(states, new LoopResumeRouter(), {
			now: () => new Date("2026-08-08T12:02:00.000Z"),
		});

		await expect(
			restarted.submitAnswer({
				loopId: LOOP_A,
				messageId: open.message.id,
				expectedMessageRevision: open.message.revision,
				answer: answer(),
			}),
		).rejects.toThrow("no live runtime owner");

		const failed = (await states.read(LOOP_A))?.messages[0];
		expect(failed?.state).toBe("resume-failed");
		expect(failed?.answer).toEqual(answer());
		expect(failed?.resumeAttempt?.finishedAt).toBeDefined();
		expect((await states.read(LOOP_A))?.runtime.progress.waiting).toBe(1);

		const replay = await restarted.submitAnswer({
			loopId: LOOP_A,
			messageId: open.message.id,
			expectedMessageRevision: open.message.revision,
			answer: answer(),
		});
		expect(replay.idempotent).toBe(true);
		expect(replay.message.state).toBe("resume-failed");
	});

	test("retains an answer on resume failure and retries only the stored answer", async () => {
		const { states, router } = await stores();
		await initialize(states, LOOP_A);
		const service = new LoopQuestionService(states, router, { now: () => new Date(NOW) });
		const open = await openQuestion(service);
		const unregister = router.register({
			loopId: LOOP_A,
			runId: "run-7",
			ownerId: "owner-a",
			async dispatch() {
				throw new Error("resume launch rejected");
			},
		});
		await expect(
			service.submitAnswer({
				loopId: LOOP_A,
				messageId: open.message.id,
				expectedMessageRevision: 1,
				answer: answer(),
			}),
		).rejects.toThrow("resume launch rejected");
		const failed = (await states.read(LOOP_A))?.messages[0];
		expect(failed?.state).toBe("resume-failed");
		expect(failed?.answer).toEqual(answer());
		expect(failed?.resumeAttempt?.error).toBe("resume launch rejected");
		expect((await states.read(LOOP_A))?.runtime.progress.waiting).toBe(1);

		unregister();
		let resumed = 0;
		router.register({
			loopId: LOOP_A,
			runId: "run-7",
			ownerId: "owner-a",
			async dispatch() {
				resumed += 1;
			},
		});
		const retried = await service.retryAnswer({
			loopId: LOOP_A,
			messageId: open.message.id,
			expectedMessageRevision: failed?.revision ?? 0,
		});
		expect(retried.message.state).toBe("answered");
		expect(retried.message.answer).toEqual(answer());
		expect(resumed).toBe(1);
	});

	test("validates answers before dispatch and permits only one competing submitter", async () => {
		const { states, router } = await stores();
		await initialize(states, LOOP_A);
		const service = new LoopQuestionService(states, router, { now: () => new Date(NOW) });
		const open = await openQuestion(service);
		let dispatches = 0;
		router.register({
			loopId: LOOP_A,
			runId: "run-7",
			ownerId: "owner-a",
			async dispatch() {
				dispatches += 1;
			},
		});
		await expect(
			service.submitAnswer({
				loopId: LOOP_A,
				messageId: open.message.id,
				expectedMessageRevision: 1,
				answer: {
					...answer("bad"),
					responses: [{ questionId: "db", optionIds: ["unknown"], text: "" }],
				},
			}),
		).rejects.toThrow("unknown option");
		expect(dispatches).toBe(0);

		const submissions = await Promise.allSettled([
			service.submitAnswer({
				loopId: LOOP_A,
				messageId: open.message.id,
				expectedMessageRevision: 1,
				answer: answer("winner-a"),
			}),
			service.submitAnswer({
				loopId: LOOP_A,
				messageId: open.message.id,
				expectedMessageRevision: 1,
				answer: answer("winner-b"),
			}),
		]);
		expect(submissions.filter((result) => result.status === "fulfilled")).toHaveLength(1);
		expect(submissions.filter((result) => result.status === "rejected")).toHaveLength(1);
		expect(dispatches).toBe(1);
	});

	test("retains stale questions for audit but never accepts an answer", async () => {
		const { states, router } = await stores();
		await initialize(states, LOOP_A);
		const service = new LoopQuestionService(states, router, { now: () => new Date(NOW) });
		const open = await openQuestion(service);
		const stale = await service.markStale(LOOP_A, open.message.id, "node was removed");
		expect(stale.state).toBe("stale");
		expect(stale.error).toBe("node was removed");
		expect((await states.read(LOOP_A))?.messages).toHaveLength(1);
		router.register({
			loopId: LOOP_A,
			runId: "run-7",
			ownerId: "owner-a",
			async dispatch() {
				throw new Error("must not dispatch");
			},
		});
		await expect(
			service.submitAnswer({
				loopId: LOOP_A,
				messageId: stale.id,
				expectedMessageRevision: stale.revision,
				answer: answer(),
			}),
		).rejects.toThrow("stale, not open");
	});

	test("requires an explicit retry for a dispatch abandoned behind a stale lease", async () => {
		const { states, router } = await stores();
		await initialize(states, LOOP_A);
		const initial = new LoopQuestionService(states, router, { now: () => new Date(NOW) });
		const open = await openQuestion(initial);
		await states.mutate(LOOP_A, (current) => {
			const prior = current.messages[0];
			if (prior === undefined) throw new Error("missing open question");
			return {
				...current,
				runtime: {
					...current.runtime,
					phase: "running",
					progress: { ...current.runtime.progress, running: 1, waiting: 0 },
					lease: { ownerId: "dead-owner", acquiredAt: NOW, heartbeatAt: NOW },
				},
				messages: [
					{
						...prior,
						state: "dispatching",
						revision: 2,
						answer: answer(),
						resumeAttempt: { id: "abandoned-attempt", startedAt: NOW },
					},
				],
			};
		});

		let retried = 0;
		router.register({
			loopId: LOOP_A,
			runId: "run-7",
			ownerId: "replacement-owner",
			async dispatch() {
				retried += 1;
			},
		});
		const restarted = new LoopQuestionService(states, router, {
			now: () => new Date(Date.parse(NOW) + LOOP_LEASE_TIMEOUT_MS + 1),
		});
		const result = await restarted.retryAnswer({
			loopId: LOOP_A,
			messageId: open.message.id,
			expectedMessageRevision: 2,
		});
		expect(result.message.state).toBe("answered");
		expect(result.message.resumeAttempt?.id).not.toBe("abandoned-attempt");
		expect(retried).toBe(1);
	});
});

describe("restart and concurrent-loop isolation", () => {
	test("answers an open persisted question after constructing a fresh service", async () => {
		const { states, router } = await stores();
		await initialize(states, LOOP_A);
		const firstService = new LoopQuestionService(states, router, { now: () => new Date(NOW) });
		const open = await openQuestion(firstService);

		const restartedRouter = new LoopResumeRouter();
		let seenSession: string | undefined;
		restartedRouter.register({
			loopId: LOOP_A,
			runId: "run-7",
			ownerId: "owner-a",
			async dispatch(command) {
				seenSession = command.sessionId;
			},
		});
		const restarted = new LoopQuestionService(states, restartedRouter, {
			now: () => new Date(NOW),
		});
		const result = await restarted.submitAnswer({
			loopId: LOOP_A,
			messageId: open.message.id,
			expectedMessageRevision: 1,
			answer: answer(),
		});
		expect(result.message.state).toBe("answered");
		expect(seenSession).toBe("session-1");
	});

	test("parallel loops use distinct documents and cannot cross-route messages", async () => {
		const { states, router } = await stores();
		await Promise.all([initialize(states, LOOP_A), initialize(states, LOOP_B)]);
		const service = new LoopQuestionService(states, router, { now: () => new Date(NOW) });
		const [questionA, questionB] = await Promise.all([
			openQuestion(service, LOOP_A),
			openQuestion(service, LOOP_B),
		]);
		expect(questionA.message.loopId).toBe(LOOP_A);
		expect(questionB.message.loopId).toBe(LOOP_B);
		expect(questionA.message.id).not.toBe(questionB.message.id);
		expect((await states.read(LOOP_A))?.messages).toHaveLength(1);
		expect((await states.read(LOOP_B))?.messages).toHaveLength(1);

		await expect(
			service.submitAnswer({
				loopId: LOOP_B,
				messageId: questionA.message.id,
				expectedMessageRevision: 1,
				answer: answer(),
			}),
		).rejects.toThrow("unknown message");
		expect((await states.read(LOOP_A))?.messages[0]?.state).toBe("open");
		expect((await states.read(LOOP_B))?.messages[0]?.state).toBe("open");
	});
});
