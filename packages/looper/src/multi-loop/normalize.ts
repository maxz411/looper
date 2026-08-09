import { createHash } from "node:crypto";

import {
	TEXT_QUESTION_PREFIX,
	parseTextQuestionFallback,
	type AgentQuestion,
	type AgentQuestionCandidate,
	type AgentQuestionRequest,
	type AgentTurnOutcome,
	type LoopId,
	type LoopRunId,
	type QuestionOption,
} from "./contracts.ts";
import type { NodeId } from "../tree.ts";
import type { TokenUsage } from "../agent/types.ts";

export interface QuestionNormalizationScope {
	loopId: LoopId;
	runId: LoopRunId;
	nodeId: NodeId;
	/** Stable ordinal of this request within the node's run, starting at zero. */
	ordinal: number;
}

export interface RawAgentTurnResult {
	sessionId?: string;
	finalMessage: string;
	usage?: TokenUsage;
	failed: boolean;
	/** A complete native tool request captured by the adapter. */
	inputRequest?: AgentQuestionCandidate;
	error?: string;
}

/** Capture a valid final-line fallback without requiring loop identity yet. */
export function captureAgentInputCandidate<T extends RawAgentTurnResult>(
	result: T,
): T & { inputRequest?: AgentQuestionCandidate } {
	const fallback = fallbackFromFinalMessage(result.finalMessage);
	if (result.failed) {
		return fallback === undefined ? result : { ...result, finalMessage: fallback.precedingText };
	}
	if (result.inputRequest !== undefined) {
		return fallback === undefined ? result : { ...result, finalMessage: fallback.precedingText };
	}
	if (fallback === undefined) return result;
	return {
		...result,
		finalMessage: fallback.precedingText,
		inputRequest: fallback.candidate,
	};
}

/** Validate and supply a deterministic request id when the adapter has none. */
export function normalizeAgentQuestionCandidate(
	candidate: AgentQuestionCandidate,
	scope: QuestionNormalizationScope,
): AgentQuestionRequest {
	if (!Number.isSafeInteger(scope.ordinal) || scope.ordinal < 0) {
		throw new Error("question request ordinal must be a nonnegative safe integer");
	}
	const questions = candidate.questions.map((question) => normalizeQuestion(question));
	if (questions.length < 1 || questions.length > 3) {
		throw new Error("question request must contain one to three questions");
	}
	if (new Set(questions.map((question) => question.id)).size !== questions.length) {
		throw new Error("question ids must be unique");
	}
	const payload = {
		questions,
		source: candidate.source,
		...(candidate.context === undefined ? {} : { context: requireText(candidate.context, "request context") }),
	};
	const supplied = candidate.requestId?.trim();
	const requestId = supplied && supplied !== "" ? supplied : derivedRequestId(scope, payload);
	return { requestId, ...payload };
}

/**
 * Convert an adapter's backward-compatible result into the platform turn union.
 * Native structured input wins over the explicit final-line text fallback.
 */
export function normalizeAgentTurnOutcome(
	result: RawAgentTurnResult,
	scope: QuestionNormalizationScope,
): AgentTurnOutcome {
	if (result.failed) {
		return {
			kind: "failed",
			...(result.sessionId === undefined ? {} : { sessionId: result.sessionId }),
			finalMessage: result.finalMessage,
			...(result.usage === undefined ? {} : { usage: result.usage }),
			...(result.error === undefined ? {} : { error: result.error }),
		};
	}

	const fallback = fallbackFromFinalMessage(result.finalMessage);
	const candidate = result.inputRequest ?? fallback?.candidate;
	if (candidate !== undefined) {
		const request = normalizeAgentQuestionCandidate(candidate, scope);
		return {
			kind: "waiting-for-input",
			...(result.sessionId === undefined ? {} : { sessionId: result.sessionId }),
			finalMessage:
				result.inputRequest === undefined && fallback !== undefined
					? fallback.precedingText
					: result.finalMessage,
			...(result.usage === undefined ? {} : { usage: result.usage }),
			request,
		};
	}

	return {
		kind: "completed",
		...(result.sessionId === undefined ? {} : { sessionId: result.sessionId }),
		finalMessage: result.finalMessage,
		...(result.usage === undefined ? {} : { usage: result.usage }),
	};
}

/** Parse the one conservative text marker and preserve only its preceding context. */
export function fallbackFromFinalMessage(
	text: string,
): { candidate: AgentQuestionCandidate; precedingText: string } | undefined {
	const candidate = parseTextQuestionFallback(text);
	if (candidate === undefined) return undefined;
	const lines = text.split(/\r?\n/);
	let markerIndex = -1;
	for (let index = lines.length - 1; index >= 0; index -= 1) {
		const line = lines[index];
		if (line !== undefined && line.trim() !== "") {
			markerIndex = index;
			break;
		}
	}
	if (markerIndex < 0 || !lines[markerIndex]?.trim().startsWith(TEXT_QUESTION_PREFIX)) {
		return undefined;
	}
	const precedingText = lines.slice(0, markerIndex).join("\n").trimEnd();
	return {
		candidate:
			candidate.context === undefined && precedingText.trim() !== ""
				? { ...candidate, context: precedingText }
				: candidate,
		precedingText,
	};
}

/**
 * Normalize known native request-user-input/AskUserQuestion payloads. Unknown
 * tool names or malformed shapes remain ordinary tool activity.
 */
