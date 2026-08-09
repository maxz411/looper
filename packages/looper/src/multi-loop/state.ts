import { resolve } from "node:path";

import {
	MULTI_LOOP_SCHEMA_VERSION,
	questionAnswerError,
	type AgentQuestion,
	type AgentQuestionRequest,
	type IsoTimestamp,
	type LoopId,
	type LoopIssue,
	type LoopLease,
	type LoopMessage,
	type LoopProgress,
	type LoopQuestionMessage,
	type LoopRuntimePhase,
	type LoopRuntimeState,
	type LoopStateDocument,
	type QuestionAnswer,
	type QuestionOption,
	type QuestionResponse,
	type ResumeAttempt,
} from "./contracts.ts";
import { AGENT_KINDS, type AgentKind } from "../tree.ts";
import { atomicWriteText, readTextIfExists, withDocumentLock } from "./persistence.ts";

export const LOOP_STATE_DIRECTORY = ".looper/loops";
export const LOOP_LEASE_TIMEOUT_MS = 30_000;

export class LoopStateFormatError extends Error {}
export class LoopStateConflictError extends Error {}

export interface StateMutationOptions {
	expectedRevision?: number;
	create?: () => LoopStateDocument;
}

/** Durable, per-loop CAS state. Different loop ids never share a destination lock. */
export class LoopStateStore {
	readonly root: string;

	constructor(root: string) {
		this.root = resolve(root);
	}

	pathFor(loopId: LoopId): string {
		assertLoopId(loopId);
		return resolve(this.root, LOOP_STATE_DIRECTORY, `${loopId}.json`);
	}

	async read(loopId: LoopId): Promise<LoopStateDocument | undefined> {
		return readLoopStateDocument(this.pathFor(loopId), loopId);
	}

	async create(document: LoopStateDocument): Promise<LoopStateDocument> {
		const path = this.pathFor(document.loopId);
		return withDocumentLock(path, async () => {
			const existing = await readLoopStateDocument(path, document.loopId);
			if (existing !== undefined) return existing;
			const next = { ...document, revision: 1 };
			validateLoopState(next);
			await writeLoopStateDocument(path, next);
			return next;
		});
	}

	async mutate(
		loopId: LoopId,
		/** Returning undefined is an idempotent read and does not advance revision. */
		mutation: (current: LoopStateDocument) => LoopStateDocument | undefined,
		options: StateMutationOptions = {},
	): Promise<LoopStateDocument> {
		const path = this.pathFor(loopId);
		return withDocumentLock(path, async () => {
			const existing = await readLoopStateDocument(path, loopId);
			const current = existing ?? options.create?.();
			if (current === undefined) throw new LoopStateConflictError(`loop state ${loopId} does not exist`);
			if (
				options.expectedRevision !== undefined &&
				current.revision !== options.expectedRevision
			) {
				throw new LoopStateConflictError(
					`loop state revision changed: expected ${options.expectedRevision}, found ${current.revision}`,
				);
			}
			const proposed = mutation(structuredClone(current));
			if (proposed === undefined) return current;
			if (proposed.loopId !== loopId) {
				throw new LoopStateConflictError("state mutation cannot change loop id");
			}
			if (proposed.schemaVersion !== MULTI_LOOP_SCHEMA_VERSION) {
				throw new LoopStateConflictError("state mutation cannot change schema version");
			}
			const next: LoopStateDocument = { ...proposed, revision: current.revision + 1 };
			validateLoopState(next);
			await writeLoopStateDocument(path, next);
			return next;
		});
	}

	/** Claim active ownership; a live owner is never stolen. Expired leases are recoverable. */
	async claimLease(
		loopId: LoopId,
		ownerId: string,
		at: Date = new Date(),
		expectedRevision?: number,
	): Promise<LoopStateDocument> {
		if (ownerId.trim() === "") throw new LoopStateConflictError("runtime owner id is empty");
		const timestamp = at.toISOString();
		return this.mutate(
			loopId,
			(current) => {
				if (current.runtime.progress.running < 1) {
					throw new LoopStateConflictError("cannot claim a lease without active node work");
				}
				const lease = current.runtime.lease;
				if (
					lease !== undefined &&
					lease.ownerId !== ownerId &&
					leaseDisposition(lease, at) === "live"
				) {
					throw new LoopStateConflictError(`loop ${loopId} is owned by ${lease.ownerId}`);
				}
				return {
					...current,
					runtime: {
						...current.runtime,
						phase: "running",
						lease: {
							ownerId,
							acquiredAt: lease?.ownerId === ownerId ? lease.acquiredAt : timestamp,
							heartbeatAt: timestamp,
						},
						updatedAt: timestamp,
					},
				};
			},
			{ ...(expectedRevision === undefined ? {} : { expectedRevision }) },
		);
	}

