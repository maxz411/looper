// Agent-agnostic structured requests with validation and retry: ask the agent for
// JSON matching a named schema, feeding parse/validation errors back into the
// prompt on each retry.

import type { SandboxMode } from "../tree.ts";
import type { Agent, JsonValue } from "./types.ts";

export interface StructuredRequest {
	cwd: string;
	sandbox: SandboxMode;
	schemaName: string;
	schema: JsonValue;
	prompt: string;
	maxAttempts: number;
	signal?: AbortSignal;
}

export interface StructuredAttempt {
	rawOutputExcerpt: string;
	error: string;
}

export type StructuredErrorDetail =
	| {
			kind: "agent-failed";
			agentName: string;
			cwd: string;
			schemaName: string;
			attempt: number;
			error: string;
	  }
	| {
			kind: "exhausted";
			agentName: string;
			cwd: string;
			schemaName: string;
			attempts: number;
			rawOutputExcerpt: string;
			error: string;
			attemptErrors: StructuredAttempt[];
	  };

export class StructuredError extends Error {
	readonly detail: StructuredErrorDetail;

	constructor(detail: StructuredErrorDetail) {
		super(formatStructuredError(detail));
		this.name = "StructuredError";
		this.detail = detail;
	}
}

function formatStructuredError(detail: StructuredErrorDetail): string {
	switch (detail.kind) {
		case "agent-failed":
			return `${detail.agentName} structured request \`${detail.schemaName}\` failed on attempt ${detail.attempt} in ${detail.cwd}: ${detail.error}`;
		case "exhausted":
			return `${detail.agentName} structured request \`${detail.schemaName}\` failed after ${detail.attempts} attempt${plural(detail.attempts)} in ${detail.cwd}: ${detail.error}; raw output excerpt: ${detail.rawOutputExcerpt}`;
	}
}

/**
 * Run a structured request against `agent`, validating each attempt with
 * `validate` (return the decoded value, or throw with a message describing what
 * was wrong — the message is fed back into the retry prompt). Throws
 * `StructuredError` when the agent fails outright or all attempts are exhausted.
 */
export async function runStructured<T>(
	agent: Agent,
	req: StructuredRequest,
	validate: (value: JsonValue) => T,
): Promise<T> {
	const attempts = Math.max(req.maxAttempts, 1);
	let previousError: string | undefined;
	const attemptErrors: StructuredAttempt[] = [];

	for (let attempt = 1; attempt <= attempts; attempt++) {
		const prompt = promptForAttempt(req, previousError);
		const result = await runAttempt(agent, req, prompt);
		if (result.kind === "agent-failed") {
			throw new StructuredError({
				kind: "agent-failed",
				agentName: agent.name,
				cwd: req.cwd,
				schemaName: req.schemaName,
				attempt,
				error: result.error,
			});
		}
		if (result.kind === "invalid") {
			previousError = result.error;
			attemptErrors.push({ rawOutputExcerpt: excerpt(result.rawOutput), error: result.error });
			continue;
		}

		try {
			return validate(result.value);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			previousError = message;
			attemptErrors.push({ rawOutputExcerpt: excerpt(result.rawOutput), error: message });
		}
	}

	const last = attemptErrors[attemptErrors.length - 1] ?? {
		rawOutputExcerpt: "",
		error: "structured request produced no attempts",
	};
	throw new StructuredError({
		kind: "exhausted",
		agentName: agent.name,
		cwd: req.cwd,
		schemaName: req.schemaName,
		attempts,
		rawOutputExcerpt: last.rawOutputExcerpt,
		error: last.error,
		attemptErrors,
	});
}

type AttemptResult =
	| { kind: "ready"; value: JsonValue; rawOutput: string }
	| { kind: "invalid"; rawOutput: string; error: string }
	| { kind: "agent-failed"; error: string };

async function runAttempt(
	agent: Agent,
	req: StructuredRequest,
	prompt: string,
): Promise<AttemptResult> {
	if (agent.supportsPlan()) {
		try {
			const value = await agent.plan({
				cwd: req.cwd,
				sandbox: req.sandbox,
				prompt,
				schema: req.schema,
				signal: req.signal,
			});
			return { kind: "ready", value, rawOutput: JSON.stringify(value) };
		} catch (error) {
			return { kind: "agent-failed", error: error instanceof Error ? error.message : String(error) };
		}
	}

	let rawOutput: string;
	try {
		rawOutput = await agent.respond({ cwd: req.cwd, prompt, signal: req.signal });
	} catch (error) {
		return { kind: "agent-failed", error: error instanceof Error ? error.message : String(error) };
	}
	try {
		return { kind: "ready", value: parseJsonValue(rawOutput), rawOutput };
	} catch (error) {
		return {
			kind: "invalid",
			rawOutput,
			error: error instanceof Error ? error.message : String(error),
		};
	}
}

function promptForAttempt(req: StructuredRequest, previousError: string | undefined): string {
	const schema = JSON.stringify(req.schema, null, 2);
	let prompt = `${req.prompt.trim()}\n\nStructured output contract \`${req.schemaName}\`:\n${schema}\n\nReturn only valid JSON for this contract. Do not include markdown fences or prose.`;
	if (previousError !== undefined) {
		prompt += `\n\nThe previous structured response failed to parse or validate:\n${previousError}\n\nTry again with valid structured output only.`;
	}
	return prompt;
}

function parseJsonValue(raw: string): JsonValue {
	const trimmed = raw.trim();
	if (trimmed === "") {
		throw new Error("empty structured output");
	}
	try {
		return JSON.parse(trimmed) as JsonValue;
	} catch {
		// fall through to bracket extraction
	}
	for (const [open, close] of [
		["{", "}"],
		["[", "]"],
	] as const) {
		const start = trimmed.indexOf(open);
		const end = trimmed.lastIndexOf(close);
		if (start >= 0 && end >= 0 && start <= end) {
			const candidate = trimmed.slice(start, end + 1);
			try {
				return JSON.parse(candidate) as JsonValue;
			} catch (error) {
				throw new Error(
					`invalid JSON for extracted structured output: ${error instanceof Error ? error.message : error}`,
				);
			}
		}
	}
	throw new Error("structured response did not contain a JSON object or array");
}

function excerpt(text: string): string {
	const MAX = 800;
	const trimmed = text.trim();
	const chars = [...trimmed];
	if (chars.length <= MAX) {
		return trimmed;
	}
	return chars.slice(0, MAX - 3).join("") + "...";
}

function plural(count: number): string {
	return count === 1 ? "" : "s";
}
