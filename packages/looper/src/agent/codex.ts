// The codex backend: `codex exec --json` with `--output-last-message` capture and
// `--output-schema` planning. This is the reference implementation.

import { readFile, rm, writeFile } from "node:fs/promises";

import type { CodexConfig, SandboxMode } from "../tree.ts";
import {
	captureAgentInputCandidate,
	fallbackFromFinalMessage,
	parseNativeQuestionTool,
} from "../multi-loop/normalize.ts";
import {
	asArray,
	asBoolean,
	cliErrorText,
	asInteger,
	asString,
	extractJson,
	jsonGet,
	streamCommand,
	tail,
	tempPath,
	tokenUsageFrom,
} from "./process.ts";
import type {
	Agent,
	AgentOutcome,
	AgentRequest,
	EventSink,
	JsonValue,
	PlanRequest,
	ResponseRequest,
	SessionId,
	TodoItem,
	TokenUsage,
} from "./types.ts";

export class CodexAgent implements Agent {
	readonly name = "codex";

	private readonly options: CodexConfig;

	constructor(options: CodexConfig) {
		this.options = options;
	}

	supportsResume(): boolean {
		return true;
	}

	supportsPlan(): boolean {
		return true;
	}

	async engage(req: AgentRequest, sink: EventSink): Promise<AgentOutcome> {
		const outFile = tempPath("codex-out", "txt");

		const args = baseArgs(req.sandbox, outFile, req.cwd, this.options);
		args.push("--json");
		if (req.conversation.kind === "new") {
			args.push(req.prompt);
		} else {
			args.push("resume");
			args.push("--json");
			args.push(req.conversation.sessionId);
			args.push(req.prompt);
		}

		const acc = newCodexEventState();
		let result;
		let raw: string | undefined;
		try {
			result = await streamCommand(
				"codex",
				args,
				req.cwd,
				(line) => handleCodexLine(line, sink, acc),
				req.signal,
			);
			raw = await readFile(outFile, "utf8").catch(() => undefined);
		} finally {
			await rm(outFile, { force: true }).catch(() => {});
		}
		const trimmed = raw?.trim();
		const finalMessage = trimmed !== undefined && trimmed !== "" ? trimmed : acc.lastAssistant;
		const fallback = fallbackFromFinalMessage(finalMessage);

		const captured = captureAgentInputCandidate({
			sessionId: acc.session,
			finalMessage,
			usage: acc.usage,
			failed: acc.turnStatus === "failed",
			...(acc.inputRequest === undefined ? {} : { inputRequest: acc.inputRequest }),
		});
		let failed = captured.failed;
		if (acc.pendingFallbackText !== undefined) {
			const text = fallback?.precedingText ?? acc.pendingFallbackText;
			if (text.trim() !== "") sink({ kind: "assistant", text });
			acc.pendingFallbackText = undefined;
		}
		if (!result.exitOk && captured.inputRequest === undefined) {
			failed = true;
			if (!req.signal?.aborted) {
				const detail = cliErrorText(result.stderr, "codex exited with a non-zero status");
				sink({
					kind: "error",
					text: detail,
				});
			}
		}

		return { ...captured, failed };
	}

	async plan(req: PlanRequest): Promise<JsonValue> {
		const schemaFile = tempPath("codex-schema", "json");
		const outFile = tempPath("codex-plan", "txt");

		const args = baseArgs(req.sandbox, outFile, req.cwd, this.options);
		args.push("--ephemeral");
		args.push("--output-schema");
		args.push(schemaFile);
		args.push(req.prompt);

		let result;
		let raw: string | undefined;
		try {
			await writeFile(schemaFile, JSON.stringify(req.schema));
			result = await streamCommand("codex", args, req.cwd, () => {}, req.signal);
			raw = await readFile(outFile, "utf8").catch(() => undefined);
		} finally {
			await rm(schemaFile, { force: true }).catch(() => {});
			await rm(outFile, { force: true }).catch(() => {});
		}

		if (!result.exitOk) {
			throw new Error(`codex planning failed: ${tail(result.stderr, 10)}`);
		}
		try {
			return JSON.parse((raw ?? "").trim()) as JsonValue;
		} catch (error) {
			throw new Error(`invalid plan JSON: ${error instanceof Error ? error.message : error}`);
		}
	}