	async heartbeatLease(
		loopId: LoopId,
		ownerId: string,
		at: Date = new Date(),
	): Promise<LoopStateDocument> {
		const timestamp = at.toISOString();
		return this.mutate(loopId, (current) => {
			const lease = current.runtime.lease;
			if (
				current.runtime.phase !== "running" ||
				lease?.ownerId !== ownerId ||
				leaseDisposition(lease, at) !== "live"
			) {
				throw new LoopStateConflictError(`loop ${loopId} has no live lease for ${ownerId}`);
			}
			return {
				...current,
				runtime: {
					...current.runtime,
					lease: { ...lease, heartbeatAt: timestamp },
					updatedAt: timestamp,
				},
			};
		});
	}

	/** Release exact ownership; active counts conservatively become interrupted. */
	async releaseLease(
		loopId: LoopId,
		ownerId: string,
		at: Date = new Date(),
	): Promise<LoopStateDocument> {
		const timestamp = at.toISOString();
		return this.mutate(loopId, (current) => {
			if (current.runtime.lease?.ownerId !== ownerId) {
				throw new LoopStateConflictError(`loop ${loopId} is not owned by ${ownerId}`);
			}
			const progress = current.runtime.progress;
			let phase: LoopRuntimePhase;
			if (progress.failed > 0) phase = "failed";
			else if (progress.running > 0) phase = "interrupted";
			else if (progress.waiting > 0) phase = "waiting";
			else if (progress.total > 0 && progress.completed === progress.total) phase = "completed";
			else phase = "idle";
			return {
				...current,
				runtime: { ...current.runtime, phase, lease: undefined, updatedAt: timestamp },
			};
		});
	}
}

export async function readLoopStateDocument(
	path: string,
	expectedLoopId?: LoopId,
): Promise<LoopStateDocument | undefined> {
	const text = await readTextIfExists(path);
	if (text === undefined) return undefined;
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch (error) {
		throw new LoopStateFormatError(`invalid loop state JSON: ${errorMessage(error)}`);
	}
	const document = decodeLoopState(value);
	if (expectedLoopId !== undefined && document.loopId !== expectedLoopId) {
		throw new LoopStateFormatError(
			`loop state belongs to ${document.loopId}, expected ${expectedLoopId}`,
		);
	}
	return document;
}

export async function writeLoopStateDocument(
	path: string,
	document: LoopStateDocument,
): Promise<void> {
	validateLoopState(document);
	await atomicWriteText(path, JSON.stringify(loopStateToWire(document), null, 2) + "\n");
}

export function newLoopState(
	loopId: LoopId,
	runtime: LoopRuntimeState,
): LoopStateDocument {
	const document: LoopStateDocument = {
		schemaVersion: MULTI_LOOP_SCHEMA_VERSION,
		loopId,
		revision: 0,
		runtime,
		messages: [],
	};
	validateLoopState(document);
	return document;
}

export function leaseDisposition(
	lease: LoopLease | undefined,
	now: Date | number = Date.now(),
): "none" | "live" | "stale" {
	if (lease === undefined) return "none";
	const timestamp = Date.parse(lease.heartbeatAt);
	if (!Number.isFinite(timestamp)) return "stale";
	const nowMs = now instanceof Date ? now.getTime() : now;
	const age = nowMs - timestamp;
	return Math.abs(age) <= LOOP_LEASE_TIMEOUT_MS ? "live" : "stale";
}

export function emptyProgress(total = 0): LoopProgress {
	return { total, pending: total, running: 0, waiting: 0, completed: 0, failed: 0 };
}

export function validateLoopState(document: LoopStateDocument): void {
	decodeLoopState(loopStateToWire(document));
}

