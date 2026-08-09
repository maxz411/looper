import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type {
	Agent,
	AgentOutcome,
	AgentRequest,
	EventSink,
	JsonValue,
	PlanRequest,
	ResponseRequest,
} from "../src/agent/types.ts";
import { emptyOutcome, respondViaEngage, UnsupportedPlanError } from "../src/agent/types.ts";
import {
	appendContext,
	branchMergeOrder,
	composeHead,
	Engine,
	parseVariableResponse,
	parseVerdict,
	planningOrder,
	prepareInjection,
	ready,
	RunDirectory,
	RunState,
	statePathFor,
	validateVariableValue,
	type Command,
	type RunEvent,
} from "../src/run.ts";
import { newNode, Tree, type Node } from "../src/tree.ts";
import { Channel } from "../src/util/channel.ts";

function node(id: string, blockers: string[]): Node {
	const n = newNode(id, blockers);
	n.prompt = id;
	return n;
}

function treeWith(nodes: Node[]): Tree {
	const tree = new Tree();
	tree.nodes = nodes;
	return tree;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

class TimedAgent implements Agent {
	readonly name = "timed";
	supportsResume(): boolean {
		return false;
	}
	supportsPlan(): boolean {
		return false;
	}
	async engage(req: AgentRequest, _sink: EventSink): Promise<AgentOutcome> {
		const id = (req.prompt.split("\n")[0] ?? "").trim();
		if (id === "1") await sleep(10);
		if (id === "2") await sleep(80);
		return { ...emptyOutcome(), finalMessage: `${id} done` };
	}
	async plan(_req: PlanRequest): Promise<JsonValue> {
		throw new UnsupportedPlanError();
	}
	async respond(req: ResponseRequest): Promise<string> {
		return respondViaEngage(this, req);
	}
}

describe("run scheduling", () => {
	test("all blocker waits for non-downstream nodes only", () => {
		const tree = treeWith([node("1", []), node("2", []), node("3", ["all"]), node("4", ["3"])]);
		const state = RunState.forTree(tree);

		expect(ready(tree, state)).toEqual(["1", "2"]);

		state.status.set("1", "completed");
		expect(ready(tree, state)).toEqual(["2"]);

		state.status.set("2", "completed");
		expect(ready(tree, state)).toEqual(["3"]);
	});

	test("downstream starts as soon as its blocker finishes", async () => {
		const tree = treeWith([node("1", []), node("2", []), node("3", ["1"])]);
		const state = RunState.forTree(tree);
		const seen: RunEvent[] = [];
		const commands = new Channel<Command>();
		const engine = new Engine(
			tree,
			"codex",
			undefined,
			new Map(),
			(event) => seen.push(event),
			state,
			undefined,
		);
		engine.agents.set("codex", new TimedAgent());
		await engine.drive(commands, true);

		const position = (matches: (event: RunEvent) => boolean) => {
			const index = seen.findIndex(matches);
			expect(index).toBeGreaterThanOrEqual(0);
			return index;
		};
		const started3 = position((e) => e.kind === "started" && e.id === "3");
		const finished1 = position((e) => e.kind === "finished" && e.id === "1");
		const finished2 = position((e) => e.kind === "finished" && e.id === "2");
		expect(finished1).toBeLessThan(finished2);
		expect(finished1).toBeLessThan(started3);
		expect(started3).toBeLessThan(finished2);
	});

	test("update tree schedules nodes added during live run", async () => {
		const tree = treeWith([node("1", [])]);
		const state = RunState.forTree(tree);
		const seen: RunEvent[] = [];
		const commands = new Channel<Command>();

		let releaseFirst = () => {};
		const gate = new Promise<void>((resolve) => {
			releaseFirst = resolve;
		});
		const holding: Agent = {
			name: "holding",
			supportsResume: () => false,
			supportsPlan: () => false,
			async engage(req) {
				const id = (req.prompt.split("\n")[0] ?? "").trim();
				if (id === "1") await gate;
				return { ...emptyOutcome(), finalMessage: `${id} done` };
			},
			async plan() {
				throw new UnsupportedPlanError();
			},
			async respond(req) {
				return respondViaEngage(holding, req);
			},
		};

		const engine = new Engine(
			tree,
			"codex",
			undefined,
			new Map(),
			(event) => seen.push(event),
			state,
			undefined,
		);
		engine.agents.set("codex", holding);
		const drive = engine.drive(commands, true);

		// Wait until node 1 has started.
		while (!seen.some((e) => e.kind === "started" && e.id === "1")) {
			await sleep(1);
		}

		const updated = treeWith([node("1", []), node("2", ["1"]), node("3", [])]);
		commands.send({ kind: "update-tree", tree: updated });
		while (!seen.some((e) => e.kind === "started" && e.id === "3")) {
			await sleep(1);
		}
		expect(seen.some((e) => e.kind === "finished" && e.id === "1")).toBe(false);
		releaseFirst();
		await drive;

		const position = (matches: (event: RunEvent) => boolean) => seen.findIndex(matches);
		const updatedAt = position((e) => e.kind === "notice" && e.text === "live tree updated");
		const started3 = position((e) => e.kind === "started" && e.id === "3");
		const started2 = position((e) => e.kind === "started" && e.id === "2");
		const finished2 = position(
			(e) => e.kind === "finished" && e.id === "2" && e.status === "completed",
		);
		expect(updatedAt).toBeGreaterThanOrEqual(0);
		expect(updatedAt).toBeLessThan(started3);
		expect(updatedAt).toBeLessThan(started2);
		expect(started2).toBeLessThan(finished2);
	});

	test("start-node launches a selected pending node without waiting for blockers", async () => {
		const tree = treeWith([node("1", []), node("2", ["1"])]);
		const state = RunState.forTree(tree);
		state.status.set("1", "failed");
		const seen: RunEvent[] = [];
		const commands = new Channel<Command>();
		let finishSelected = () => {};
		const selectedFinished = new Promise<void>((resolve) => {
			finishSelected = resolve;
		});
		const engine = new Engine(
			tree,
			"codex",
			undefined,
			new Map(),
			(event) => {
				seen.push(event);
				if (event.kind === "finished" && event.id === "2") finishSelected();
			},
			state,
			undefined,
		);
		engine.agents.set("codex", new TimedAgent());

		const drive = engine.drive(commands, false);
		commands.send({ kind: "start-node", id: "2" });
		await selectedFinished;
		commands.send({ kind: "quit" });
		await drive;

		expect(state.statusOf("1")).toBe("failed");
		expect(state.statusOf("2")).toBe("completed");
		expect(seen).toContainEqual({ kind: "started", id: "2" });
		expect(seen).toContainEqual({
			kind: "notice",
			text: "starting node `2` from current position",
		});
	});

	test("live agent setting changes invalidate the cached backend for future nodes", async () => {
		const tree = treeWith([node("1", [])]);
		const state = RunState.forTree(tree);
		state.status.set("1", "failed");
		const commands = new Channel<Command>();
		const engine = new Engine(
			tree,
			"codex",
			undefined,
			new Map(),
			(event) => {
				if (event.kind === "notice" && event.text === "live tree updated") {
					commands.send({ kind: "quit" });
				}
			},
			state,
			undefined,
		);
		engine.agents.set("codex", new TimedAgent());

		const updated = tree.clone();
		updated.agentConfigs.codex.fast = true;
		const drive = engine.drive(commands, false);
		commands.send({ kind: "update-tree", tree: updated });
		await drive;

		expect(engine.tree.agentConfigs.codex.fast).toBe(true);
		expect(engine.agents.has("codex")).toBe(false);
	});
});

describe("prompts", () => {
	test("compose head then context includes node, tree, and upstream", () => {
		const n = node("2", ["1"]);
		n.title = "implement";
		n.prompt = "Do the implementation.";

		const head = composeHead(n, '<node id="1">...</node>', undefined);
		expect(appendContext(head, '<node id="1">done</node>')).toBe(
			"Do the implementation.\n\n" +
				"Current node:\nid: 2\ntitle: implement\n\n" +
				'Workflow tree:\n<node id="1">...</node>\n\n' +
				'Context from upstream nodes:\n<node id="1">done</node>',
		);
	});

	test("compose head includes saved plan before tree context", () => {
		const n = node("2", []);
		n.prompt = "Implement the worker.";
		const plan = {
			text: "Use the shared scheduler contract.",
			relativePath: ".looper/run-test/2_plan.md",
		};

		const head = composeHead(n, '<node id="2">...</node>', plan);

		expect(head).toContain("Compatibility plan from .looper/run-test/2_plan.md");
		expect(head).toContain("Use the shared scheduler contract.");
		expect(head.indexOf("Implement the worker.")).toBeLessThan(head.indexOf("Compatibility plan"));
		expect(head.indexOf("Compatibility plan")).toBeLessThan(head.indexOf("Current node:"));
	});

	test("append context is a noop when empty", () => {
		expect(appendContext("head", "   ")).toBe("head");
	});
});

describe("planning", () => {
	test("planning order follows static dependencies in tree order", () => {
		const tree = treeWith([node("1", []), node("2", ["1"]), node("3", ["1"]), node("4", ["2", "3"])]);
		expect(planningOrder(tree)).toEqual(["1", "2", "3", "4"]);
	});

	test("run directories use next incremental id", async () => {
		const cwd = await mkdtemp(join(tmpdir(), "looper-run-dir-test-"));
		try {
			const first = await RunDirectory.create(cwd);
			const second = await RunDirectory.create(cwd);
			expect(first.id).toBe("run-1");
			expect(first.relative).toBe(".looper/run-1");
			expect(second.id).toBe("run-2");
			expect(second.relative).toBe(".looper/run-2");
		} finally {
			await rm(cwd, { recursive: true, force: true });
		}
	});
});

describe("variables", () => {
	test("variable recompute is derived from the latest completion snapshot", async () => {
		const tree = treeWith([node("1", [])]);
		tree.variables = [
			{ name: "should_continue", kind: "boolean", prompt: "Whether the loop should continue." },
		];
		const state = RunState.forTree(tree);
		state.status.set("1", "completed");
		state.output.set("1", "first result");

		let calls = 0;
		const prompts: string[] = [];
		const agent: Agent = {
			name: "variable",
			supportsResume: () => false,
			supportsPlan: () => true,
			async engage() {
				throw new Error("variable test uses structured plan only");
			},
			async plan(req) {
				calls += 1;
				prompts.push(req.prompt);
				return { value: true };
			},
			async respond() {
				throw new Error("unused");
			},
		};

		const engine = new Engine(tree, "codex", undefined, new Map(), () => {}, state, undefined);
		engine.agents.set("codex", agent);

		await engine.evaluateVariables();
		expect(calls).toBe(1);
		expect(engine.state.variables.get("should_continue")?.status).toBe("ready");
		expect(engine.state.variables.get("should_continue")?.inputFingerprint).toBeDefined();

		const prompt = prompts[0] ?? "";
		expect(prompt).toContain("derived workflow variable");
		expect(prompt).toContain("prompt node has just finished");
		expect(prompt).toContain("independent prompt nodes may still be running");
		expect(prompt).toContain("After every variable is ready");
		expect(prompt).toContain("`if` and `switch` control nodes");
		expect(prompt).toContain("Current run snapshot");

		await engine.evaluateVariables();
		expect(calls).toBe(1);

		engine.state.output.set("1", "second result");
		await engine.evaluateVariables();
		expect(calls).toBe(2);
	});

	test("variable response requires value key", () => {
		expect(parseVariableResponse('{"value": 12}')).toBe(12);
		expect(() => parseVariableResponse('{"result": 12}')).toThrow(/missing required `value`/);
	});

	test("variable values must match declared type", () => {
		expect(validateVariableValue("integer", 12)).toBe(12);
		expect(validateVariableValue("number", 12.5)).toBe(12.5);
		expect(validateVariableValue("boolean", true)).toBe(true);
		expect(validateVariableValue("text", "done")).toBe("done");
		expect(validateVariableValue("json", { a: 1 })).toEqual({ a: 1 });
		expect(() => validateVariableValue("integer", "12")).toThrow(
			/expected integer variable value/,
		);
	});
});

describe("misc", () => {
	test("state path replaces the extension", () => {
		expect(statePathFor("examples/tree.toml")).toBe("examples/tree.run.json");
	});

	test("branch merge order respects blocker dependencies", () => {
		const tree = treeWith([node("1", []), node("2", ["1"]), node("3", ["2"])]);
		const branches = new Map([
			["1", "looper/run/1"],
			["2", "looper/run/2"],
		]);
		expect(branchMergeOrder(tree, branches).map(([id]) => id)).toEqual(["1", "2"]);
	});

	test("verdict parsing defaults to pass", () => {
		expect(parseVerdict("no json here")).toEqual({ kind: "pass" });
		expect(parseVerdict('{"verdict": "revise", "notes": "fix it"}')).toEqual({
			kind: "revise",
			notes: "fix it",
		});
		expect(parseVerdict('{"verdict": "pass"}')).toEqual({ kind: "pass" });
	});

	test("oversized join context summarizes each parent separately", async () => {
		const summary: Agent = {
			name: "summary",
			supportsResume: () => false,
			supportsPlan: () => false,
			async engage() {
				throw new Error("summary test uses respond only");
			},
			async plan() {
				throw new UnsupportedPlanError();
			},
			async respond(req) {
				if (req.prompt.includes("left-only") && !req.prompt.includes("right-only")) {
					return "left-summary";
				}
				if (req.prompt.includes("right-only") && !req.prompt.includes("left-only")) {
					return "right-summary";
				}
				return "combined-summary";
			},
		};

		const blocks = [
			{ id: "1", title: "left", output: "left-only ".repeat(40) },
			{ id: "2", title: "right", output: "right-only ".repeat(40) },
		];

		const context = await prepareInjection(summary, blocks, 120, ".");
		expect(context).toContain("left-summary");
		expect(context).toContain("right-summary");
		expect(context).not.toContain("combined-summary");
		expect([...context].length).toBeLessThanOrEqual(120);
	});

	test("run state round trips through the sidecar JSON", () => {
		const tree = treeWith([node("1", [])]);
		tree.variables = [{ name: "x", kind: "boolean", prompt: "p" }];
		const state = RunState.forTree(tree);
		state.status.set("1", "completed");
		state.output.set("1", "done");
		state.session.set("1", "s-1");
		state.branch.set("1", "looper/run/1");
		state.gotoVisits.set("1", 2);
		state.variables.set("x", { status: "ready", value: true, inputFingerprint: "abc" });

		const restored = RunState.fromJson(state.toJson());
		expect(restored.statusOf("1")).toBe("completed");
		expect(restored.output.get("1")).toBe("done");
		expect(restored.session.get("1")).toBe("s-1");
		expect(restored.branch.get("1")).toBe("looper/run/1");
		expect(restored.gotoVisits.get("1")).toBe(2);
		expect(restored.variables.get("x")).toEqual({
			status: "ready",
			value: true,
			inputFingerprint: "abc",
		});
	});

	test("concurrent sidecar saves preserve call order without changing the wire shape", async () => {
		const cwd = await mkdtemp(join(tmpdir(), "looper-sidecar-order-test-"));
		try {
			const path = join(cwd, "tree.run.json");
			const tree = treeWith([node("1", [])]);
			const state = RunState.forTree(tree);
			state.output.set("1", "first");
			const first = state.save(path);
			state.output.set("1", "second");
			const second = state.save(path);
			await Promise.all([first, second]);
			const restored = await RunState.load(path);
			expect(restored.output.get("1")).toBe("second");
			expect(JSON.parse(restored.toJson())).toHaveProperty("status");
		} finally {
			await rm(cwd, { recursive: true, force: true });
		}
	});
});
