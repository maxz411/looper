import { createHash, randomUUID } from "node:crypto";

import {
	MULTI_LOOP_SCHEMA_VERSION,
	isUnresolvedQuestion,
	questionAnswerError,
	type AgentInputRequestEvent,
	type AgentQuestionRequest,
	type LoopId,
	type LoopLease,
	type LoopMessageId,
	type LoopProgress,
	type LoopQuestionMessage,
	type LoopRunId,
	type LoopRuntimeState,
	type LoopStateDocument,
	type QuestionAnswer,
} from "./contracts.ts";
import { canonicalQuestionPayload } from "./normalize.ts";
import {
	LoopStateConflictError,
	LoopStateStore,
	leaseDisposition,
} from "./state.ts";
import type { AgentKind, NodeId } from "../tree.ts";

export interface RecordQuestionInput {
	loopId: LoopId;
	runId: LoopRunId;
	nodeId: NodeId;
	agent: AgentKind;
	sessionId?: string;
	request: AgentQuestionRequest;
	/** Needed only when the loop state has not yet been initialized. */
	initialRuntime?: LoopRuntimeState;
}

export interface RecordedQuestion {
	message: LoopQuestionMessage;
	created: boolean;
	/** Publish only after recordQuestion resolves. */
	event: AgentInputRequestEvent;
}

export interface SubmitQuestionInput {
	loopId: LoopId;
	messageId: LoopMessageId;
	expectedMessageRevision: number;
	answer: QuestionAnswer;
}

export interface RetryQuestionInput {
	loopId: LoopId;
	messageId: LoopMessageId;
	expectedMessageRevision: number;
}

export interface ResumeDispatch {
	loopId: LoopId;
	runId: LoopRunId;
	nodeId: NodeId;
	messageId: LoopMessageId;
	attemptId: string;
	answer: QuestionAnswer;
	prompt: string;
	request: AgentQuestionRequest;
	context?: string;
	sessionId?: string;
}

/** One live engine registration. `dispatch` resolves once continuation is admitted. */
export interface LoopResumeTarget {
	loopId: LoopId;
	runId: LoopRunId;
	ownerId: string;
	dispatch(command: ResumeDispatch): Promise<void>;
}

export interface SubmitQuestionResult {
	message: LoopQuestionMessage;
	idempotent: boolean;
	dispatched: boolean;
}

export class QuestionConflictError extends Error {}
export class ResumeRoutingError extends Error {}

/** Exact loop/run ownership map; it never routes by node id alone. */
export class LoopResumeRouter {
	private readonly targets = new Map<LoopId, LoopResumeTarget>();

	register(target: LoopResumeTarget): () => void {
		const existing = this.targets.get(target.loopId);
		if (existing !== undefined) {
			throw new ResumeRoutingError(`loop ${target.loopId} already has a live runtime owner`);
		}
		this.targets.set(target.loopId, target);
		return () => {
			if (this.targets.get(target.loopId) === target) this.targets.delete(target.loopId);
		};
	}

	target(loopId: LoopId, runId: LoopRunId): LoopResumeTarget {
		const target = this.targets.get(loopId);
		if (target === undefined) throw new ResumeRoutingError(`loop ${loopId} has no live runtime owner`);
		if (target.runId !== runId) {
			throw new ResumeRoutingError(
				`loop ${loopId} owns run ${target.runId}, not question run ${runId}`,
			);
		}
		return target;
	}
}

/** Durable question lifecycle and resume dispatch; contains no scheduling logic. */
export class LoopQuestionService {
	private readonly states: LoopStateStore;
	private readonly router: LoopResumeRouter;
	private readonly now: () => Date;

	constructor(
		states: LoopStateStore,
		router: LoopResumeRouter,
		options: { now?: () => Date } = {},
	) {
		this.states = states;
		this.router = router;
		this.now = options.now ?? (() => new Date());
	}