function decodeLoopState(value: unknown): LoopStateDocument {
	const raw = asRecord(value, "loop state");
	const schemaVersion = safeInteger(raw["schema_version"], "loop state schema_version");
	if (schemaVersion !== MULTI_LOOP_SCHEMA_VERSION) {
		throw new LoopStateFormatError(`unsupported loop state schema version ${schemaVersion}`);
	}
	const loopId = nonemptyString(raw["loop_id"], "loop state loop_id");
	assertLoopId(loopId);
	const revision = nonnegativeInteger(raw["revision"], "loop state revision");
	const runtime = decodeRuntime(raw["runtime"]);
	if (!Array.isArray(raw["messages"])) {
		throw new LoopStateFormatError("loop state messages must be an array");
	}
	const messages = raw["messages"].map((message, index) =>
		decodeMessage(message, loopId, index),
	);
	const ids = new Set<string>();
	const dedupe = new Map<string, string>();
	for (const message of messages) {
		if (ids.has(message.id)) throw new LoopStateFormatError(`duplicate message id ${message.id}`);
		ids.add(message.id);
		const key = JSON.stringify([
			message.loopId,
			message.runId,
			message.nodeId,
			message.request.requestId,
		]);
		const prior = dedupe.get(key);
		if (prior !== undefined) {
			throw new LoopStateFormatError(`duplicate question request ${message.request.requestId}`);
		}
		dedupe.set(key, message.id);
	}
	validateRuntimeMessages(runtime, messages);
	return {
		schemaVersion: MULTI_LOOP_SCHEMA_VERSION,
		loopId,
		revision,
		runtime,
		messages,
	};
}

function decodeRuntime(value: unknown): LoopRuntimeState {
	const raw = asRecord(value, "loop runtime");
	const phase = enumValue(
		raw["phase"],
		["idle", "running", "waiting", "completed", "failed", "interrupted"] as const,
		"loop runtime phase",
	);
	const runtime: LoopRuntimeState = {
		phase,
		progress: decodeProgress(raw["progress"]),
		updatedAt: timestamp(raw["updated_at"], "loop runtime updated_at"),
	};
	assignOptionalString(runtime, "runId", raw["run_id"], "loop runtime run_id");
	assignOptionalString(runtime, "treeRevision", raw["tree_revision"], "loop runtime tree_revision");
	assignOptionalTimestamp(runtime, "startedAt", raw["started_at"], "loop runtime started_at");
	assignOptionalTimestamp(runtime, "finishedAt", raw["finished_at"], "loop runtime finished_at");
	if (raw["lease"] !== undefined) runtime.lease = decodeLease(raw["lease"]);
	if (raw["last_error"] !== undefined) runtime.lastError = decodeIssue(raw["last_error"]);
	if (phase === "running" && runtime.lease === undefined) {
		throw new LoopStateFormatError("running loop runtime requires a lease");
	}
	if (phase !== "running" && runtime.lease !== undefined) {
		throw new LoopStateFormatError(`${phase} loop runtime cannot carry a lease`);
	}
	return runtime;
}

function decodeProgress(value: unknown): LoopProgress {
	const raw = asRecord(value, "loop progress");
	const progress: LoopProgress = {
		total: nonnegativeInteger(raw["total"], "loop progress total"),
		pending: nonnegativeInteger(raw["pending"], "loop progress pending"),
		running: nonnegativeInteger(raw["running"], "loop progress running"),
		waiting: nonnegativeInteger(raw["waiting"], "loop progress waiting"),
		completed: nonnegativeInteger(raw["completed"], "loop progress completed"),
		failed: nonnegativeInteger(raw["failed"], "loop progress failed"),
	};
	if (
		progress.pending +
			progress.running +
			progress.waiting +
			progress.completed +
			progress.failed !==
		progress.total
	) {
		throw new LoopStateFormatError("loop progress counts do not sum to total");
	}
	return progress;
}

function decodeLease(value: unknown): LoopLease {
	const raw = asRecord(value, "loop lease");
	const lease = {
		ownerId: nonemptyString(raw["owner_id"], "loop lease owner_id"),
		acquiredAt: timestamp(raw["acquired_at"], "loop lease acquired_at"),
		heartbeatAt: timestamp(raw["heartbeat_at"], "loop lease heartbeat_at"),
	};
	if (Date.parse(lease.heartbeatAt) < Date.parse(lease.acquiredAt)) {
		throw new LoopStateFormatError("loop lease heartbeat precedes acquisition");
	}
	return lease;
}

function decodeIssue(value: unknown): LoopIssue {
	const raw = asRecord(value, "loop issue");
	return {
		code: enumValue(
			raw["code"],
			[
				"missing-tree",
				"invalid-tree",
				"invalid-state",
				"stale-runtime",
				"resume-failed",
				"persistence",
			] as const,
			"loop issue code",
		),
		message: nonemptyString(raw["message"], "loop issue message"),
		recoverable: boolean(raw["recoverable"], "loop issue recoverable"),
	};
}

