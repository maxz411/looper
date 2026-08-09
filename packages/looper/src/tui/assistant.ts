// Pi-powered loop assistant. The model only sees narrow loop tools: it can
// inspect and replace the active loop file, observe execution, and control the
// runner. Filesystem policy and hot reload remain owned by App.

import { readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

import { Agent, type AgentEvent, type AgentTool } from "@earendil-works/pi-agent-core";
import {
	InMemoryCredentialStore,
	Type,
	type CredentialStore,
	type Model,
} from "@earendil-works/pi-ai";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";

import type { LoopLintResult } from "../agent/verify.ts";
import type { Key } from "./keys.ts";

export interface LoopFileSnapshot {
	path: string;
	revision: string;
	toml: string;
	summary: string;
}

export interface LoopMonitorSnapshot {
	cursor: number;
	active: boolean;
	mode: string;
	status: string;
	path: string | undefined;
	nodes: Array<{
		id: string;
		title: string | undefined;
		status: string;
		phase: string | undefined;
		branch: string | undefined;
	}>;
	variables: Array<{ name: string; value: unknown }>;
	recentTranscript: Array<{ node: string; kind: string; text: string }>;
}

export type LoopControlAction = "start" | "start_now" | "pause" | "retry" | "integrate";

/** The assistant's deliberately narrow view of the TUI. */
export interface LoopAssistantHost {
	loopCwd(): string;
	activeLoopPath(): string | undefined;
	assistantContext(): string;
	readLoopFile(): LoopFileSnapshot;
	lintLoopFile(toml: string): Promise<LoopLintResult>;
	writeLoopFile(toml: string, expectedRevision: string): LoopFileSnapshot;
	loopMonitorSnapshot(recent?: number): LoopMonitorSnapshot;
	waitForLoopUpdate(
		afterCursor: number,
		timeoutMs: number,
		signal?: AbortSignal,
	): Promise<LoopMonitorSnapshot>;
	controlLoop(action: LoopControlAction, nodeId?: string): Promise<LoopMonitorSnapshot>;
	invalidate(): void;
	setStatus(status: string): void;
}

export interface AssistantLine {
	id: number;
	kind: "user" | "assistant" | "tool" | "system" | "error";
	text: string;
}

interface CodexAuthFile {
	tokens?: {
		access_token?: unknown;
		refresh_token?: unknown;
		account_id?: unknown;
		id_token?: unknown;
	};
}

const toolText = (value: unknown) => ({
	content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }],
	details: value,
});

const textResult = (text: string, details: unknown) => ({
	content: [{ type: "text" as const, text }],
	details,
});

const IGNORED_PROJECT_DIRECTORIES = new Set([
	".git",
	".looper",
	".next",
	".turbo",
	"build",
	"coverage",
	"dist",
	"node_modules",
	"target",
]);

interface ProjectToolResult {
	text: string;
	details: Record<string, unknown>;
}

interface ScopedProjectPath {
	root: string;
	absolute: string;
	relative: string;
}

function scopedProjectPath(cwd: string, requested: string): ScopedProjectPath {
	const root = realpathSync(cwd);
	const absolute = realpathSync(resolve(root, requested));
	const projectRelative = relative(root, absolute);
	if (
		projectRelative === ".." ||
		projectRelative.startsWith(`..${sep}`) ||
		isAbsolute(projectRelative)
	) {
		throw new Error(`path is outside the project cwd: ${requested}`);
	}
	const portable = projectRelative.split(sep).join("/");
	if (isSensitiveProjectPath(portable)) {
		throw new Error(`refusing to read sensitive project path: ${requested}`);
	}
	return { root, absolute, relative: portable };
}