	/** Persist both the open message and running -> waiting node transition. */
	async recordQuestion(input: RecordQuestionInput): Promise<RecordedQuestion> {
		let created = false;
		let selected: LoopQuestionMessage | undefined;
		const initialRuntime = input.initialRuntime;
		const document = await this.states.mutate(
			input.loopId,
			(current) => {
				assertRuntimeOwner(current, input.runId, input.nodeId);
				const existing = current.messages.find(
					(message) =>
						message.runId === input.runId &&
						message.nodeId === input.nodeId &&
						message.request.requestId === input.request.requestId,
				);
				if (existing !== undefined) {
					if (
						existing.agent !== input.agent ||
						canonicalQuestionPayload(existing.request) !== canonicalQuestionPayload(input.request)
					) {
						throw new QuestionConflictError(
							`request ${input.request.requestId} was already recorded with different content`,
						);
					}
					selected = existing;
					return undefined;
				}
				const unresolvedOwner = current.messages.find(
					(message) =>
						message.runId === input.runId &&
						message.nodeId === input.nodeId &&
						isUnresolvedQuestion(message),
				);
				if (unresolvedOwner !== undefined) {
					throw new QuestionConflictError(
						`node ${input.nodeId} already owns unresolved question ${unresolvedOwner.id}`,
					);
				}
				if (current.runtime.progress.running < 1) {
					throw new QuestionConflictError(
						`loop ${input.loopId} has no running node to transition to waiting`,
					);
				}
				const timestamp = this.now().toISOString();
				const message: LoopQuestionMessage = {
					kind: "question",
					id: messageId(input),
					loopId: input.loopId,
					runId: input.runId,
					nodeId: input.nodeId,
					agent: input.agent,
					...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
					request: input.request,
					state: "open",
					revision: 1,
					createdAt: timestamp,
					updatedAt: timestamp,
				};
				const progress = moveProgress(current.runtime.progress, "running", "waiting");
				const stillRunning = progress.running > 0;
				created = true;
				selected = message;
				return {
					...current,
					runtime: {
						...current.runtime,
						runId: current.runtime.runId ?? input.runId,
						phase: stillRunning ? "running" : "waiting",
						progress,
						updatedAt: timestamp,
						...(stillRunning ? {} : { lease: undefined }),
					},
					messages: [...current.messages, message],
				};
			},
			initialRuntime === undefined
				? {}
				: {
						create: () => ({
							schemaVersion: MULTI_LOOP_SCHEMA_VERSION,
							loopId: input.loopId,
							revision: 0,
							runtime: initialRuntime,
							messages: [],
						}),
					},
		);
		const message = selected ?? document.messages.find((item) => item.id === messageId(input));
		if (message === undefined) throw new QuestionConflictError("question persistence lost its message");
		return { message, created, event: { kind: "input-request", request: message.request } };
	}

	async submitAnswer(input: SubmitQuestionInput): Promise<SubmitQuestionResult> {
		return this.dispatch(input, false);
	}

	async retryAnswer(input: RetryQuestionInput): Promise<SubmitQuestionResult> {
		const document = await this.states.read(input.loopId);
		const message = document?.messages.find((item) => item.id === input.messageId);
		if (message?.answer === undefined) {
			throw new QuestionConflictError(`message ${input.messageId} has no stored answer to retry`);
		}
		return this.dispatch(
			{
				loopId: input.loopId,
				messageId: input.messageId,
				expectedMessageRevision: input.expectedMessageRevision,
				answer: message.answer,
			},
			true,
		);
	}

	/** Persist stale ownership without deleting the audit record. */
	async markStale(
		loopId: LoopId,
		messageId: LoopMessageId,
		reason: string,
	): Promise<LoopQuestionMessage> {
		let selected: LoopQuestionMessage | undefined;
		await this.states.mutate(loopId, (current) => {
			const index = current.messages.findIndex((message) => message.id === messageId);
			const prior = current.messages[index];
			if (prior === undefined) throw new QuestionConflictError(`unknown message ${messageId}`);
			if (prior.state === "answered" || prior.state === "stale") {
				selected = prior;
				return undefined;
			}
			const timestamp = this.now().toISOString();
			const message: LoopQuestionMessage = {
				...prior,
				state: "stale",
				revision: prior.revision + 1,
				updatedAt: timestamp,
				error: reason,
			};
			const messages = [...current.messages];
			messages[index] = message;
			selected = message;
			return { ...current, runtime: { ...current.runtime, updatedAt: timestamp }, messages };
		});
		if (selected === undefined) throw new QuestionConflictError(`unknown message ${messageId}`);
		return selected;
	}