function decodeMessage(value: unknown, loopId: LoopId, index: number): LoopQuestionMessage {
	const raw = asRecord(value, `message ${index}`);
	if (raw["kind"] !== "question") throw new LoopStateFormatError(`message ${index} kind is invalid`);
	const messageLoopId = nonemptyString(raw["loop_id"], `message ${index} loop_id`);
	if (messageLoopId !== loopId) {
		throw new LoopStateFormatError(`message ${index} belongs to another loop`);
	}
	const message: LoopQuestionMessage = {
		kind: "question",
		id: nonemptyString(raw["id"], `message ${index} id`),
		loopId: messageLoopId,
		runId: nonemptyString(raw["run_id"], `message ${index} run_id`),
		nodeId: nonemptyString(raw["node_id"], `message ${index} node_id`),
		agent: enumValue(raw["agent"], AGENT_KINDS, `message ${index} agent`) as AgentKind,
		request: decodeQuestionRequest(raw["request"], `message ${index} request`),
		state: enumValue(
			raw["state"],
			["open", "dispatching", "answered", "resume-failed", "stale"] as const,
			`message ${index} state`,
		),
		revision: nonnegativeInteger(raw["revision"], `message ${index} revision`),
		createdAt: timestamp(raw["created_at"], `message ${index} created_at`),
		updatedAt: timestamp(raw["updated_at"], `message ${index} updated_at`),
	};
	assignOptionalString(message, "sessionId", raw["session_id"], `message ${index} session_id`);
	assignOptionalString(message, "error", raw["error"], `message ${index} error`);
	if (raw["answer"] !== undefined) message.answer = decodeAnswer(raw["answer"], index);
	if (raw["resume_attempt"] !== undefined) {
		message.resumeAttempt = decodeResumeAttempt(raw["resume_attempt"], index);
	}
	if (message.state === "open" && (message.answer !== undefined || message.resumeAttempt !== undefined)) {
		throw new LoopStateFormatError(`open message ${message.id} cannot have an answer or attempt`);
	}
	if (message.state !== "open" && message.state !== "stale" && message.answer === undefined) {
		throw new LoopStateFormatError(`${message.state} message ${message.id} requires an answer`);
	}
	if (message.answer !== undefined) {
		const answerError = questionAnswerError(message.request, message.answer);
		if (answerError !== undefined) {
			throw new LoopStateFormatError(`message ${message.id} has an invalid answer: ${answerError}`);
		}
	}
	if (
		message.state === "dispatching" &&
		(message.resumeAttempt === undefined ||
			message.resumeAttempt.finishedAt !== undefined ||
			message.resumeAttempt.error !== undefined)
	) {
		throw new LoopStateFormatError(
			`dispatching message ${message.id} requires one unfinished attempt`,
		);
	}
	if (
		message.state === "answered" &&
		(message.resumeAttempt?.finishedAt === undefined || message.resumeAttempt.error !== undefined)
	) {
		throw new LoopStateFormatError(`answered message ${message.id} requires a finished attempt`);
	}
	if (
		message.state === "resume-failed" &&
		(message.resumeAttempt?.finishedAt === undefined || message.resumeAttempt.error === undefined)
	) {
		throw new LoopStateFormatError(`resume-failed message ${message.id} requires an attempt error`);
	}
	return message;
}

function decodeQuestionRequest(value: unknown, what: string): AgentQuestionRequest {
	const raw = asRecord(value, what);
	const requestId = nonemptyString(raw["request_id"], `${what} request_id`);
	const source = enumValue(raw["source"], ["native", "text-fallback"] as const, `${what} source`);
	if (!Array.isArray(raw["questions"]) || raw["questions"].length < 1 || raw["questions"].length > 3) {
		throw new LoopStateFormatError(`${what} must contain one to three questions`);
	}
	const questionIds = new Set<string>();
	const questions = raw["questions"].map((question, index) => {
		const decoded = decodeQuestion(question, `${what} question ${index}`);
		if (questionIds.has(decoded.id)) throw new LoopStateFormatError(`${what} has duplicate question ids`);
		questionIds.add(decoded.id);
		return decoded;
	});
	const request: AgentQuestionRequest = { requestId, questions, source };
	assignOptionalString(request, "context", raw["context"], `${what} context`);
	return request;
}