function isSensitiveProjectPath(path: string): boolean {
	const parts = path.split("/").filter(Boolean);
	if (parts.some((part) => part === ".git" || part === ".looper")) return true;
	const name = parts.at(-1)?.toLowerCase() ?? "";
	if (name === ".env" || (name.startsWith(".env.") && !/\.(example|sample|template)$/u.test(name))) {
		return true;
	}
	return (
		name === "auth.json" ||
		name === "credentials.json" ||
		name.endsWith(".key") ||
		name.endsWith(".pem") ||
		name.endsWith(".p12") ||
		name.endsWith(".pfx")
	);
}

function displayProjectPath(root: string, absolute: string): string {
	return relative(root, absolute).split(sep).join("/") || ".";
}

function listProjectEntries(cwd: string, requested: string, maxDepth: number): ProjectToolResult {
	const scoped = scopedProjectPath(cwd, requested);
	if (!statSync(scoped.absolute).isDirectory()) {
		throw new Error(`not a directory: ${requested}`);
	}
	const entries: string[] = [];
	let truncated = false;
	const limit = 400;

	const walk = (directory: string, depth: number): void => {
		for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) =>
			a.name.localeCompare(b.name),
		)) {
			if (entries.length >= limit) {
				truncated = true;
				return;
			}
			if (entry.isDirectory() && IGNORED_PROJECT_DIRECTORIES.has(entry.name)) continue;
			const absolute = join(directory, entry.name);
			const shown = displayProjectPath(scoped.root, absolute);
			if (isSensitiveProjectPath(shown)) continue;
			if (entry.isSymbolicLink()) {
				entries.push(`${shown}@`);
				continue;
			}
			if (entry.isDirectory()) {
				entries.push(`${shown}/`);
				if (depth < maxDepth) walk(absolute, depth + 1);
			} else if (entry.isFile()) {
				entries.push(shown);
			}
		}
	};

	walk(scoped.absolute, 0);
	const heading = `Project files under ${scoped.relative || "."}`;
	return {
		text: `${heading}\n\n${entries.join("\n")}${truncated ? "\n… truncated" : ""}`,
		details: { path: scoped.relative || ".", entries, truncated },
	};
}

function readProjectFile(
	cwd: string,
	requested: string,
	startLine: number,
	requestedEndLine: number | undefined,
): ProjectToolResult {
	const scoped = scopedProjectPath(cwd, requested);
	const stats = statSync(scoped.absolute);
	if (!stats.isFile()) throw new Error(`not a file: ${requested}`);
	if (stats.size > 1024 * 1024) throw new Error(`file is too large to read: ${requested}`);
	const contents = readFileSync(scoped.absolute, "utf8");
	if (contents.includes("\0")) throw new Error(`file appears to be binary: ${requested}`);
	const lines = contents.split("\n");
	if (startLine > lines.length) {
		throw new Error(`start_line ${startLine} is beyond the end of ${requested} (${lines.length} lines)`);
	}
	const endLine = Math.min(lines.length, requestedEndLine ?? startLine + 399, startLine + 499);
	if (endLine < startLine) throw new Error("end_line must be greater than or equal to start_line");
	const width = String(endLine).length;
	const selected = lines
		.slice(startLine - 1, endLine)
		.map((line, index) => `${String(startLine + index).padStart(width)} | ${line}`)
		.join("\n");
	const shown = scoped.relative || ".";
	return {
		text: `${shown}:${startLine}-${endLine}\n\n${selected}`,
		details: { path: shown, startLine, endLine, totalLines: lines.length },
	};
}

