import { describe, expect, test } from "bun:test";

import {
	baseArgs,
	commandFailure,
	handleCodexLine,
	newCodexEventState,
} from "../../src/agent/codex.ts";
import type { AgentEvent } from "../../src/agent/types.ts";

const hasPair = (args: string[], pair: [string, string]): boolean =>
	args.some((arg, i) => arg === pair[0] && args[i + 1] === pair[1]);

describe("codex", () => {
	test("base args carry the invariant flags", () => {
		const args = baseArgs("read-only", "/tmp/out.txt", "/repo", { fast: false });
		for (const flag of ["exec", "--sandbox", "read-only", "--skip-git-repo-check"]) {
			expect(args).toContain(flag);
		}
		// The positional prompt is the caller's responsibility; the shared base
		// contains only flags, including an explicit standard service tier.
		expect(hasPair(args, ["-c", 'service_tier="default"'])).toBe(true);
		expect(args).not.toContain("features.fast_mode=true");
	});

	test("base args include Codex model, effort, and Fast mode", () => {
		const args = baseArgs("workspace-write", "/tmp/out.txt", "/repo", {
			model: "gpt-5.4",
			effort: "xhigh",
			fast: true,
		});
		expect(hasPair(args, ["--model", "gpt-5.4"])).toBe(true);
		expect(hasPair(args, ["-c", 'model_reasoning_effort="xhigh"'])).toBe(true);
		expect(hasPair(args, ["-c", 'service_tier="fast"'])).toBe(true);
		expect(hasPair(args, ["-c", "features.fast_mode=true"])).toBe(true);
	});

	test("search with no matches is not a failure", () => {
		const item = {
			type: "command_execution",
			command: "rg looper-needle src",
			exit_code: 1,
			status: "completed",
		};
		expect(commandFailure(item)).toBeUndefined();
	});

	test("search marked failed but exit one is still suppressed", () => {
		const item = {
			type: "command_execution",
			command: "grep foo file.txt",
			exit_code: 1,
			status: "failed",
		};
		expect(commandFailure(item)).toBeUndefined();
	});

	test("search with a real error is a failure", () => {
		const item = {
			type: "command_execution",
			command: "rg '(' src",
			exit_code: 2,
		};
		expect(commandFailure(item)).toBe("Searching project failed");
	});

	test("nonzero non-search command is a failure", () => {
		const item = {
			type: "command_execution",
			command: "cargo build",
			exit_code: 1,
		};
		expect(commandFailure(item)).toBe("Running checks failed");
	});

	test("a recovered stream error does not leave a completed turn failed", () => {
		const state = newCodexEventState();
		const events: AgentEvent[] = [];
		const sink = (event: AgentEvent) => events.push(event);

		handleCodexLine(
			'{"type":"error","error":{"message":"temporary stream failure"}}',
			sink,
			state,
		);
		expect(state.turnStatus).toBe("failed");

		handleCodexLine(
			'{"type":"turn.completed","usage":{"input_tokens":10,"output_tokens":2}}',
			sink,
			state,
		);

		expect(state.turnStatus).toBe("completed");
		expect(state.usage).toEqual({ input: 10, output: 2, total: 0 });
		expect(events).toEqual([{ kind: "error", text: "temporary stream failure" }]);
	});

	test("an unrecovered Codex error remains failed", () => {
		const state = newCodexEventState();
		handleCodexLine(
			'{"type":"error","error":{"message":"model is not supported"}}',
			() => {},
			state,
		);

		expect(state.turnStatus).toBe("failed");
	});

	test("buffers an explicit text question marker instead of rendering it as prose", () => {
		const state = newCodexEventState();
		const events: AgentEvent[] = [];
		const marker =
			'LOOPER_QUESTION_JSON: {"questions":[{"id":"q1","prompt":"Continue?","options":[],"allow_freeform":true}]}';
		handleCodexLine(
			JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: marker } }),
			(event) => events.push(event),
			state,
		);
		expect(events).toEqual([]);
		expect(state.pendingFallbackText).toBe(marker);
	});
});