function decodeQuestion(value: unknown, what: string): AgentQuestion {
	const raw = asRecord(value, what);
	if (!Array.isArray(raw["options"])) throw new LoopStateFormatError(`${what} options must be an array`);
	const optionIds = new Set<string>();
	const options = raw["options"].map((option, index) => {
		const decoded = decodeOption(option, `${what} option ${index}`);
		if (optionIds.has(decoded.id)) throw new LoopStateFormatError(`${what} has duplicate option ids`);
		optionIds.add(decoded.id);
		return decoded;
	});
	const question: AgentQuestion = {
		id: nonemptyString(raw["id"], `${what} id`),
		prompt: nonemptyString(raw["prompt"], `${what} prompt`),
		options,
		multiple: boolean(raw["multiple"], `${what} multiple`),
		allowFreeform: boolean(raw["allow_freeform"], `${what} allow_freeform`),
	};
	assignOptionalString(question, "context", raw["context"], `${what} context`);
	if (options.length === 0 && !question.allowFreeform) {
		throw new LoopStateFormatError(`${what} has no valid answer mode`);
	}
	return question;
}

function decodeOption(value: unknown, what: string): QuestionOption {
	const raw = asRecord(value, what);
	const option: QuestionOption = {
		id: nonemptyString(raw["id"], `${what} id`),
		label: nonemptyString(raw["label"], `${what} label`),
	};
	assignOptionalString(option, "description", raw["description"], `${what} description`);
	return option;
}

function decodeAnswer(value: unknown, index: number): QuestionAnswer {
	const raw = asRecord(value, `message ${index} answer`);
	if (!Array.isArray(raw["responses"])) {
		throw new LoopStateFormatError(`message ${index} answer responses must be an array`);
	}
	return {
		submissionId: nonemptyString(raw["submission_id"], `message ${index} submission_id`),
		responses: raw["responses"].map((response, responseIndex) =>
			decodeResponse(response, `message ${index} response ${responseIndex}`),
		),
		submittedAt: timestamp(raw["submitted_at"], `message ${index} submitted_at`),
	};
}

function decodeResponse(value: unknown, what: string): QuestionResponse {
	const raw = asRecord(value, what);
	if (!Array.isArray(raw["option_ids"]) || raw["option_ids"].some((id) => typeof id !== "string")) {
		throw new LoopStateFormatError(`${what} option_ids must be strings`);
	}
	return {
		questionId: nonemptyString(raw["question_id"], `${what} question_id`),
		text: typeof raw["text"] === "string" ? raw["text"] : "",
		optionIds: raw["option_ids"] as string[],
	};
}

function decodeResumeAttempt(value: unknown, index: number): ResumeAttempt {
	const raw = asRecord(value, `message ${index} resume_attempt`);
	const attempt: ResumeAttempt = {
		id: nonemptyString(raw["id"], `message ${index} resume_attempt id`),
		startedAt: timestamp(raw["started_at"], `message ${index} resume_attempt started_at`),
	};
	assignOptionalTimestamp(attempt, "finishedAt", raw["finished_at"], `message ${index} resume_attempt finished_at`);
	assignOptionalString(attempt, "error", raw["error"], `message ${index} resume_attempt error`);
	return attempt;
}

function validateRuntimeMessages(runtime: LoopRuntimeState, messages: LoopQuestionMessage[]): void {
	const open = messages.filter((message) => message.state === "open");
	const dispatching = messages.filter((message) => message.state === "dispatching");
	if (open.length > runtime.progress.waiting) {
		throw new LoopStateFormatError("open questions exceed waiting nodes");
	}
	if (dispatching.length > runtime.progress.running) {
		throw new LoopStateFormatError("dispatching questions exceed running nodes");
	}
	if (runtime.phase === "waiting" && runtime.progress.running > 0) {
		throw new LoopStateFormatError("waiting runtime cannot have running nodes");
	}
}

function loopStateToWire(document: LoopStateDocument): unknown {
	return {
		schema_version: document.schemaVersion,
		loop_id: document.loopId,
		revision: document.revision,
		runtime: runtimeToWire(document.runtime),
		messages: document.messages.map(messageToWire),
	};
}