function searchProjectFiles(
	cwd: string,
	requested: string,
	query: string,
	caseSensitive: boolean,
	maxResults: number,
): ProjectToolResult {
	const scoped = scopedProjectPath(cwd, requested);
	const files: string[] = [];
	const collect = (path: string, depth: number): void => {
		if (files.length >= 5000 || depth > 16) return;
		const stats = statSync(path);
		if (stats.isFile()) {
			files.push(path);
			return;
		}
		if (!stats.isDirectory()) return;
		for (const entry of readdirSync(path, { withFileTypes: true })) {
			if (entry.isSymbolicLink()) continue;
			if (entry.isDirectory() && IGNORED_PROJECT_DIRECTORIES.has(entry.name)) continue;
			const absolute = join(path, entry.name);
			const shown = displayProjectPath(scoped.root, absolute);
			if (isSensitiveProjectPath(shown)) continue;
			if (entry.isDirectory()) collect(absolute, depth + 1);
			else if (entry.isFile()) files.push(absolute);
			if (files.length >= 5000) return;
		}
	};
	collect(scoped.absolute, 0);

	const needle = caseSensitive ? query : query.toLocaleLowerCase();
	const matches: Array<{ path: string; line: number; text: string }> = [];
	for (const file of files) {
		if (matches.length >= maxResults) break;
		const stats = statSync(file);
		if (stats.size > 1024 * 1024) continue;
		let contents: string;
		try {
			contents = readFileSync(file, "utf8");
		} catch {
			continue;
		}
		if (contents.includes("\0")) continue;
		for (const [index, line] of contents.split("\n").entries()) {
			const haystack = caseSensitive ? line : line.toLocaleLowerCase();
			if (!haystack.includes(needle)) continue;
			matches.push({
				path: displayProjectPath(scoped.root, file),
				line: index + 1,
				text: [...line.trimEnd()].slice(0, 300).join(""),
			});
			if (matches.length >= maxResults) break;
		}
	}
	const truncated = matches.length >= maxResults || files.length >= 5000;
	const text =
		matches.length === 0
			? `No matches for ${JSON.stringify(query)} under ${scoped.relative || "."}.`
			: matches.map((match) => `${match.path}:${match.line}: ${match.text}`).join("\n") +
				(truncated ? "\n… truncated" : "");
	return {
		text,
		details: { path: scoped.relative || ".", query, matches, truncated },
	};
}