export function parseNativeQuestionTool(value: unknown): AgentQuestionCandidate | undefined {
	if (!isRecord(value)) return undefined;
	const name = stringAt(value, ["name", "tool", "tool_name", "type"]);
	if (
		name === undefined ||
		!["request_user_input", "askuserquestion", "user_input_request"].includes(
			name.toLowerCase(),
		)
	) {
		return undefined;
	}
	const rawInput = value["input"] ?? value["arguments"] ?? value;
	const input = jsonObject(rawInput);
	if (input === undefined) return undefined;
	const rawQuestions = input["questions"];
	if (!Array.isArray(rawQuestions) || rawQuestions.length < 1 || rawQuestions.length > 3) {
		return undefined;
	}
	const questions: AgentQuestion[] = [];
	for (const [index, rawQuestion] of rawQuestions.entries()) {
		const question = nativeQuestion(rawQuestion, index);
		if (question === undefined) return undefined;
		questions.push(question);
	}
	if (new Set(questions.map((question) => question.id)).size !== questions.length) return undefined;
	const requestId = stringAt(value, ["id", "call_id", "tool_use_id", "request_id"]);
	const context = optionalNonempty(input["context"]);
	return {
		...(requestId === undefined ? {} : { requestId }),
		questions,
		source: "native",
		...(context === undefined ? {} : { context }),
	};
}

function nativeQuestion(value: unknown, index: number): AgentQuestion | undefined {
	if (!isRecord(value)) return undefined;
	const prompt = optionalNonempty(value["prompt"] ?? value["question"]);
	if (prompt === undefined) return undefined;
	const id = optionalNonempty(value["id"] ?? value["header"]) ?? `q${index + 1}`;
	const rawOptions = value["options"] ?? [];
	if (!Array.isArray(rawOptions)) return undefined;
	const options: QuestionOption[] = [];
	for (const [optionIndex, rawOption] of rawOptions.entries()) {
		if (typeof rawOption === "string" && rawOption.trim() !== "") {
			options.push({ id: `o${optionIndex + 1}`, label: rawOption.trim() });
			continue;
		}
		if (!isRecord(rawOption)) return undefined;
		const label = optionalNonempty(rawOption["label"]);
		if (label === undefined) return undefined;
		const optionId = optionalNonempty(rawOption["id"] ?? rawOption["value"]) ?? `o${optionIndex + 1}`;
		const description = optionalNonempty(rawOption["description"]);
		options.push(
			description === undefined
				? { id: optionId, label }
				: { id: optionId, label, description },
		);
	}
	if (new Set(options.map((option) => option.id)).size !== options.length) return undefined;
	const multiple = value["multiple"] ?? value["multiSelect"] ?? false;
	const allowFreeform = value["allow_freeform"] ?? value["allowFreeform"] ?? true;
	if (typeof multiple !== "boolean" || typeof allowFreeform !== "boolean") return undefined;
	if (options.length === 0 && !allowFreeform) return undefined;
	const context = optionalNonempty(value["context"]);
	return {
		id,
		prompt,
		options,
		multiple,
		allowFreeform,
		...(context === undefined ? {} : { context }),
	};
}

function normalizeQuestion(question: AgentQuestion): AgentQuestion {
	const id = requireText(question.id, "question id");
	const prompt = requireText(question.prompt, `question ${id} prompt`);
	const options = question.options.map((option) => ({
		id: requireText(option.id, `question ${id} option id`),
		label: requireText(option.label, `question ${id} option label`),
		...(option.description === undefined
			? {}
			: { description: requireText(option.description, `question ${id} option description`) }),
	}));
	if (new Set(options.map((option) => option.id)).size !== options.length) {
		throw new Error(`question ${id} option ids must be unique`);
	}
	if (options.length === 0 && !question.allowFreeform) {
		throw new Error(`question ${id} has no valid answer mode`);
	}
	return {
		id,
		prompt,
		options,
		multiple: question.multiple,
		allowFreeform: question.allowFreeform,
		...(question.context === undefined
			? {}
			: { context: requireText(question.context, `question ${id} context`) }),
	};
}

function derivedRequestId(scope: QuestionNormalizationScope, payload: unknown): string {
	const canonical = stableJson({
		loop_id: scope.loopId,
		run_id: scope.runId,
		node_id: scope.nodeId,
		ordinal: scope.ordinal,
		request: payload,
	});
	return `derived-${createHash("sha256").update(canonical).digest("hex").slice(0, 32)}`;
}

export function canonicalQuestionPayload(request: AgentQuestionRequest): string {
	return stableJson(request);
}

function stableJson(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
	if (isRecord(value)) {
		return `{${Object.keys(value)
			.sort()
			.map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`)
			.join(",")}}`;
	}
	return JSON.stringify(value) ?? "null";
}

function jsonObject(value: unknown): Record<string, unknown> | undefined {
	if (typeof value === "string") {
		try {
			const parsed: unknown = JSON.parse(value);
			return isRecord(parsed) ? parsed : undefined;
		} catch {
			return undefined;
		}
	}
	return isRecord(value) ? value : undefined;
}

function stringAt(value: Record<string, unknown>, keys: string[]): string | undefined {
	for (const key of keys) {
		const text = optionalNonempty(value[key]);
		if (text !== undefined) return text;
	}
	return undefined;
}

function requireText(value: string, what: string): string {
	const text = value.trim();
	if (text === "") throw new Error(`${what} is empty`);
	return text;
}

function optionalNonempty(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
