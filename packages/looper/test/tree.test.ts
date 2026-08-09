import { describe, expect, test } from "bun:test";

import { decideEngagement } from "../src/engagement.ts";
import { newNode, Tree } from "../src/tree.ts";

function treeWith(idsAndBlockers: Array<[string, string[]]>): Tree {
	const tree = new Tree();
	for (const [id, blockers] of idsAndBlockers) {
		tree.nodes.push(newNode(id, blockers));
	}
	return tree;
}

describe("tree", () => {
	test("next_id picks smallest free number", () => {
		const tree = treeWith([
			["1", []],
			["3", []],
		]);
		expect(tree.nextId()).toBe("2");
	});

	test("add_parent reparents selected", () => {
		const tree = treeWith([
			["1", []],
			["2", ["1"]],
		]);
		const n = tree.addParent("2");
		if (n === undefined) throw new Error("addParent returned undefined");
		expect(tree.get(n)?.blockers).toEqual(["1"]);
		expect(tree.get("2")?.blockers).toEqual([n]);
	});

	test("add_blocker rejects cycles", () => {
		const tree = treeWith([
			["1", []],
			["2", ["1"]],
		]);
		expect(() => tree.addBlocker("1", "2")).toThrow();
		expect(tree.get("1")?.blockers).toEqual([]);
	});

	test("all blocker round trips from TOML", () => {
		const tree = Tree.fromToml(`
[[nodes]]
id = "1"
prompt = "a"

[[nodes]]
id = "2"
prompt = "checkpoint"
blockers = ["all"]
`);
		expect(tree.nodes[1]?.blockers).toEqual(["all"]);
		expect(tree.toToml()).toContain('"all"');
	});

	test("agent configs round trip from TOML", () => {
		const tree = Tree.fromToml(`
[agents.codex]
model = "gpt-5.4"
effort = "xhigh"
fast = true

[agents.claude]
model = "opus"
fallback_models = ["sonnet", "haiku"]

[[nodes]]
id = "1"
prompt = "a"
`);
		expect(tree.agentConfigs.codex.model).toBe("gpt-5.4");
		expect(tree.agentConfigs.codex.fast).toBe(true);
		expect(tree.agentConfigs.claude.fallbackModels).toEqual(["sonnet", "haiku"]);
		const toml = tree.toToml();
		expect(toml).toContain("[agents.codex]");
		expect(toml).toContain("fast = true");
		expect(toml).toContain("fallback_models");
	});

	test("Codex Fast mode defaults off for existing trees", () => {
		const tree = Tree.fromToml(`
[[nodes]]
id = "1"
prompt = "a"
`);
		expect(tree.agentConfigs.codex.fast).toBe(false);
		expect(tree.toToml()).not.toContain("fast =");
	});

	test("goto target must be upstream", () => {
		expect(() =>
			Tree.fromToml(`
[[nodes]]
id = "1"
prompt = "start"

[[nodes]]
id = "2"
type = "goto"
goto_target = "1"
`),
		).toThrow(/upstream blockers/);
	});

	test("if condition must reference boolean variable", () => {
		expect(() =>
			Tree.fromToml(`
[[variables]]
name = "num_features"
type = "integer"
prompt = "Count features."

[[nodes]]
id = "1"
prompt = "start"

[[nodes]]
id = "2"
type = "if"
blockers = ["1"]
condition = "%num_features"
then_target = "1"
`),
		).toThrow(/expected boolean/);
	});

	test("layout places join right of blockers", () => {
		const tree = treeWith([
			["1", []],
			["2", ["1"]],
			["3", ["1"]],
			["4", ["2", "3"]],
		]);
		const layout = tree.layout();
		expect(layout.positions.get("1")?.[0]).toBe(0);
		expect(layout.positions.get("2")?.[0]).toBe(1);
		expect(layout.positions.get("4")?.[0]).toBe(2);
	});

	test("example tree round trips", async () => {
		const text = await Bun.file(new URL("../../../examples/tree.toml", import.meta.url)).text();
		const tree = Tree.fromToml(text);
		expect(tree.nodes.length).toBe(4);
		expect(tree.get("4")?.blockers.length).toBe(2);
		expect(tree.layout().positions.get("4")?.[0]).toBe(2);
		const reparsed = Tree.fromToml(tree.toToml());
		expect(reparsed.nodes.length).toBe(4);
	});

	test("goto block resolves title references", () => {
		const tree = Tree.fromToml(`
[[nodes]]
id = "1"
title = "loop start"
prompt = "start"

[[nodes]]
id = "2"
type = "goto"
blockers = ["1"]
goto_target = "loop start"
`);
		expect(tree.get("2")?.gotoTarget).toBe("1");
	});
});

describe("engagement", () => {
	test("share resumes when supported", () => {
		const got = decideEngagement(
			{ kind: "share" },
			{ lineageSession: "s", injection: "out", blockerCount: 1, contextPct: undefined },
			true,
		);
		expect(got).toEqual({ kind: "resume", sessionId: "s" });
	});

	test("share degrades to new without resume support", () => {
		const got = decideEngagement(
			{ kind: "share" },
			{ lineageSession: "s", injection: "out", blockerCount: 1, contextPct: undefined },
			false,
		);
		expect(got).toEqual({ kind: "new", inject: "out" });
	});

	test("auto switches to new over threshold", () => {
		const above = decideEngagement(
			{ kind: "auto", thresholdPct: 75 },
			{ lineageSession: "s", injection: "out", blockerCount: 1, contextPct: 90 },
			true,
		);
		expect(above).toEqual({ kind: "new", inject: "out" });
	});
});