export function createLoopAssistantTools(host: LoopAssistantHost): AgentTool<any>[] {
	let lastLint: { toml: string; result: LoopLintResult } | undefined;
	const lint = async (toml: string): Promise<LoopLintResult> => {
		if (lastLint?.toml === toml) return lastLint.result;
		const result = await host.lintLoopFile(toml);
		lastLint = { toml, result };
		return result;
	};
	return [
		{
			name: "read_loop",
			label: "Read loop",
			description:
				"Read the complete active loop TOML. If the loop is unsaved, this saves it first and makes that file active. Always call before write_loop.",
			parameters: Type.Object({}, { additionalProperties: false }),
			executionMode: "sequential",
			execute: async () => toolText(host.readLoopFile()),
		},
		{
			name: "lint_loop",
			label: "Lint loop",
			description:
				"Validate complete candidate loop TOML and verify configured Codex model names, effort, and Fast support against the authenticated Codex catalog. Always call with the exact TOML before write_loop.",
			parameters: Type.Object(
				{ toml: Type.String({ description: "Complete candidate loop TOML" }) },
				{ additionalProperties: false },
			),
			executionMode: "sequential",
			execute: async (_id, params) => {
				const args = params as { toml: string };
				return toolText(await lint(args.toml));
			},
		},
		{
			name: "write_loop",
			label: "Write loop",
			description:
				"Replace the active loop with the exact complete TOML that passed lint_loop. The screen hot reloads it immediately. Pass the revision returned by the latest read_loop; stale writes fail.",
			parameters: Type.Object(
				{
					toml: Type.String({ description: "Complete replacement loop TOML" }),
					expected_revision: Type.String({
						description: "Revision from the latest read_loop result",
					}),
				},
				{ additionalProperties: false },
			),
			executionMode: "sequential",
			execute: async (_id, params) => {
				const args = params as { toml: string; expected_revision: string };
				const result = await lint(args.toml);
				if (!result.ok) {
					throw new Error(`loop lint failed:\n- ${result.errors.join("\n- ")}`);
				}
				return toolText(host.writeLoopFile(args.toml, args.expected_revision));
			},
		},
		{
			name: "list_files",
			label: "List project files",
			description:
				"List files and directories beneath the loop project cwd. Dependency, build, run-state, and secret paths are excluded.",
			parameters: Type.Object(
				{
					path: Type.Optional(Type.String({ description: "Project-relative directory; defaults to ." })),
					max_depth: Type.Optional(Type.Number({ minimum: 0, maximum: 8 })),
				},
				{ additionalProperties: false },
			),
			execute: async (_id, params) => {
				const args = params as { path?: string; max_depth?: number };
				const result = listProjectEntries(host.loopCwd(), args.path ?? ".", args.max_depth ?? 3);
				return textResult(result.text, result.details);
			},
		},
		{
			name: "read_file",
			label: "Read project file",
			description:
				"Read a line range from a text file beneath the loop project cwd. Use this to understand code before designing a loop.",
			parameters: Type.Object(
				{
					path: Type.String({ description: "Project-relative file path" }),
					start_line: Type.Optional(Type.Number({ minimum: 1 })),
					end_line: Type.Optional(Type.Number({ minimum: 1 })),
				},
				{ additionalProperties: false },
			),
			execute: async (_id, params) => {
				const args = params as { path: string; start_line?: number; end_line?: number };
				const result = readProjectFile(
					host.loopCwd(),
					args.path,
					args.start_line ?? 1,
					args.end_line,
				);
				return textResult(result.text, result.details);
			},
		},
		{
			name: "search_files",
			label: "Search project files",
			description:
				"Search text files beneath the loop project cwd and return matching paths, line numbers, and excerpts.",
			parameters: Type.Object(
				{
					query: Type.String({ minLength: 1, maxLength: 200 }),
					path: Type.Optional(Type.String({ description: "Project-relative file or directory" })),
					case_sensitive: Type.Optional(Type.Boolean()),
					max_results: Type.Optional(Type.Number({ minimum: 1, maximum: 200 })),
				},
				{ additionalProperties: false },
			),
			execute: async (_id, params) => {
				const args = params as {
					query: string;
					path?: string;
					case_sensitive?: boolean;
					max_results?: number;
				};
				const result = searchProjectFiles(
					host.loopCwd(),
					args.path ?? ".",
					args.query,
					args.case_sensitive ?? false,
					args.max_results ?? 50,
				);
				return textResult(result.text, result.details);
			},
		},
		{
			name: "get_loop_status",
			label: "Inspect run",
			description:
				"Get current run state, node phases, evaluated variables, and recent transcript lines.",
			parameters: Type.Object(
				{
					recent: Type.Optional(
						Type.Number({ minimum: 0, maximum: 100, description: "Transcript lines to return" }),
					),
				},
				{ additionalProperties: false },
			),
			execute: async (_id, params) => {
				const args = params as { recent?: number };
				return toolText(host.loopMonitorSnapshot(args.recent));
			},
		},
		{
			name: "wait_for_loop_update",
			label: "Wait for loop",
			description:
				"Wait until the run or loop changes after a status cursor. Use this to monitor work without polling rapidly.",
			parameters: Type.Object(
				{
					after_cursor: Type.Number({ minimum: 0 }),
					timeout_ms: Type.Optional(Type.Number({ minimum: 100, maximum: 30000 })),
				},
				{ additionalProperties: false },
			),
			execute: async (_id, params, signal) => {
				const args = params as { after_cursor: number; timeout_ms?: number };
				return toolText(
					await host.waitForLoopUpdate(args.after_cursor, args.timeout_ms ?? 30000, signal),
				);
			},
		},
		{
			name: "control_loop",
			label: "Control run",
			description:
				"Start, pause, retry, or integrate the loop. retry requires node_id. start plans first; start_now runs immediately.",
			parameters: Type.Object(
				{
					action: Type.Union([
						Type.Literal("start"),
						Type.Literal("start_now"),
						Type.Literal("pause"),
						Type.Literal("retry"),
						Type.Literal("integrate"),
					]),
					node_id: Type.Optional(Type.String()),
				},
				{ additionalProperties: false },
			),
			executionMode: "sequential",
			execute: async (_id, params) => {
				const args = params as { action: LoopControlAction; node_id?: string };
				if (args.action === "retry" && args.node_id === undefined) {
					throw new Error("retry requires node_id");
				}
				return toolText(await host.controlLoop(args.action, args.node_id));
			},
		},
	];
}

