import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	LOOP_LEASE_TIMEOUT_MS,
	LoopStateFormatError,
	LoopStateStore,
	LoopQuestionService,
	LoopResumeRouter,
	LoopAgentRuntime,
	atomicWriteText,
	captureAgentInputCandidate,
	leaseDisposition,
	newLoopState,
	normalizeAgentQuestionCandidate,
	normalizeAgentTurnOutcome,
	parseNativeQuestionTool,
	withDocumentLock,
	type AgentQuestionCandidate,
} from "../../src/multi-loop/index.ts";

const LOOP_ID = "33333333-3333-4333-8333-333333333333";
const NOW = "2026-08-08T12:00:00.000Z";
const roots: string[] = [];

afterEach(async () => {
	await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function root(): Promise<string> {
	const path = await mkdtemp(join(tmpdir(), "looper-state-test-"));
	roots.push(path);
	return path;
}

const candidate = (): AgentQuestionCandidate => ({
	source: "native",
	questions: [
		{
			id: "q1",
			prompt: "Proceed?",
			options: [{ id: "yes", label: "Yes" }],
			multiple: false,
			allowFreeform: false,
		},
	],
});

describe("agent input normalization", () => {
	test("derives stable scoped ids and keeps different loops distinct", () => {
		const scope = { loopId: LOOP_ID, runId: "run-1", nodeId: "2", ordinal: 0 };
		const first = normalizeAgentQuestionCandidate(candidate(), scope);
		const second = normalizeAgentQuestionCandidate(candidate(), scope);
		const other = normalizeAgentQuestionCandidate(candidate(), {
			...scope,
			loopId: "44444444-4444-4444-8444-444444444444",
		});
		expect(first.requestId).toBe(second.requestId);
		expect(first.requestId).toStartWith("derived-");
		expect(other.requestId).not.toBe(first.requestId);
	});

	test("accepts known native payloads and native input wins over a text marker", () => {
		const native = parseNativeQuestionTool({
			type: "tool_use",
			id: "tool-7",
			name: "AskUserQuestion",
			input: {
				questions: [
					{
						header: "database",
						question: "Which database?",
						options: [{ label: "Postgres", description: "Production" }],
						multiSelect: false,
					},
				],
			},
		});
		expect(native).toMatchObject({ requestId: "tool-7", source: "native" });
		const marker =
			'LOOPER_QUESTION_JSON: {"request_id":"text","questions":[{"id":"q","prompt":"Text?","options":[],"allow_freeform":true}]}';
		const outcome = normalizeAgentTurnOutcome(
			{
				failed: false,
				finalMessage: `context\n${marker}`,
				...(native === undefined ? {} : { inputRequest: native }),
			},
			{ loopId: LOOP_ID, runId: "run-1", nodeId: "2", ordinal: 0 },
		);
		expect(outcome.kind).toBe("waiting-for-input");
		if (outcome.kind === "waiting-for-input") {
			expect(outcome.request.requestId).toBe("tool-7");
			expect(outcome.request.source).toBe("native");
		}
	});

	test("uses only a valid final-line fallback and removes its marker from final prose", () => {
		const marker =
			'LOOPER_QUESTION_JSON: {"questions":[{"id":"q","prompt":"Continue?","options":[],"allow_freeform":true}]}';
		const captured = captureAgentInputCandidate({
			failed: false,
			finalMessage: `Useful context\n${marker}\n`,
		});
		expect(captured.inputRequest?.source).toBe("text-fallback");
		expect(captured.finalMessage).toBe("Useful context");
		expect(captured.inputRequest?.context).toBe("Useful context");

		const ordinary = captureAgentInputCandidate({ failed: false, finalMessage: "Should I continue?" });
		expect(ordinary.inputRequest).toBeUndefined();
		const malformed = captureAgentInputCandidate({
			failed: false,
			finalMessage: "LOOPER_QUESTION_JSON: {bad}",
		});
		expect(malformed.inputRequest).toBeUndefined();
		const notFinal = captureAgentInputCandidate({
			failed: false,
			finalMessage: `${marker}\ntrailing prose`,
		});
		expect(notFinal.inputRequest).toBeUndefined();
	});

	test("an explicit adapter failure remains failed even with a complete marker", () => {
		const outcome = normalizeAgentTurnOutcome(
			{
				failed: true,
				finalMessage:
					'LOOPER_QUESTION_JSON: {"questions":[{"id":"q","prompt":"Continue?","options":[],"allow_freeform":true}]}',
				error: "agent error",
			},
			{ loopId: LOOP_ID, runId: "run-1", nodeId: "2", ordinal: 0 },
		);
		expect(outcome.kind).toBe("failed");
	});

	test("persists a normalized waiting outcome before exposing its event and dedupes replay", async () => {
		const path = await root();
		const states = new LoopStateStore(path);
		const router = new LoopResumeRouter();
		const questions = new LoopQuestionService(states, router, {
			now: () => new Date(NOW),
		});
		const runtime = new LoopAgentRuntime(states, questions);
		const input = {
			loopId: LOOP_ID,
			runId: "run-1",
			nodeId: "2",
			agent: "codex" as const,
			result: {
				failed: false,
				finalMessage: "",
				sessionId: undefined,
				usage: undefined,
				inputRequest: candidate(),
			},
			initialRuntime: {
				phase: "running" as const,
				runId: "run-1",
				progress: { total: 1, pending: 0, running: 1, waiting: 0, completed: 0, failed: 0 },
				lease: { ownerId: "owner", acquiredAt: NOW, heartbeatAt: NOW },
				updatedAt: NOW,
			},
		};
		const first = await runtime.processTurn(input);
		expect(first.outcome.kind).toBe("waiting-for-input");
		expect(first.recorded?.event.kind).toBe("input-request");
		expect((await states.read(LOOP_ID))?.messages[0]?.id).toBe(first.recorded?.message.id);
		const firstRevision = (await states.read(LOOP_ID))?.revision;

		const replay = await runtime.processTurn(input);
		expect(replay.recorded?.created).toBe(false);
		expect(replay.recorded?.message.id).toBe(first.recorded?.message.id);
		expect((await states.read(LOOP_ID))?.revision).toBe(firstRevision);

		router.register({
			loopId: LOOP_ID,
			runId: "run-1",
			ownerId: "owner",
			async dispatch() {},
		});
		await questions.submitAnswer({
			loopId: LOOP_ID,
			messageId: first.recorded?.message.id ?? "",
			expectedMessageRevision: first.recorded?.message.revision ?? 0,
			answer: {
				submissionId: "submission-1",
				submittedAt: NOW,
				responses: [{ questionId: "q1", optionIds: ["yes"], text: "" }],
			},
		});
		const repeatedQuestion = await runtime.processTurn(input);
		expect(repeatedQuestion.recorded?.created).toBe(true);
		expect(repeatedQuestion.recorded?.message.id).not.toBe(first.recorded?.message.id);
		expect((await states.read(LOOP_ID))?.messages.map((message) => message.state)).toEqual([
			"answered",
			"open",
		]);
	});
});

describe("loop state durability and malformed data", () => {
	test("round trips snake_case, increments CAS revisions, and rejects stale writers", async () => {
		const path = await root();
		const states = new LoopStateStore(path);
		const created = await states.create(
			newLoopState(LOOP_ID, {
				phase: "idle",
				progress: { total: 1, pending: 1, running: 0, waiting: 0, completed: 0, failed: 0 },
				updatedAt: NOW,
			}),
		);
		expect(created.revision).toBe(1);
		const updated = await states.mutate(
			LOOP_ID,
			(current) => ({
				...current,
				runtime: { ...current.runtime, updatedAt: "2026-08-08T12:00:01.000Z" },
			}),
			{ expectedRevision: 1 },
		);
		expect(updated.revision).toBe(2);
		await expect(
			states.mutate(LOOP_ID, (current) => current, { expectedRevision: 1 }),
		).rejects.toThrow("expected 1, found 2");
		const wire = JSON.parse(await readFile(states.pathFor(LOOP_ID), "utf8"));
		expect(wire).toMatchObject({ schema_version: 1, loop_id: LOOP_ID, revision: 2 });
		expect(wire.runtime.updated_at).toBe("2026-08-08T12:00:01.000Z");
	});

	test("rejects malformed, future, cross-loop, and invalid progress documents without overwriting", async () => {
		const path = await root();
		const states = new LoopStateStore(path);
		const statePath = states.pathFor(LOOP_ID);
		const malformed = [
			"not-json",
			JSON.stringify({ schema_version: 2, loop_id: LOOP_ID, revision: 0 }),
			JSON.stringify({
				schema_version: 1,
				loop_id: "55555555-5555-4555-8555-555555555555",
				revision: 0,
				runtime: {
					phase: "idle",
					updated_at: NOW,
					progress: { total: 2, pending: 1, running: 0, waiting: 0, completed: 0, failed: 0 },
				},
				messages: [],
			}),
		];
		for (const text of malformed) {
			await atomicWriteText(statePath, text);
			await expect(states.read(LOOP_ID)).rejects.toBeInstanceOf(LoopStateFormatError);
			expect(await readFile(statePath, "utf8")).toBe(text);
		}
	});

	test("rejects invalid durable answers and dispatches without attempt metadata", async () => {
		const path = await root();
		const states = new LoopStateStore(path);
		await states.create(
			newLoopState(LOOP_ID, {
				phase: "running",
				runId: "run-1",
				progress: { total: 1, pending: 0, running: 1, waiting: 0, completed: 0, failed: 0 },
				lease: { ownerId: "owner", acquiredAt: NOW, heartbeatAt: NOW },
				updatedAt: NOW,
			}),
		);
		const questions = new LoopQuestionService(states, new LoopResumeRouter(), {
			now: () => new Date(NOW),
		});
		await questions.recordQuestion({
			loopId: LOOP_ID,
			runId: "run-1",
			nodeId: "1",
			agent: "codex",
			request: normalizeAgentQuestionCandidate(candidate(), {
				loopId: LOOP_ID,
				runId: "run-1",
				nodeId: "1",
				ordinal: 0,
			}),
		});
		const statePath = states.pathFor(LOOP_ID);
		const wire = JSON.parse(await readFile(statePath, "utf8"));
		wire.runtime.phase = "running";
		wire.runtime.progress.running = 1;
		wire.runtime.progress.waiting = 0;
		wire.runtime.lease = { owner_id: "owner", acquired_at: NOW, heartbeat_at: NOW };
		wire.messages[0].state = "dispatching";
		wire.messages[0].answer = {
			submission_id: "submission-1",
			submitted_at: NOW,
			responses: [{ question_id: "q1", option_ids: ["yes"], text: "" }],
		};
		await writeFile(statePath, JSON.stringify(wire));
		await expect(states.read(LOOP_ID)).rejects.toThrow("requires one unfinished attempt");

		wire.messages[0].resume_attempt = { id: "attempt-1", started_at: NOW };
		wire.messages[0].answer.responses[0].option_ids = ["unknown"];
		await writeFile(statePath, JSON.stringify(wire));
		await expect(states.read(LOOP_ID)).rejects.toThrow("invalid answer");
	});

	test("classifies lease expiry at one documented boundary", () => {
		const heartbeat = Date.parse(NOW);
		const lease = { ownerId: "owner", acquiredAt: NOW, heartbeatAt: NOW };
		expect(leaseDisposition(lease, heartbeat + LOOP_LEASE_TIMEOUT_MS)).toBe("live");
		expect(leaseDisposition(lease, heartbeat + LOOP_LEASE_TIMEOUT_MS + 1)).toBe("stale");
		expect(leaseDisposition(lease, heartbeat - LOOP_LEASE_TIMEOUT_MS - 1)).toBe("stale");
		expect(leaseDisposition(undefined, heartbeat)).toBe("none");
	});

	test("never steals a live loop lease and recovers an expired owner explicitly", async () => {
		const path = await root();
		const states = new LoopStateStore(path);
		await states.create(
			newLoopState(LOOP_ID, {
				phase: "running",
				progress: { total: 1, pending: 0, running: 1, waiting: 0, completed: 0, failed: 0 },
				lease: { ownerId: "owner-a", acquiredAt: NOW, heartbeatAt: NOW },
				updatedAt: NOW,
			}),
		);
		await expect(
			states.claimLease(LOOP_ID, "owner-b", new Date(Date.parse(NOW) + 1_000)),
		).rejects.toThrow("owned by owner-a");
		const recovered = await states.claimLease(
			LOOP_ID,
			"owner-b",
			new Date(Date.parse(NOW) + LOOP_LEASE_TIMEOUT_MS + 1),
		);
		expect(recovered.runtime.lease?.ownerId).toBe("owner-b");
		const released = await states.releaseLease(
			LOOP_ID,
			"owner-b",
			new Date(Date.parse(NOW) + LOOP_LEASE_TIMEOUT_MS + 2),
		);
		expect(released.runtime.phase).toBe("interrupted");
		expect(released.runtime.lease).toBeUndefined();
	});

	test("atomic replacement never exposes helper temp data as the destination", async () => {
		const path = await root();
		const destination = join(path, "state.json");
		await writeFile(destination, "old");
		await Promise.all([
			atomicWriteText(destination, "first"),
			atomicWriteText(destination, "second"),
		]);
		expect(await readFile(destination, "utf8")).toBe("second");
	});

	test("ignores an interrupted-write temp file beside a valid state", async () => {
		const path = await root();
		const states = new LoopStateStore(path);
		await states.create(
			newLoopState(LOOP_ID, {
				phase: "idle",
				progress: { total: 1, pending: 1, running: 0, waiting: 0, completed: 0, failed: 0 },
				updatedAt: NOW,
			}),
		);
		await writeFile(`${states.pathFor(LOOP_ID)}.tmp-dead-writer`, "{incomplete");
		expect((await states.read(LOOP_ID))?.runtime.phase).toBe("idle");
	});

	test("recovers a verified stale lock and bounds waits with a fixed wall clock", async () => {
		const path = await root();
		const document = join(path, "state.json");
		const lock = `${document}.lock`;
		await writeFile(
			lock,
			JSON.stringify({ owner: "dead", created_at: "2020-01-01T00:00:00.000Z" }),
		);
		await utimes(lock, new Date("2020-01-01T00:00:00.000Z"), new Date("2020-01-01T00:00:00.000Z"));
		let entered = false;
		await withDocumentLock(
			document,
			async () => {
				entered = true;
			},
			{ now: () => Date.parse(NOW), staleAfterMs: 1_000 },
		);
		expect(entered).toBe(true);

		await writeFile(lock, JSON.stringify({ owner: "live", created_at: NOW }));
		await expect(
			withDocumentLock(document, async () => {}, {
				now: () => Date.parse(NOW),
				maxWaitMs: 20,
				retryDelayMs: 2,
			}),
		).rejects.toThrow("timed out waiting for document lock");
	});
});
