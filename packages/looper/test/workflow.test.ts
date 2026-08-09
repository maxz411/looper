import { describe, expect, test } from "bun:test";

import { WorkflowSpec } from "../src/workflow.ts";

const loopToml = await Bun.file(
	new URL("../../../examples/loop.toml", import.meta.url),
).text();

describe("workflow", () => {
	test("example loop compiles to linear chain", () => {
		const spec = WorkflowSpec.fromToml(loopToml);
		const tree = spec.intoTree();
		// plan + 2 tasks + final review.
		expect(tree.nodes.length).toBe(4);
		expect(tree.isAcyclic()).toBe(true);
		// Each node after the first is blocked by exactly the previous one.
		for (let i = 1; i < tree.nodes.length; i++) {
			const previous = tree.nodes[i - 1];
			const current = tree.nodes[i];
			expect(current?.blockers).toEqual([previous?.id as string]);
		}
		// The plan node is a root.
		expect(tree.nodes[0]?.id).toBe("1");
		expect(tree.nodes[0]?.blockers).toEqual([]);
		// Exec nodes carry a review policy; plan and final review do not.
		expect(tree.nodes[1]?.review).toBeDefined();
		expect(tree.nodes[tree.nodes.length - 1]?.review).toBeUndefined();
	});

	test("uses the same agent and sandbox wire values as trees", () => {
		const spec = WorkflowSpec.fromToml(`
agent = "claude"
sandbox = "read-only"
tasks = ["one"]
`);
		expect(spec.agent).toBe("claude");
		expect(spec.sandbox).toBe("read-only");
		expect(() => WorkflowSpec.fromToml('agent = "other"\ntasks = ["one"]')).toThrow(
			"invalid workflow TOML: `agent` must be one of `codex`, `cursor`, `claude`",
		);
	});

	test("rejects malformed shared wire values with workflow context", () => {
		expect(() => WorkflowSpec.fromToml('context_window = "large"\ntasks = ["one"]')).toThrow(
			"invalid workflow TOML: `context_window` must be a number",
		);
		expect(() => WorkflowSpec.fromToml("tasks = [1]")).toThrow(
			"invalid workflow TOML: `tasks` must be an array of strings",
		);
	});
});