	async respond(req: ResponseRequest): Promise<string> {
		const outFile = tempPath("codex-respond", "txt");
		const args = baseArgs("read-only", outFile, req.cwd, this.options);
		args.push("--ephemeral");
		args.push(req.prompt);

		let result;
		let raw: string | undefined;
		try {
			result = await streamCommand("codex", args, req.cwd, () => {}, req.signal);
			raw = await readFile(outFile, "utf8").catch(() => undefined);
		} finally {
			await rm(outFile, { force: true }).catch(() => {});
		}
		if (!result.exitOk) {
			throw new Error(`codex respond failed: ${tail(result.stderr, 10)}`);
		}
		return (raw ?? "").trim();
	}
}

/**
 * The `codex exec` flags shared by every invocation. Each method appends its own
 * deltas — `--json`, `--ephemeral`, `--output-schema`, the prompt, or a `resume`
 * subcommand — which, being options, stay order-independent before the positional.
 */
export function baseArgs(
	sandbox: SandboxMode,
	outFile: string,
	cwd: string,
	options: CodexConfig,
): string[] {
	const args: string[] = [
		"exec",
		"-c",
		"approval_policy=never",
		"--sandbox",
		sandbox,
		"--skip-git-repo-check",
		"--color",
		"never",
		"--output-last-message",
		outFile,
		"-C",
		cwd,
	];

	if (options.model !== undefined) {
		args.push("--model");
		args.push(options.model);
	}
	if (options.effort !== undefined) {
		args.push("-c");
		args.push(`model_reasoning_effort="${tomlBasicString(options.effort)}"`);
	}
	args.push("-c");
	args.push(`service_tier="${options.fast ? "fast" : "default"}"`);
	if (options.fast) {
		args.push("-c");
		args.push("features.fast_mode=true");
	}

	return args;
}

function tomlBasicString(value: string): string {
	return value.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
}

export interface CodexEventState {
	session: SessionId | undefined;
	usage: TokenUsage | undefined;
	lastAssistant: string;
	turnStatus: "completed" | "failed" | undefined;
	inputRequest: import("../multi-loop/contracts.ts").AgentQuestionCandidate | undefined;
	pendingFallbackText: string | undefined;
}

export const newCodexEventState = (): CodexEventState => ({
	session: undefined,
	usage: undefined,
	lastAssistant: "",
	turnStatus: undefined,
	inputRequest: undefined,
	pendingFallbackText: undefined,
});

export function handleCodexLine(line: string, sink: EventSink, acc: CodexEventState): void {
	const payload = extractJson(line);
	let value: JsonValue;
	try {
		value = JSON.parse(payload) as JsonValue;
	} catch {
		if (line.trim() !== "") {
			sink({ kind: "system", text: line });
		}
		return;
	}

	const kind = asString(jsonGet(value, "type"));
	if (kind === undefined) {
		return;
	}

	switch (kind) {
		case "thread.started":
		case "session.created": {
			const id = asString(jsonGet(value, "thread_id")) ?? asString(jsonGet(value, "session_id"));
			if (id !== undefined) {
				acc.session = id;
				sink({ kind: "session-started", sessionId: id });
			}
			break;
		}
		case "item.started": {
			const item = jsonGet(value, "item");
			if (item !== undefined) {
				const todos = parseTodos(item);
				if (todos !== undefined) {
					sink({ kind: "todos", todos });
				} else {
					const text = summarizeStarted(item);
					if (text !== undefined) {
						sink({ kind: "activity", text });
					}
				}
			}
			break;
		}
		case "item.completed": {
			const item = jsonGet(value, "item");
			if (item !== undefined) {
				const todos = parseTodos(item);
				if (todos !== undefined) {
					sink({ kind: "todos", todos });
				} else {
					handleCompletedItem(item, sink, acc);
				}
			}
			break;
		}
		case "turn.completed": {
			acc.turnStatus = "completed";
			const usage = parseUsage(value);
			if (usage !== undefined) {
				acc.usage = usage;
			}
			break;
		}
		case "turn.failed": {
			acc.turnStatus = "failed";
			const msg =
				asString(jsonGet(value, "message")) ??
				asString(jsonGet(jsonGet(value, "error"), "message")) ??
				"agent reported an error";
			sink({ kind: "error", text: msg });
			break;
		}
		case "error": {
			const msg =
				asString(jsonGet(value, "message")) ??
				asString(jsonGet(jsonGet(value, "error"), "message")) ??
				"agent reported an error";
			// Codex also emits `error` for recoverable stream failures while it
			// retries the same turn. Treat it as a provisional failure so an
			// error-only stream still fails, but never overwrite an already
			// completed turn; a later `turn.completed` clears this state.
			acc.turnStatus ??= "failed";
			sink({ kind: "error", text: msg });
			break;
		}
		default:
			break;
	}
}

