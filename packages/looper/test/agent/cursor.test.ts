import { describe, expect, test } from "bun:test";

import { argsFor } from "../../src/agent/cursor.ts";

const hasPair = (args: string[], pair: [string, string]): boolean =>
	args.some((arg, i) => arg === pair[0] && args[i + 1] === pair[1]);

describe("cursor", () => {
	test("args include cursor model", () => {
		const args = argsFor(
			{
				cwd: "/repo",
				sandbox: "workspace-write",
				conversation: { kind: "new" },
				prompt: "fix",
			},
			{
				model: "gpt-5",
			},
		);

		expect(hasPair(args, ["--model", "gpt-5"])).toBe(true);
		expect(hasPair(args, ["-p", "fix"])).toBe(true);
	});
});