	private async dispatch(
		input: SubmitQuestionInput,
		retry: boolean,
	): Promise<SubmitQuestionResult> {
		const first = await this.states.read(input.loopId);
		if (first === undefined) throw new QuestionConflictError(`unknown message ${input.messageId}`);
		const found = first.messages.find((message) => message.id === input.messageId);
		if (found === undefined) throw new QuestionConflictError(`unknown message ${input.messageId}`);
		if (found.loopId !== input.loopId) throw new QuestionConflictError("message belongs to another loop");
		assertRuntimeOwner(first, found.runId, found.nodeId);
		if (!retry && found.state !== "open") {
			if (
				found.answer?.submissionId === input.answer.submissionId &&
				answersEqual(found.answer, input.answer)
			) {
				return { message: found, idempotent: true, dispatched: false };
			}
			throw new QuestionConflictError(`message ${found.id} is ${found.state}, not open`);
		}
		if (found.revision !== input.expectedMessageRevision) {
			throw new QuestionConflictError(
				`message revision changed: expected ${input.expectedMessageRevision}, found ${found.revision}`,
			);
		}
		if (
			retry &&
			((found.state !== "resume-failed" && found.state !== "dispatching") ||
				found.answer === undefined)
		) {
			throw new QuestionConflictError(`message ${found.id} is not eligible for retry`);
		}
		const validation = questionAnswerError(found.request, input.answer);
		if (validation !== undefined) throw new QuestionConflictError(validation);

		let target: LoopResumeTarget;
		try {
			target = this.router.target(input.loopId, found.runId);
		} catch (error) {
			const failed = await this.persistRoutingFailure(input, retry, errorMessage(error));
			if (failed.idempotent) return failed;
			throw error;
		}
		let prepared: LoopQuestionMessage | undefined;
		let idempotent = false;
		let attemptId: string | undefined;

		await this.states.mutate(input.loopId, (current) => {
			const index = current.messages.findIndex((message) => message.id === input.messageId);
			const prior = current.messages[index];
			if (prior === undefined) throw new QuestionConflictError(`unknown message ${input.messageId}`);
			assertRuntimeOwner(current, prior.runId, prior.nodeId);
			if (prior.revision !== input.expectedMessageRevision) {
				if (
					prior.answer?.submissionId === input.answer.submissionId &&
					answersEqual(prior.answer, input.answer)
				) {
					prepared = prior;
					idempotent = true;
					return undefined;
				}
				throw new QuestionConflictError(
					`message revision changed: expected ${input.expectedMessageRevision}, found ${prior.revision}`,
				);
			}
			const recoveringAmbiguousDispatch = retry && prior.state === "dispatching";
			if (retry) {
				if (
					(prior.state !== "resume-failed" && prior.state !== "dispatching") ||
					prior.answer === undefined
				) {
					throw new QuestionConflictError(`message ${prior.id} is not eligible for retry`);
				}
				if (
					recoveringAmbiguousDispatch &&
					leaseDisposition(current.runtime.lease, this.now()) === "live"
				) {
					throw new QuestionConflictError("cannot retry a dispatch owned by a live runtime");
				}
				if (!answersEqual(prior.answer, input.answer)) {
					throw new QuestionConflictError("retry cannot replace the stored answer");
				}
			} else if (prior.state !== "open") {
				if (
					prior.answer?.submissionId === input.answer.submissionId &&
					answersEqual(prior.answer, input.answer)
				) {
					prepared = prior;
					idempotent = true;
					return undefined;
				}
				throw new QuestionConflictError(`message ${prior.id} is ${prior.state}, not open`);
			}
			const validation = questionAnswerError(prior.request, input.answer);
			if (validation !== undefined) throw new QuestionConflictError(validation);
			if (
				(!recoveringAmbiguousDispatch && current.runtime.progress.waiting < 1) ||
				(recoveringAmbiguousDispatch && current.runtime.progress.running < 1)
			) {
				throw new QuestionConflictError("question owner is not waiting");
			}
			const now = this.now();
			const timestamp = now.toISOString();
			const currentLease = current.runtime.lease;
			if (
				currentLease !== undefined &&
				leaseDisposition(currentLease, now) === "live" &&
				currentLease.ownerId !== target.ownerId
			) {
				throw new ResumeRoutingError(`loop ${input.loopId} is owned by another live runtime`);
			}
			const keepLease =
				currentLease?.ownerId === target.ownerId && leaseDisposition(currentLease, now) === "live";
			const lease: LoopLease = keepLease
				? currentLease
				: { ownerId: target.ownerId, acquiredAt: timestamp, heartbeatAt: timestamp };
			attemptId = randomUUID().toLowerCase();
			const answer: QuestionAnswer = {
				...input.answer,
				submittedAt: prior.answer?.submittedAt ?? input.answer.submittedAt,
			};
			const message: LoopQuestionMessage = {
				...prior,
				state: "dispatching",
				revision: prior.revision + 1,
				updatedAt: timestamp,
				answer,
				resumeAttempt: { id: attemptId, startedAt: timestamp },
				error: undefined,
			};
			const messages = [...current.messages];
			messages[index] = message;
			prepared = message;
			return {
				...current,
				runtime: {
					...current.runtime,
					phase: "running",
					progress: recoveringAmbiguousDispatch
						? current.runtime.progress
						: moveProgress(current.runtime.progress, "waiting", "running"),
					lease,
					updatedAt: timestamp,
					lastError: undefined,
				},
				messages,
			};
		});

		const dispatching = prepared;
		if (dispatching === undefined) throw new QuestionConflictError("answer dispatch was not persisted");
		if (idempotent) return { message: dispatching, idempotent: true, dispatched: false };
		const dispatchAttempt = attemptId;
		if (dispatchAttempt === undefined || dispatching.answer === undefined) {
			throw new QuestionConflictError("answer dispatch is missing durable attempt data");
		}
		const command: ResumeDispatch = {
			loopId: dispatching.loopId,
			runId: dispatching.runId,
			nodeId: dispatching.nodeId,
			messageId: dispatching.id,
			attemptId: dispatchAttempt,
			answer: dispatching.answer,
			prompt: renderAnswerPrompt(dispatching),
			request: dispatching.request,
			...(dispatching.request.context === undefined
				? {}
				: { context: dispatching.request.context }),
			...(dispatching.sessionId === undefined ? {} : { sessionId: dispatching.sessionId }),
		};
		try {
			await target.dispatch(command);
		} catch (error) {
			await this.failAttempt(input.loopId, dispatching.id, dispatchAttempt, errorMessage(error));
			throw error;
		}
		// Admission has happened. If this durable acknowledgement fails, leave the
		// record dispatching: replaying automatically would duplicate an ambiguous
		// external side effect.
		const answered = await this.finishAttempt(input.loopId, dispatching.id, dispatchAttempt);
		return { message: answered, idempotent: false, dispatched: true };
	}