function runtimeToWire(runtime: LoopRuntimeState): unknown {
	return withoutUndefined({
		phase: runtime.phase,
		run_id: runtime.runId,
		tree_revision: runtime.treeRevision,
		progress: { ...runtime.progress },
		lease: runtime.lease === undefined ? undefined : {
			owner_id: runtime.lease.ownerId,
			acquired_at: runtime.lease.acquiredAt,
			heartbeat_at: runtime.lease.heartbeatAt,
		},
		started_at: runtime.startedAt,
		finished_at: runtime.finishedAt,
		updated_at: runtime.updatedAt,
		last_error: runtime.lastError === undefined ? undefined : {
			code: runtime.lastError.code,
			message: runtime.lastError.message,
			recoverable: runtime.lastError.recoverable,
		},
	});
}

function messageToWire(message: LoopMessage): unknown {
	return withoutUndefined({
		kind: message.kind,
		id: message.id,
		loop_id: message.loopId,
		run_id: message.runId,
		node_id: message.nodeId,
		agent: message.agent,
		session_id: message.sessionId,
		request: requestToWire(message.request),
		state: message.state,
		revision: message.revision,
		created_at: message.createdAt,
		updated_at: message.updatedAt,
		answer: message.answer === undefined ? undefined : answerToWire(message.answer),
		resume_attempt: message.resumeAttempt === undefined ? undefined : withoutUndefined({
			id: message.resumeAttempt.id,
			started_at: message.resumeAttempt.startedAt,
			finished_at: message.resumeAttempt.finishedAt,
			error: message.resumeAttempt.error,
		}),
		error: message.error,
	});
}

function requestToWire(request: AgentQuestionRequest): unknown {
	return withoutUndefined({
		request_id: request.requestId,
		source: request.source,
		context: request.context,
		questions: request.questions.map((question) => withoutUndefined({
			id: question.id,
			prompt: question.prompt,
			options: question.options.map((option) => withoutUndefined({
				id: option.id,
				label: option.label,
				description: option.description,
			})),
			multiple: question.multiple,
			allow_freeform: question.allowFreeform,
			context: question.context,
		})),
	});
}

function answerToWire(answer: QuestionAnswer): unknown {
	return {
		submission_id: answer.submissionId,
		submitted_at: answer.submittedAt,
		responses: answer.responses.map((response) => ({
			question_id: response.questionId,
			text: response.text,
			option_ids: response.optionIds,
		})),
	};
}

function withoutUndefined(value: Record<string, unknown>): Record<string, unknown> {
	return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined));
}

function asRecord(value: unknown, what: string): Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new LoopStateFormatError(`${what} must be an object`);
	}
	return value as Record<string, unknown>;
}

function safeInteger(value: unknown, what: string): number {
	if (!Number.isSafeInteger(value)) throw new LoopStateFormatError(`${what} must be a safe integer`);
	return value as number;
}

function nonnegativeInteger(value: unknown, what: string): number {
	const parsed = safeInteger(value, what);
	if (parsed < 0) throw new LoopStateFormatError(`${what} must be nonnegative`);
	return parsed;
}

function nonemptyString(value: unknown, what: string): string {
	if (typeof value !== "string" || value.trim() === "") {
		throw new LoopStateFormatError(`${what} must be a nonempty string`);
	}
	return value;
}

function timestamp(value: unknown, what: string): IsoTimestamp {
	const text = nonemptyString(value, what);
	if (!Number.isFinite(Date.parse(text))) throw new LoopStateFormatError(`${what} is invalid`);
	return text;
}

function boolean(value: unknown, what: string): boolean {
	if (typeof value !== "boolean") throw new LoopStateFormatError(`${what} must be boolean`);
	return value;
}

function enumValue<const T extends readonly string[]>(
	value: unknown,
	allowed: T,
	what: string,
): T[number] {
	if (typeof value !== "string" || !allowed.includes(value)) {
		throw new LoopStateFormatError(`${what} is invalid`);
	}
	return value as T[number];
}

function assignOptionalString<T extends object, K extends keyof T>(
	target: T,
	key: K,
	value: unknown,
	what: string,
): void {
	if (value !== undefined) target[key] = nonemptyString(value, what) as T[K];
}

function assignOptionalTimestamp<T extends object, K extends keyof T>(
	target: T,
	key: K,
	value: unknown,
	what: string,
): void {
	if (value !== undefined) target[key] = timestamp(value, what) as T[K];
}

function assertLoopId(loopId: string): void {
	if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(loopId)) {
		throw new LoopStateFormatError(`invalid loop id ${loopId}`);
	}
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
