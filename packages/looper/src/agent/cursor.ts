// The cursor-agent backend: `cursor-agent -p <prompt> --output-format stream-json`.
// Resume via `--resume <id>`. Uses the shared stream-json parser.
//
// NOTE: cursor-agent's exact event shapes and resume flag should be verified
// against the live CLI; structured planning is not wired.

import type { CursorConfig } from "../tree.ts";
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

export class CursorAgent implements Agent {
	readonly name = "cursor";

	private readonly options: CursorConfig;

	constructor(options: CursorConfig) {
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
		if (req.conversation.kind === "resume") {
			args.push("--resume");
			args.push(req.conversation.sessionId);
		}
		return runEngage("cursor-agent", args, req.cwd, sink, req.signal);
	}

	async plan(_req: PlanRequest): Promise<JsonValue> {
		throw new UnsupportedPlanError();
	}

	async respond(req: ResponseRequest): Promise<string> {
		return respondViaEngage(this, req);
	}
}

export function argsFor(req: AgentRequest, options: CursorConfig): string[] {
	const args: string[] = [];
	if (options.model !== undefined) {
		args.push("--model");
		args.push(options.model);
	}
	args.push("-p", req.prompt, "--output-format", "stream-json");
	return args;
}
