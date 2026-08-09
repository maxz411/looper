// Shared process plumbing for the agent implementations: spawn a CLI, stream its
// stdout line by line, capture stderr, and report the exit status. Each agent only
// supplies its argv and a per-line parser.

import { tmpdir } from "node:os";
import { join } from "node:path";

import type { JsonValue, TokenUsage } from "./types.ts";

/** Outcome of running a streamed command. */
export interface StreamResult {
	exitOk: boolean;
	stderr: string;
}

/**
 * Spawn `program args` in `cwd`, invoking `onLine` for each stdout line. stderr is
 * captured in full and returned. stdin is closed. Aborting terminates the child
 * and returns a non-successful result.
 */
export async function streamCommand(
	program: string,
	args: string[],
	cwd: string,
	onLine: (line: string) => void,
	signal?: AbortSignal,
): Promise<StreamResult> {
	if (signal?.aborted) {
		throw abortError(signal);
	}

	let child: Bun.Subprocess<"ignore", "pipe", "pipe">;
	try {
		child = Bun.spawn({
			cmd: [program, ...args],
			cwd,
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
		});
	} catch {
		throw new Error(`failed to start \`${program}\` (is it installed and on PATH?)`);
	}
	let aborted = false;
	const abort = () => {
		aborted = true;
		try {
			child.kill();
		} catch {
			// The process may have exited between the signal firing and kill().
		}
	};
	signal?.addEventListener("abort", abort, { once: true });
	// Close the race between the initial check and listener registration.
	if (signal?.aborted) abort();

	try {
		// Drain stderr concurrently so a chatty child can't deadlock on a full pipe.
		const stderrTask = new Response(child.stderr).text().catch(() => "");

		const decoder = new TextDecoder();
		let buffer = "";
		const emit = (line: string) => {
			onLine(line.endsWith("\r") ? line.slice(0, -1) : line);
		};
		for await (const chunk of child.stdout) {
			buffer += decoder.decode(chunk, { stream: true });
			let newline = buffer.indexOf("\n");
			while (newline >= 0) {
				emit(buffer.slice(0, newline));
				buffer = buffer.slice(newline + 1);
				newline = buffer.indexOf("\n");
			}
		}
		buffer += decoder.decode();
		if (buffer.length > 0) {
			emit(buffer);
		}

		const exitCode = await child.exited;
		const stderr = await stderrTask;

		return { exitOk: !aborted && exitCode === 0, stderr };
	} finally {
		signal?.removeEventListener("abort", abort);
	}
}

function abortError(signal: AbortSignal): Error {
	return signal.reason instanceof Error ? signal.reason : new Error("command aborted");
}

let tempCounter = 0;

/** A unique-enough temp file path with the given prefix/extension. */
export function tempPath(prefix: string, ext: string): string {
	const nanos = BigInt(Date.now()) * 1_000_000n;
	const n = tempCounter++;
	return join(tmpdir(), `looper-${prefix}-${nanos}-${n}.${ext}`);
}

/** Some CLIs prefix JSONL with a timestamp like `[2024-...] {json}`. Strip it. */
export function extractJson(line: string): string {
	const trimmed = line.trim();
	const idx = trimmed.indexOf("{");
	return idx <= 0 ? trimmed : trimmed.slice(idx);
}

// --- JSON field access (mirrors serde_json's Value::get / as_* accessors) ----

export function jsonGet(value: JsonValue | undefined, key: string): JsonValue | undefined {
	if (value === undefined || value === null || typeof value !== "object" || Array.isArray(value)) {
		return undefined;
	}
	return value[key];
}

export function asString(value: JsonValue | undefined): string | undefined {
	return typeof value === "string" ? value : undefined;
}

export function asBoolean(value: JsonValue | undefined): boolean | undefined {
	return typeof value === "boolean" ? value : undefined;
}

export function asArray(value: JsonValue | undefined): JsonValue[] | undefined {
	return Array.isArray(value) ? value : undefined;
}

/** Mirrors `Value::as_i64`: integers only, no floats. */
export function asInteger(value: JsonValue | undefined): number | undefined {
	return typeof value === "number" && Number.isInteger(value) ? value : undefined;
}

/**
 * Map a usage JSON object to `TokenUsage`, accepting both the `*_tokens` and
 * `prompt/completion_tokens` spellings the CLIs use. The agent decides where the
 * usage object lives; this maps its fields.
 */
export function tokenUsageFrom(usage: JsonValue): TokenUsage {
	const field = (keys: string[]): number => {
		for (const key of keys) {
			const n = asInteger(jsonGet(usage, key));
			if (n !== undefined && n >= 0) {
				return n;
			}
		}
		return 0;
	};
	return {
		input: field(["input_tokens", "prompt_tokens"]),
		output: field(["output_tokens", "completion_tokens"]),
		total: field(["total_tokens"]),
	};
}

/** Truncate to at most `max` characters on a char boundary, marking elision with `…`. */
export function truncateChars(text: string, max: number): string {
	const chars = [...text];
	if (chars.length <= max) {
		return text;
	}
	if (max === 0) {
		return "";
	}
	return chars.slice(0, max - 1).join("") + "…";
}

/** Keep the last `n` non-empty lines of text (used for error context). */
export function tail(text: string, n: number): string {
	const lines = text.split(/\r?\n/).filter((l) => l.trim() !== "");
	const start = Math.max(lines.length - n, 0);
	return lines.slice(start).join("\n");
}

/** Prefer human-readable messages embedded in a CLI's JSON error lines. */
export function cliErrorText(text: string, fallback: string): string {
	const messages: string[] = [];
	for (const line of text.split(/\r?\n/)) {
		let value: JsonValue;
		try {
			value = JSON.parse(extractJson(line)) as JsonValue;
		} catch {
			continue;
		}
		const message =
			asString(jsonGet(value, "message")) ??
			asString(jsonGet(jsonGet(value, "error"), "message"));
		if (message !== undefined && !messages.includes(message)) messages.push(message);
	}
	if (messages.length > 0) return messages.join("\n");
	return tail(text, 10) || fallback;
}