	/** Retain a valid submission even when no exact runtime can accept it yet. */
	private async persistRoutingFailure(
		input: SubmitQuestionInput,
		retry: boolean,
		error: string,
	): Promise<SubmitQuestionResult> {
		let selected: LoopQuestionMessage | undefined;
		let idempotent = false;
		await this.states.mutate(input.loopId, (current) => {
			const index = current.messages.findIndex((message) => message.id === input.messageId);
			const prior = current.messages[index];
			if (prior === undefined) throw new QuestionConflictError(`unknown message ${input.messageId}`);
			assertRuntimeOwner(current, prior.runId, prior.nodeId);
			if (prior.revision !== input.expectedMessageRevision) {
				if (
					!retry &&
					prior.answer?.submissionId === input.answer.submissionId &&
					answersEqual(prior.answer, input.answer)
				) {
					selected = prior;
					idempotent = true;
					return undefined;
				}
				throw new QuestionConflictError(
					`message revision changed: expected ${input.expectedMessageRevision}, found ${prior.revision}`,
				);
			}
			const recoveringAmbiguousDispatch = retry && prior.state === "dispatching";
			if (retry) {
				if (
					(prior.state !== "resume-failed" && prior.state !== "dispatching") ||
					prior.answer === undefined
				) {
					throw new QuestionConflictError(`message ${prior.id} is not eligible for retry`);
				}
				if (
					recoveringAmbiguousDispatch &&
					leaseDisposition(current.runtime.lease, this.now()) === "live"
				) {
					throw new QuestionConflictError("cannot retry a dispatch owned by a live runtime");
				}
				if (!answersEqual(prior.answer, input.answer)) {
					throw new QuestionConflictError("retry cannot replace the stored answer");
				}
			} else if (prior.state !== "open") {
				if (
					prior.answer?.submissionId === input.answer.submissionId &&
					answersEqual(prior.answer, input.answer)
				) {
					selected = prior;
					idempotent = true;
					return undefined;
				}
				throw new QuestionConflictError(`message ${prior.id} is ${prior.state}, not open`);
			}
			const validation = questionAnswerError(prior.request, input.answer);
			if (validation !== undefined) throw new QuestionConflictError(validation);
			if (
				(!recoveringAmbiguousDispatch && current.runtime.progress.waiting < 1) ||
				(recoveringAmbiguousDispatch && current.runtime.progress.running < 1)
			) {
				throw new QuestionConflictError("question owner is not waiting");
			}

			const timestamp = this.now().toISOString();
			const attemptId = randomUUID().toLowerCase();
			const progress = recoveringAmbiguousDispatch
				? moveProgress(current.runtime.progress, "running", "waiting")
				: current.runtime.progress;
			const message: LoopQuestionMessage = {
				...prior,
				state: "resume-failed",
				revision: prior.revision + 1,
				updatedAt: timestamp,
				answer: {
					...input.answer,
					submittedAt: prior.answer?.submittedAt ?? input.answer.submittedAt,
				},
				resumeAttempt: {
					id: attemptId,
					startedAt: timestamp,
					finishedAt: timestamp,
					error,
				},
				error,
			};
			const messages = [...current.messages];
			messages[index] = message;
			selected = message;
			return {
				...current,
				runtime: {
					...current.runtime,
					phase: progress.running > 0 ? "running" : "waiting",
					progress,
					...(progress.running > 0 ? {} : { lease: undefined }),
					updatedAt: timestamp,
					lastError: { code: "resume-failed", message: error, recoverable: true },
				},
				messages,
			};
		});
		if (selected === undefined) throw new QuestionConflictError("resume failure was not persisted");
		return { message: selected, idempotent, dispatched: false };
	}

