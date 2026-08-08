// A tolerant parser for the `--output-format stream-json` convention shared (in
// shape) by Claude Code and cursor-agent: `system` (init), `assistant`
// (message.content parts), and a final `result`. Field names are extracted
// defensively so small differences between the two CLIs don't break parsing.
//
// NOTE: verify against the live CLIs; codex has its own precise parser.

import {
	asArray,
	asBoolean,
	asString,
	extractJson,
	jsonGet,
	streamCommand,
	tail,
	tokenUsageFrom,
} from "./process.ts";
import type {
	AgentOutcome,
	EventSink,
	JsonValue,
	SessionId,
	TokenUsage,
} from "./types.ts";

/**
 * Run a stream-json CLI to completion: stream its lines through `handleLine`,
 * surface a non-zero exit as an error event, and assemble the outcome. The two
 * stream-json backends (claude, cursor) differ only in their argv, which they
 * build before calling this.
 */
export async function runEngage(
	program: string,
	args: string[],
	cwd: string,
	sink: EventSink,
): Promise<AgentOutcome> {
	const acc = newAcc();
	const result = await streamCommand(program, args, cwd, (line) => handleLine(line, sink, acc));

	let failed = acc.failed;
	if (!result.exitOk) {
		failed = true;
		sink({ kind: "error", text: tail(result.stderr, 10) });
	}

	const finalMessage = acc.finalMessage ?? acc.lastAssistant;

	return {
		sessionId: acc.session,
		finalMessage,
		usage: acc.usage,
		failed,
	};
}

/** Accumulated state while parsing one stream. */
export interface Acc {
	session: SessionId | undefined;
	usage: TokenUsage | undefined;
	lastAssistant: string;
	finalMessage: string | undefined;
	failed: boolean;
}

export const newAcc = (): Acc => ({
	session: undefined,
	usage: undefined,
	lastAssistant: "",
	finalMessage: undefined,
	failed: false,
});

export function handleLine(line: string, sink: EventSink, acc: Acc): void {
	let value: JsonValue;
	try {
		value = JSON.parse(extractJson(line)) as JsonValue;
	} catch {
		if (line.trim() !== "") {
			sink({ kind: "system", text: line });
		}
		return;
	}

	const id = sessionId(value);
	if (id !== undefined && acc.session === undefined) {
		acc.session = id;
		sink({ kind: "session-started", sessionId: id });
	}

	switch (asString(jsonGet(value, "type")) ?? "") {
		case "assistant":
			emitMessageParts(value, sink, acc);
			break;
		case "result": {
			const text = asString(jsonGet(value, "result"));
			if (text !== undefined && text.trim() !== "") {
				acc.finalMessage = text;
			}
			const usage = parseUsage(jsonGet(value, "usage"));
			if (usage !== undefined) {
				acc.usage = usage;
			}
			const subtype = asString(jsonGet(value, "subtype"));
			const errored =
				(asBoolean(jsonGet(value, "is_error")) ?? false) ||
				(subtype !== undefined ? subtype !== "success" : false);
			if (errored) {
				acc.failed = true;
				const msg = subtype ?? "agent reported an error";
				sink({ kind: "error", text: msg });
			}
			break;
		}
		case "error": {
			acc.failed = true;
			const msg = asString(jsonGet(value, "message")) ?? "agent reported an error";
			sink({ kind: "error", text: msg });
			break;
		}
		default:
			break;
	}
}

function sessionId(value: JsonValue): string | undefined {
	for (const key of ["session_id", "chat_id", "thread_id", "sessionId", "chatId"]) {
		const id = asString(jsonGet(value, key));
		if (id !== undefined) {
			return id;
		}
	}
	return undefined;
}

function emitMessageParts(value: JsonValue, sink: EventSink, acc: Acc): void {
	const content = asArray(jsonGet(jsonGet(value, "message"), "content"));
	if (content === undefined) {
		return;
	}
	for (const part of content) {
		switch (asString(jsonGet(part, "type")) ?? "") {
			case "text": {
				const text = asString(jsonGet(part, "text"));
				if (text !== undefined) {
					acc.lastAssistant = text;
					sink({ kind: "assistant", text });
				}
				break;
			}
			case "tool_use": {
				const name = asString(jsonGet(part, "name")) ?? "tool";
				sink({ kind: "activity", text: `Using ${name}` });
				break;
			}
			default:
				break;
		}
	}
}

function parseUsage(usage: JsonValue | undefined): TokenUsage | undefined {
	return usage === undefined ? undefined : tokenUsageFrom(usage);
}