/** UI state plus lazy Pi Agent initialization. */
export class LoopAssistant {
	focused = false;
	input = "";
	lines: AssistantLine[] = [
		{
			id: 1,
			kind: "assistant",
			text: "I can shape this workflow, update its file, and keep watch while it runs.",
		},
	];
	status = "ready";
	modelLabel = "auto";
	scroll = 0;
	private scrollLimit = 0;

	private nextId = 2;
	private agent: Agent | undefined;
	private initializing: Promise<Agent> | undefined;
	private streamingLine: number | undefined;
	private toolLines = new Map<string, number>();
	private runError = false;

	constructor(private readonly host: LoopAssistantHost) {}

	isStreaming(): boolean {
		return this.agent?.state.isStreaming ?? false;
	}

	focus(): void {
		this.focused = true;
		this.scroll = 0;
		this.host.setStatus("assistant: type a request · Enter send · Esc return to loop");
	}

	blur(): void {
		this.focused = false;
		this.host.setStatus("ready");
	}

	onPaste(text: string): void {
		this.input += text.replace(/\r/g, "");
	}

	onKey(key: Key): void {
		if (key.ctrl && key.name === "c") {
			if (this.isStreaming()) {
				this.agent?.abort();
				this.status = "stopping";
			} else {
				this.input = "";
			}
			return;
		}
		if (key.ctrl && key.name === "l") {
			this.lines = [];
			this.scroll = 0;
			return;
		}
		switch (key.name) {
			case "esc":
				this.blur();
				break;
			case "enter":
				if (key.shift) {
					this.input += "\n";
				} else {
					void this.submit();
				}
				break;
			case "backspace":
				this.input = [...this.input].slice(0, -1).join("");
				break;
			case "pageup":
				this.scrollBy(8);
				break;
			case "pagedown":
				this.scrollBy(-8);
				break;
			default:
				if (key.char !== undefined && !key.ctrl && !key.meta) this.input += key.char;
				break;
		}
	}

	/** Keep wheel and keyboard history navigation inside the rendered row range. */
	setScrollLimit(limit: number): void {
		this.scrollLimit = Math.max(0, limit);
		this.scroll = Math.min(this.scroll, this.scrollLimit);
	}

	scrollBy(linesUp: number): void {
		this.scroll = Math.min(this.scrollLimit, Math.max(0, this.scroll + linesUp));
	}

	private addLine(kind: AssistantLine["kind"], text: string): number {
		const id = this.nextId++;
		this.lines.push({ id, kind, text });
		if (this.lines.length > 300) this.lines.splice(0, 80);
		this.scroll = 0;
		this.host.invalidate();
		return id;
	}

	private line(id: number | undefined): AssistantLine | undefined {
		return id === undefined ? undefined : this.lines.find((line) => line.id === id);
	}

	private async submit(): Promise<void> {
		const prompt = this.input.trim();
		if (prompt === "") return;
		this.input = "";
		this.addLine("user", prompt);
		try {
			const agent = await this.getAgent();
			agent.state.systemPrompt = systemPrompt(this.host);
			if (agent.state.isStreaming) {
				agent.steer({ role: "user", content: prompt, timestamp: Date.now() });
				this.status = "steering";
			} else {
				this.status = "thinking";
				await agent.prompt(prompt);
			}
		} catch (error) {
			this.status = "error";
			this.addLine("error", errorText(error));
		}
		this.host.invalidate();
	}

	private getAgent(): Promise<Agent> {
		if (this.agent !== undefined) return Promise.resolve(this.agent);
		if (this.initializing !== undefined) return this.initializing;
		this.status = "connecting";
		this.initializing = this.initializeAgent();
		return this.initializing;
	}