	private async finishAttempt(
		loopId: LoopId,
		messageId: LoopMessageId,
		attemptId: string,
	): Promise<LoopQuestionMessage> {
		let selected: LoopQuestionMessage | undefined;
		await this.states.mutate(loopId, (current) => {
			const index = current.messages.findIndex((message) => message.id === messageId);
			const prior = current.messages[index];
			if (
				prior === undefined ||
				prior.state !== "dispatching" ||
				prior.resumeAttempt?.id !== attemptId
			) {
				throw new QuestionConflictError("resume attempt no longer owns the message");
			}
			const timestamp = this.now().toISOString();
			const message: LoopQuestionMessage = {
				...prior,
				state: "answered",
				revision: prior.revision + 1,
				updatedAt: timestamp,
				resumeAttempt: { ...prior.resumeAttempt, finishedAt: timestamp },
			};
			const messages = [...current.messages];
			messages[index] = message;
			selected = message;
			return { ...current, runtime: { ...current.runtime, updatedAt: timestamp }, messages };
		});
		if (selected === undefined) throw new QuestionConflictError("answered message was not persisted");
		return selected;
	}

	private async failAttempt(
		loopId: LoopId,
		messageId: LoopMessageId,
		attemptId: string,
		error: string,
	): Promise<void> {
		await this.states.mutate(loopId, (current) => {
			const index = current.messages.findIndex((message) => message.id === messageId);
			const prior = current.messages[index];
			if (
				prior === undefined ||
				prior.state !== "dispatching" ||
				prior.resumeAttempt?.id !== attemptId
			) {
				return undefined;
			}
			const timestamp = this.now().toISOString();
			const progress = moveProgress(current.runtime.progress, "running", "waiting");
			const message: LoopQuestionMessage = {
				...prior,
				state: "resume-failed",
				revision: prior.revision + 1,
				updatedAt: timestamp,
				resumeAttempt: { ...prior.resumeAttempt, finishedAt: timestamp, error },
				error,
			};
			const messages = [...current.messages];
			messages[index] = message;
			return {
				...current,
				runtime: {
					...current.runtime,
					phase: progress.running > 0 ? "running" : "waiting",
					progress,
					...(progress.running > 0 ? {} : { lease: undefined }),
					updatedAt: timestamp,
					lastError: { code: "resume-failed", message: error, recoverable: true },
				},
				messages,
			};
		});
	}
}

