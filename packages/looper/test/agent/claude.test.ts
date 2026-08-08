import { describe, expect, test } from "bun:test";

import { argsFor } from "../../src/agent/claude.ts";

const hasPair = (args: string[], pair: [string, string]): boolean =>
	args.some((arg, i) => arg === pair[0] && args[i + 1] === pair[1]);

describe("claude", () => {
	test("args include model, effort, and fallback chain", () => {
		const args = argsFor(
			{
				cwd: "/repo",
				sandbox: "read-only",
				conversation: { kind: "new" },
				prompt: "review",
			},
			{
				model: "opus",
				effort: "xhigh",
				fallbackModels: ["sonnet", "haiku"],
			},
		);

		expect(hasPair(args, ["--model", "opus"])).toBe(true);
		expect(hasPair(args, ["--effort", "xhigh"])).toBe(true);
		expect(hasPair(args, ["--fallback-model", "sonnet,haiku"])).toBe(true);
		expect(hasPair(args, ["-p", "review"])).toBe(true);
	});
});
