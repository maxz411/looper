// The swappable agent layer.
//
// One interface, three implementations (codex, cursor-agent, claude). The runner
// only ever sees `Agent`, so adding or swapping a backend never touches the
// engine. This is also the seam where pi's in-process agent
// (@earendil-works/pi-agent-core) plugs in later.

import type { SandboxMode } from "../tree.ts";
import type {
	AgentInputRequestEvent,
	AgentQuestionCandidate,
} from "../multi-loop/contracts.ts";

/** An opaque conversation/session id handed back by an agent and used to resume. */
export type SessionId = string;

/** JSON as parsed from agent output or TOML values. */
export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

/** Token accounting reported by an agent, used to compute context usage. */
export interface TokenUsage {
	input: number;
	output: number;
	total: number;
}

export const emptyUsage = (): TokenUsage => ({ input: 0, output: 0, total: 0 });

/** Percentage of the model's context window currently in use (0..=100). */
export function contextPct(usage: TokenUsage, window: number): number | undefined {
	if (window <= 0) return undefined;
	const used = usage.total > 0 ? usage.total : usage.input + usage.output;
	return Math.min(Math.floor((used * 100) / window), 100);
}

/** Whether to start fresh or resume an existing conversation. */
export type Conversation = { kind: "new" } | { kind: "resume"; sessionId: SessionId };

/** Everything an agent needs to perform one engagement. */
export interface AgentRequest {
	cwd: string;
	sandbox: SandboxMode;
	conversation: Conversation;
	prompt: string;
	/**
	 * Cooperative cancellation: adapters must kill their child process and
	 * resolve (typically as a failed outcome) when this fires.
	 */
	signal?: AbortSignal;
}

/**
 * A single-shot, read-only request: a prompt in, one text answer out. Used for
 * prompt compaction, where we want the model's reply with no tools or streaming.
 */
export interface ResponseRequest {
	cwd: string;
	prompt: string;
	signal?: AbortSignal;
}

/** A planning request: a prompt plus a JSON Schema describing the expected output. */
export interface PlanRequest {
	cwd: string;
	sandbox: SandboxMode;
	prompt: string;
	schema: JsonValue;
	signal?: AbortSignal;
}

/** A todo/plan checklist item streamed by the agent. */
export interface TodoItem {
	text: string;
	completed: boolean;
}

/** Normalized, agent-agnostic stream events surfaced to the TUI. */
export type AgentEvent =
	| { kind: "session-started"; sessionId: SessionId }
	| { kind: "assistant"; text: string }
	| { kind: "activity"; text: string }
	| { kind: "todos"; todos: TodoItem[] }
	| { kind: "system"; text: string }
	| { kind: "error"; text: string }
	| AgentInputRequestEvent;

/** Where streamed events are delivered. Callbacks so parsers can stay synchronous. */
export type EventSink = (event: AgentEvent) => void;

/** The result of one engagement. */
export interface AgentOutcome {
	sessionId: SessionId | undefined;
	finalMessage: string;
	usage: TokenUsage | undefined;
	failed: boolean;
	/** Complete native/text-fallback request; the owning runtime persists it before publishing. */
	inputRequest?: AgentQuestionCandidate;
}

export const emptyOutcome = (): AgentOutcome => ({
	sessionId: undefined,
	finalMessage: "",
	usage: undefined,
	failed: false,
});

/** The one interface the rest of the app depends on. */
export interface Agent {
	readonly name: string;

	/** Whether the backend can resume a prior conversation (gates Share/Auto). */
	supportsResume(): boolean;

	/** Whether the backend can emit JSON-schema-constrained output (gates planning). */
	supportsPlan(): boolean;

	/** Engage the agent, streaming events into `sink`, resolving to an outcome. */
	engage(req: AgentRequest, sink: EventSink): Promise<AgentOutcome>;

	/** Produce structured JSON matching `req.schema`. Throws when unsupported. */
	plan(req: PlanRequest): Promise<JsonValue>;

	/**
	 * Single-shot text completion: engage once, read-only, and return the final
	 * message. No events reach the caller. Backends with a cheaper ephemeral
	 * mode (e.g. codex) override this; others use `respondViaEngage`.
	 */
	respond(req: ResponseRequest): Promise<string>;
}

export class UnsupportedPlanError extends Error {
	constructor() {
		super("this agent does not support structured planning");
	}
}

/** Default `respond` implementation: one read-only engagement, events dropped. */
export async function respondViaEngage(agent: Agent, req: ResponseRequest): Promise<string> {
	const outcome = await agent.engage(
		{
			cwd: req.cwd,
			sandbox: "read-only",
			conversation: { kind: "new" },
			prompt: req.prompt,
			signal: req.signal,
		},
		() => {},
	);
	return outcome.finalMessage;
}
