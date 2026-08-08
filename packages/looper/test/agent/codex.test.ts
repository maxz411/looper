import { describe, expect, test } from "bun:test";

import { baseArgs, commandFailure } from "../../src/agent/codex.ts";

const hasPair = (args: string[], pair: [string, string]): boolean =>
	args.some((arg, i) => arg === pair[0] && args[i + 1] === pair[1]);

describe("codex", () => {
	test("base args carry the invariant flags", () => {
		const args = baseArgs("read-only", "/tmp/out.txt", "/repo", {});
		for (const flag of ["exec", "--sandbox", "read-only", "--skip-git-repo-check"]) {
			expect(args).toContain(flag);
		}
		// The positional prompt is the caller's responsibility, so the shared base
		// ends at the cwd and never contains a bare prompt.
		expect(args[args.length - 1]).toBe("/repo");
	});

	test("base args include codex model and effort", () => {
		const args = baseArgs("workspace-write", "/tmp/out.txt", "/repo", {
			model: "gpt-5.4",
			effort: "xhigh",
		});
		expect(hasPair(args, ["--model", "gpt-5.4"])).toBe(true);
		expect(hasPair(args, ["-c", 'model_reasoning_effort="xhigh"'])).toBe(true);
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
});
