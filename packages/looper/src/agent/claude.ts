// The claude backend: `claude -p <prompt> --output-format stream-json --verbose`.
// Resume via `--resume <session_id>`. Uses the shared stream-json parser.
//
// NOTE: permission mapping and event shapes should be verified against the live
// `claude` CLI; structured planning is not wired (falls back to Unsupported).

import type { ClaudeConfig } from "../tree.ts";
import { runEngage } from "./streamjson.ts";
import {
	type Agent,
	type AgentOutcome,
	type AgentRequest,
	type EventSink,
	type JsonValue,
	type PlanRequest,
	type ResponseRequest,
	respondViaEngage,
	UnsupportedPlanError,
} from "./types.ts";

export class ClaudeAgent implements Agent {
	readonly name = "claude";

	private readonly options: ClaudeConfig;

	constructor(options: ClaudeConfig) {
		this.options = options;
	}

	supportsResume(): boolean {
		return true;
	}

	supportsPlan(): boolean {
		return false;
	}

	async engage(req: AgentRequest, sink: EventSink): Promise<AgentOutcome> {
		const args = argsFor(req, this.options);
		switch (req.sandbox) {
			case "read-only":
				args.push("--permission-mode");
				args.push("plan");
				break;
			case "workspace-write":
				args.push("--permission-mode");
				args.push("acceptEdits");
				break;
			case "danger-full-access":
				args.push("--dangerously-skip-permissions");
				break;
		}
		if (req.conversation.kind === "resume") {
			args.push("--resume");
			args.push(req.conversation.sessionId);
		}
		return runEngage("claude", args, req.cwd, sink, req.signal);
	}

	async plan(_req: PlanRequest): Promise<JsonValue> {
		throw new UnsupportedPlanError();
	}

	async respond(req: ResponseRequest): Promise<string> {
		return respondViaEngage(this, req);
	}
}

export function argsFor(req: AgentRequest, options: ClaudeConfig): string[] {
	const args: string[] = [];
	if (options.model !== undefined) {
		args.push("--model");
		args.push(options.model);
	}
	if (options.effort !== undefined) {
		args.push("--effort");
		args.push(options.effort);
	}
	if (options.fallbackModels.length > 0) {
		args.push("--fallback-model");
		args.push(options.fallbackModels.join(","));
	}
	args.push("-p", req.prompt, "--output-format", "stream-json", "--verbose");
	return args;
}