	private async initializeAgent(): Promise<Agent> {
		const credentials = new InMemoryCredentialStore();
		await seedCodexCredential(credentials);
		const models = builtinModels({ credentials });
		const model = await selectModel(models);
		this.modelLabel = `${model.provider}/${model.id}`;
		const agent = new Agent({
			initialState: {
				systemPrompt: systemPrompt(this.host),
				model,
				thinkingLevel: "medium",
				tools: createLoopAssistantTools(this.host),
			},
			streamFn: models.streamSimple.bind(models),
			transport: "auto",
			toolExecution: "sequential",
			sessionId: `looper-${Date.now().toString(36)}`,
		});
		agent.subscribe((event) => this.onAgentEvent(event));
		this.agent = agent;
		this.status = "ready";
		return agent;
	}

	private onAgentEvent(event: AgentEvent): void {
		switch (event.type) {
			case "agent_start":
				this.runError = false;
				this.status = "thinking";
				break;
			case "message_start":
				// Create the visible message lazily on the first text delta. Tool-only
				// turns otherwise leave a row containing only the assistant glyph.
				break;
			case "message_update": {
				const update = event.assistantMessageEvent;
				if (update.type === "text_delta") {
					if (this.streamingLine === undefined) {
						this.streamingLine = this.addLine("assistant", "");
					}
					const line = this.line(this.streamingLine);
					if (line !== undefined) line.text += update.delta;
				}
				break;
			}
			case "message_end":
				if (event.message.role === "assistant" && event.message.errorMessage !== undefined) {
					const line = this.line(this.streamingLine);
					if (line !== undefined) {
						line.kind = "error";
						line.text = event.message.errorMessage;
					} else {
						this.addLine("error", event.message.errorMessage);
					}
					this.runError = true;
					this.status = "error";
				} else if (event.message.role === "assistant" && this.streamingLine === undefined) {
					const text = event.message.content
						.filter((content) => content.type === "text")
						.map((content) => content.text)
						.join("");
					if (text.trim() !== "") this.addLine("assistant", text);
				}
				this.streamingLine = undefined;
				break;
			case "tool_execution_start": {
				const id = this.addLine("tool", `● ${event.toolName}`);
				this.toolLines.set(event.toolCallId, id);
				this.status = event.toolName.replaceAll("_", " ");
				break;
			}
			case "tool_execution_end": {
				const line = this.line(this.toolLines.get(event.toolCallId));
				if (line !== undefined) line.text = `${event.isError ? "✕" : "✓"} ${event.toolName}`;
				this.toolLines.delete(event.toolCallId);
				break;
			}
			case "agent_end":
				if (!this.runError) this.status = "ready";
				break;
			case "turn_start":
			case "turn_end":
			case "tool_execution_update":
				break;
		}
		this.host.invalidate();
	}
}

/** Minimal valid tree TOML shown to the assistant as its editing reference. */
export const LOOP_TOML_EXAMPLE = `title = "optional"
cwd = "/absolute/project/path"
agent = "codex" # or "claude" / "cursor"
worktrees = true

[[variables]]
name = "optional_name"
prompt = "How should this value be computed?"
type = "text" # text, boolean, integer, number, or json

[[nodes]]
id = "1"
title = "Short label"
prompt = "Concrete work instruction"
blockers = [] # node ids, or "all"
agent = "codex" # optional override
engagement = { auto = 75 } # or "share" / "new"`;