function handleCompletedItem(item: JsonValue, sink: EventSink, acc: CodexEventState): void {
	const inputRequest = parseNativeQuestionTool(item);
	if (inputRequest !== undefined) {
		acc.inputRequest ??= inputRequest;
		return;
	}
	const itemType = asString(jsonGet(item, "type")) ?? "";
	switch (itemType) {
		case "agent_message": {
			const text = asString(jsonGet(item, "text"));
			if (text !== undefined) {
				if (acc.pendingFallbackText !== undefined) {
					sink({ kind: "assistant", text: acc.pendingFallbackText });
					acc.pendingFallbackText = undefined;
				}
				acc.lastAssistant = text;
				if (fallbackFromFinalMessage(text) === undefined) {
					sink({ kind: "assistant", text });
				} else {
					acc.pendingFallbackText = text;
				}
			}
			break;
		}
		case "file_change":
			sink({ kind: "activity", text: summarizeFileChange(item) });
			break;
		case "command_execution": {
			const text = commandFailure(item);
			if (text !== undefined) {
				sink({ kind: "error", text });
			}
			break;
		}
		default:
			break;
	}
}

function summarizeStarted(item: JsonValue): string | undefined {
	switch (asString(jsonGet(item, "type"))) {
		case "command_execution":
			return summarizeCommand(item);
		case "mcp_tool_call": {
			const server = asString(jsonGet(item, "server")) ?? "mcp";
			const tool = asString(jsonGet(item, "tool")) ?? "tool";
			return `Using ${server} / ${tool}`;
		}
		case "web_search":
			return "Searching the web";
		case "reasoning":
			return undefined;
		default:
			return undefined;
	}
}

function summarizeCommand(item: JsonValue): string {
	const command = (asString(jsonGet(item, "command")) ?? "").toLowerCase();
	if (command.includes("cargo test") || command.includes("pytest") || command.includes("npm test")) {
		return "Running tests";
	}
	if (
		command.includes("cargo build") ||
		command.includes("cargo check") ||
		command.includes("cargo clippy")
	) {
		return "Running checks";
	}
	if (command.includes("git status") || command.includes("git diff")) {
		return "Inspecting changes";
	}
	if (command.includes("rg ") || command.includes("grep ") || command.includes("find ")) {
		return "Searching project";
	}
	if (command.includes("cat ") || command.includes("sed -n") || command.includes("head ")) {
		return "Reading files";
	}
	return "Running command";
}

export function commandFailure(item: JsonValue): string | undefined {
	const status = asString(jsonGet(item, "status")) ?? "";
	const exit = asInteger(jsonGet(item, "exit_code")) ?? asInteger(jsonGet(item, "exitCode"));
	const command = asString(jsonGet(item, "command")) ?? "";

	// A text search that finds nothing exits 1; that is a normal result, not a
	// failure, so don't surface it (even if the runner marks the item failed).
	if (exit !== undefined && searchNoMatch(command, exit)) {
		return undefined;
	}

	const failed = status === "failed" || (exit !== undefined && exit !== 0);
	return failed ? `${summarizeCommand(item)} failed` : undefined;
}

/**
 * True when `command` is a `rg`/`grep`-style search that exited 1 only because
 * it found no matches (exit code 2+ is a real error).
 */
function searchNoMatch(command: string, exitCode: number): boolean {
	if (exitCode !== 1) {
		return false;
	}
	const lower = command.toLowerCase();
	return ["rg ", "grep ", "egrep ", "fgrep "].some((needle) => lower.includes(needle));
}

function summarizeFileChange(item: JsonValue): string {
	const count = asArray(jsonGet(item, "changes"))?.length ?? 0;
	switch (count) {
		case 0:
			return "Prepared file edits";
		case 1:
			return "Edited 1 file";
		default:
			return `Edited ${count} files`;
	}
}

function parseTodos(item: JsonValue): TodoItem[] | undefined {
	if (asString(jsonGet(item, "type")) !== "todo_list") {
		return undefined;
	}
	const items = asArray(jsonGet(item, "items"));
	if (items === undefined) {
		return undefined;
	}
	const todos: TodoItem[] = [];
	for (const entry of items) {
		const text = asString(jsonGet(entry, "text"));
		if (text === undefined) {
			continue;
		}
		const completed = asBoolean(jsonGet(entry, "completed")) ?? false;
		todos.push({ text, completed });
	}
	return todos;
}

function parseUsage(value: JsonValue): TokenUsage | undefined {
	const usage = jsonGet(value, "usage") ?? jsonGet(jsonGet(value, "info"), "usage");
	return usage === undefined ? undefined : tokenUsageFrom(usage);
}
