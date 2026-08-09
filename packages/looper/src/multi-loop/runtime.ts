import type { AgentOutcome } from "../agent/types.ts";
import type { AgentKind, NodeId } from "../tree.ts";
import {
	isUnresolvedQuestion,
	type AgentQuestionCandidate,
	type AgentQuestionRequest,
	type AgentTurnOutcome,
	type LoopId,
	type LoopQuestionMessage,
	type LoopRunId,
	type LoopRuntimeState,
} from "./contracts.ts";
import {
	captureAgentInputCandidate,
	canonicalQuestionPayload,
	normalizeAgentTurnOutcome,
} from "./normalize.ts";
import {
	LoopQuestionService,
	type RecordedQuestion,
} from "./questions.ts";
import { LoopStateStore } from "./state.ts";

export interface ProcessAgentTurnInput {
	loopId: LoopId;
	runId: LoopRunId;
	nodeId: NodeId;
	agent: AgentKind;
	result: AgentOutcome;
	initialRuntime?: LoopRuntimeState;
}

export interface ProcessedAgentTurn {
	outcome: AgentTurnOutcome;
	/** Present only after the waiting transition and message are durable. */
	recorded?: RecordedQuestion;
}

/**
 * Runtime edge between adapters and durable questions. It normalizes first,
 * persists waiting state second, and only then hands an event to observers.
 */
export class LoopAgentRuntime {
	private readonly states: LoopStateStore;
	private readonly questions: LoopQuestionService;

	constructor(states: LoopStateStore, questions: LoopQuestionService) {
		this.states = states;
		this.questions = questions;
	}

	async processTurn(input: ProcessAgentTurnInput): Promise<ProcessedAgentTurn> {
		const captured = captureAgentInputCandidate(input.result);
		let candidate = captured.inputRequest;
		let ordinal = 0;
		if (!captured.failed && candidate !== undefined) {
			if (candidate.context === undefined && captured.finalMessage.trim() !== "") {
				candidate = { ...candidate, context: captured.finalMessage.trimEnd() };
			}
			const state = await this.states.read(input.loopId);
			const sameOwner =
				state?.messages.filter(
					(message) => message.runId === input.runId && message.nodeId === input.nodeId,
				) ?? [];
			const replay =
				candidate.requestId === undefined ? replayRequest(candidate, sameOwner) : undefined;
			if (replay !== undefined) {
				candidate = { ...candidate, requestId: replay.requestId };
				ordinal = sameOwner.findIndex((message) => message.request.requestId === replay.requestId);
			} else {
				ordinal = sameOwner.length;
			}
		}
		const outcome = normalizeAgentTurnOutcome(
			{ ...captured, ...(candidate === undefined ? {} : { inputRequest: candidate }) },
			{ loopId: input.loopId, runId: input.runId, nodeId: input.nodeId, ordinal },
		);
		if (outcome.kind !== "waiting-for-input") return { outcome };
		const recorded = await this.questions.recordQuestion({
			loopId: input.loopId,
			runId: input.runId,
			nodeId: input.nodeId,
			agent: input.agent,
			...(outcome.sessionId === undefined ? {} : { sessionId: outcome.sessionId }),
			request: outcome.request,
			...(input.initialRuntime === undefined ? {} : { initialRuntime: input.initialRuntime }),
		});
		return { outcome: { ...outcome, request: recorded.message.request }, recorded };
	}
}

function replayRequest(
	candidate: AgentQuestionCandidate,
	messages: readonly LoopQuestionMessage[],
): AgentQuestionRequest | undefined {
	const candidatePayload = payloadWithoutRequestId({ ...candidate, requestId: "candidate" });
	for (const message of messages) {
		// An unresolved record can be a replay after a process restart. Once the
		// prior request is answered, the same payload is a legitimate new question
		// and receives the next ordinal-derived id.
		if (!isUnresolvedQuestion(message)) continue;
		if (payloadWithoutRequestId(message.request) === candidatePayload) return message.request;
	}
	return undefined;
}

function payloadWithoutRequestId(request: AgentQuestionRequest): string {
	return canonicalQuestionPayload({ ...request, requestId: "_" });
}