function systemPrompt(host: LoopAssistantHost): string {
	const path = host.activeLoopPath() ?? "UNSAVED (read_loop will save it first)";
	return `You are the Looper planning and monitoring assistant embedded in the far-right panel.

Active loop file: ${path}
Project cwd: ${host.loopCwd()}
Current UI context:
${host.assistantContext()}

You help design clear agent workflows, modify the active loop, start them, and monitor them. Be concise and action-oriented.

Rules:
- The currently open loop is the only loop in scope. Never invent or access another path.
- Before changing a loop, call read_loop. Call lint_loop with the complete candidate TOML and fix every error. Then call write_loop with that exact verified TOML and the revision from read_loop.
- write_loop is the only way to change a loop. Its successful write hot reloads the screen.
- Use list_files, read_file, and search_files to understand the project. They are read-only and scoped to the project cwd.
- Never request secrets or try to use project reads to edit files. The active loop TOML is your only writable file.
- Preserve unrelated settings and nodes. Use stable node ids and valid references.
- When asked to monitor, use get_loop_status, then wait_for_loop_update with its cursor until the requested condition is met.
- Ask before starting or interrupting a run unless the user explicitly requested that action.
- During a live run, do not alter nodes that have already started; pause first if the requested edit requires it.

Loop TOML shape:
${LOOP_TOML_EXAMPLE}

Control nodes use type (not block_type), and every control target must be an upstream blocker:
- goto: type = "goto", goto_target = "1"
- if: type = "if", condition = "%boolean_variable", then_target = "1" and/or else_target = "2"
- switch: type = "switch", switch = "%typed_variable", switch_cases = [{ value = "x", target = "1" }], optional default_target = "2"
The default prompt engagement is "share". Other valid forms are engagement = "new" and engagement = { auto = 75 }.
Prefer the simplest deterministic graph that satisfies the request.`;
}

async function seedCodexCredential(credentials: CredentialStore): Promise<void> {
	let parsed: CodexAuthFile;
	try {
		parsed = JSON.parse(readFileSync(join(homedir(), ".codex", "auth.json"), "utf8")) as CodexAuthFile;
	} catch {
		return;
	}
	const access = parsed.tokens?.access_token;
	const refresh = parsed.tokens?.refresh_token;
	if (typeof access !== "string" || typeof refresh !== "string") return;
	const accountId = parsed.tokens?.account_id;
	await credentials.modify("openai-codex", async () => ({
		type: "oauth",
		access,
		refresh,
		expires: jwtExpiry(access) ?? Date.now() + 30 * 60 * 1000,
		...(typeof accountId === "string" ? { accountId } : {}),
	}));
}

function jwtExpiry(token: string): number | undefined {
	const payload = token.split(".")[1];
	if (payload === undefined) return undefined;
	try {
		const decoded = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as {
			exp?: unknown;
		};
		return typeof decoded.exp === "number" ? decoded.exp * 1000 : undefined;
	} catch {
		return undefined;
	}
}

interface ModelCollection {
	getModel(provider: string, id: string): Model<any> | undefined;
	checkAuth(provider: string): Promise<unknown>;
}

async function selectModel(models: ModelCollection): Promise<Model<any>> {
	const requestedProvider = process.env.LOOPER_ASSISTANT_PROVIDER;
	const requestedModel = process.env.LOOPER_ASSISTANT_MODEL;
	if (requestedProvider !== undefined && requestedModel !== undefined) {
		const model = models.getModel(requestedProvider, requestedModel);
		if (model === undefined) {
			throw new Error(`unknown assistant model ${requestedProvider}/${requestedModel}`);
		}
		if ((await models.checkAuth(requestedProvider)) === undefined) {
			throw new Error(`assistant provider ${requestedProvider} is not authenticated`);
		}
		return model;
	}

	const preferred: Array<[string, string]> = [
		["openai-codex", "gpt-5.6-terra"],
		["anthropic", "claude-sonnet-4-6"],
		["openai", "gpt-5.4-mini"],
		["google", "gemini-3.1-pro-preview"],
	];
	for (const [provider, id] of preferred) {
		const model = models.getModel(provider, id);
		if (model !== undefined && (await models.checkAuth(provider)) !== undefined) return model;
	}
	throw new Error(
		"No Pi model is authenticated. Sign in with Codex or set an Anthropic, OpenAI, or Google API key. You can override with LOOPER_ASSISTANT_PROVIDER and LOOPER_ASSISTANT_MODEL.",
	);
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