export function renderAnswerPrompt(message: LoopQuestionMessage): string {
	if (message.answer === undefined) throw new QuestionConflictError("message has no answer");
	const byId = new Map(message.request.questions.map((question) => [question.id, question]));
	const lines = ["User answers to your input request:"];
	for (const response of message.answer.responses) {
		const question = byId.get(response.questionId);
		if (question === undefined) continue;
		const choices = response.optionIds.map(
			(optionId) => question.options.find((option) => option.id === optionId)?.label ?? optionId,
		);
		const parts = [...choices];
		if (response.text.trim() !== "") parts.push(response.text.trim());
		lines.push(`- ${question.prompt}: ${parts.join(", ")}`);
	}
	return lines.join("\n");
}

function assertRuntimeOwner(
	document: LoopStateDocument,
	runId: LoopRunId,
	nodeId: NodeId,
): void {
	if (document.runtime.runId !== undefined && document.runtime.runId !== runId) {
		throw new QuestionConflictError(
			`loop ${document.loopId} owns run ${document.runtime.runId}, not ${runId}`,
		);
	}
	if (nodeId.trim() === "") throw new QuestionConflictError("question node id is empty");
}

function moveProgress(
	progress: LoopProgress,
	from: "running" | "waiting",
	to: "running" | "waiting",
): LoopProgress {
	if (progress[from] < 1) throw new QuestionConflictError(`progress has no ${from} node`);
	return { ...progress, [from]: progress[from] - 1, [to]: progress[to] + 1 };
}

function messageId(input: RecordQuestionInput): string {
	const value = JSON.stringify([input.loopId, input.runId, input.nodeId, input.request.requestId]);
	return `question-${createHash("sha256").update(value).digest("hex").slice(0, 32)}`;
}

function answersEqual(left: QuestionAnswer, right: QuestionAnswer): boolean {
	if (left.submissionId !== right.submissionId) return false;
	const canonical = (answer: QuestionAnswer) =>
		answer.responses
			.map((response) => ({
				questionId: response.questionId,
				text: response.text,
				optionIds: [...response.optionIds].sort(),
			}))
			.sort((a, b) => (a.questionId < b.questionId ? -1 : a.questionId > b.questionId ? 1 : 0));
	return JSON.stringify(canonical(left)) === JSON.stringify(canonical(right));
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export { LoopStateConflictError };
