// The swappable agent layer.
//
// One interface, three implementations (codex, cursor-agent, claude). The runner
// only ever sees `Agent`, so adding or swapping a backend never touches the engine.

import type { AgentConfigs, AgentKind } from "../tree.ts";
import { ClaudeAgent } from "./claude.ts";
import { CodexAgent } from "./codex.ts";
import { CursorAgent } from "./cursor.ts";
import type { Agent } from "./types.ts";

/** Construct the agent backing a given `AgentKind`. */
export function buildAgent(kind: AgentKind, configs: AgentConfigs): Agent {
	switch (kind) {
		case "codex":
			return new CodexAgent({ ...configs.codex });
		case "cursor":
			return new CursorAgent({ ...configs.cursor });
		case "claude":
			return new ClaudeAgent({ ...configs.claude, fallbackModels: [...configs.claude.fallbackModels] });
	}
}

export { ClaudeAgent } from "./claude.ts";
export { CodexAgent } from "./codex.ts";
export { compact, type CompactRequest } from "./compact.ts";
export { CursorAgent } from "./cursor.ts";
export {
	runStructured,
	StructuredError,
	type StructuredAttempt,
	type StructuredErrorDetail,
	type StructuredRequest,
} from "./structured.ts";
export * from "./types.ts";
