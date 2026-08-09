import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import {
	LoopQuestionService,
	LoopRegistryStore,
	LoopResumeRouter,
	LoopWorkspace,
	readRegistryDocument,
} from "../../src/multi-loop/index.ts";
import { newNode, Tree } from "../../src/tree.ts";

const roots: string[] = [];

afterEach(async () => {
	await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function workspace(): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), "looper-registry-test-"));
	roots.push(root);
	return root;
}

function tree(title: string, count = 1): Tree {
	const value = new Tree();
	value.title = title;
	value.nodes = Array.from({ length: count }, (_, index) => newNode(String(index + 1)));
	return value;
}

async function workspaceWithOpenQuestion(root: string): Promise<{
	source: LoopWorkspace;
	loopId: string;
	statePath: string;
}> {
	await writeFile(join(root, "looper.toml"), tree("waiting").toToml());
	const now = () => new Date("2026-08-08T12:00:00Z");
	const source = new LoopWorkspace(root, { now });
	await source.refresh("initial");
	const loopId = source.getSnapshot().loops[0]?.id;
	if (loopId === undefined) throw new Error("missing loop");
	await source.states.mutate(loopId, (current) => ({
		...current,
		runtime: {
			...current.runtime,
			phase: "running",
			runId: "run-1",
			progress: { total: 1, pending: 0, running: 1, waiting: 0, completed: 0, failed: 0 },
			lease: {
				ownerId: "owner",
				acquiredAt: now().toISOString(),
				heartbeatAt: now().toISOString(),
			},
		},
	}));
	const questions = new LoopQuestionService(source.states, new LoopResumeRouter(), { now });
	await questions.recordQuestion({
		loopId,
		runId: "run-1",
		nodeId: "1",
		agent: "codex",
		request: {
			requestId: "request-1",
			source: "native",
			questions: [
				{
					id: "q1",
					prompt: "Continue?",
					options: [],
					multiple: false,
					allowFreeform: true,
				},
			],
		},
	});
	await source.refresh("runtime-event");
	return { source, loopId, statePath: source.states.pathFor(loopId) };
}

describe("loop registry", () => {
	test("discovers only immediate legacy names and persists stable relative identities", async () => {
		const root = await workspace();
		await writeFile(join(root, "looper.toml"), tree("main").toToml());
		await writeFile(join(root, "looper-2.toml"), tree("second").toToml());
		await writeFile(join(root, "looper-0.toml"), tree("ignored").toToml());
		await writeFile(join(root, ".looper-3.toml"), tree("ignored").toToml());
		await mkdir(join(root, "nested"));
		await writeFile(join(root, "nested", "looper-3.toml"), tree("ignored").toToml());

		const registry = new LoopRegistryStore(root);
		const first = await registry.discover();
		const second = await registry.discover();
		expect(first.revision).toBe(0);
		expect(first.entries.map((entry) => basename(entry.treePath))).toEqual([
			"looper-2.toml",
			"looper.toml",
		]);
		expect(second.entries.map((entry) => entry.id)).toEqual(
			first.entries.map((entry) => entry.id),
		);

		await registry.register(first.entries[0]?.treePath ?? "");
		const document = await readRegistryDocument(join(root, ".looper", "registry.json"));
		expect(document?.revision).toBe(1);
		expect(document?.loops.map((entry) => entry.treePath)).toEqual([
			"looper-2.toml",
			"looper.toml",
		]);
		expect(document?.loops.map((entry) => entry.id)).toEqual(
			first.entries.map((entry) => entry.id),
		);
	});

	test("deduplicates symlinks by realpath and concurrently merges independent adds", async () => {
		const root = await workspace();
		const external = join(root, "custom.toml");
		await writeFile(external, tree("custom").toToml());
		await symlink(external, join(root, "looper.toml"));
		const storeA = new LoopRegistryStore(root);
		const discovered = await storeA.discover();
		expect(discovered.entries).toHaveLength(1);
		const discoveredId = discovered.entries[0]?.id;
		if (discoveredId === undefined) throw new Error("missing discovered loop");
		const alias = await storeA.register(external);
		expect(alias.id).toBe(discoveredId);

		const a = join(root, "a.toml");
		const b = join(root, "b.toml");
		await Promise.all([writeFile(a, tree("a").toToml()), writeFile(b, tree("b").toToml())]);
		const storeB = new LoopRegistryStore(root);
		await Promise.all([storeA.register(a), storeB.register(b)]);
		const final = await storeA.discover();
		expect(new Set(final.entries.map((entry) => basename(entry.treePath)))).toEqual(
			new Set(["looper.toml", "a.toml", "b.toml"]),
		);
	});

	test("keeps corrupt or future registries untouched and reports an issue", async () => {
		const root = await workspace();
		const path = join(root, ".looper", "registry.json");
		await mkdir(join(root, ".looper"));
		await writeFile(path, "{broken");
		const registry = new LoopRegistryStore(root);
		const corrupt = await registry.discover();
		expect(corrupt.entries).toEqual([]);
		expect(corrupt.issue?.message).toContain("invalid registry JSON");
		await expect(registry.register(join(root, "x.toml"))).rejects.toThrow();
		expect(await readFile(path, "utf8")).toBe("{broken");

		await writeFile(path, JSON.stringify({ schema_version: 2, revision: 1, loops: [] }));
		const future = await registry.discover();
		expect(future.issue?.message).toContain("unsupported registry schema version 2");
		expect(JSON.parse(await readFile(path, "utf8")).schema_version).toBe(2);
	});
});

describe("legacy migration and summaries", () => {
	test("projects absent, partial, completed, failed, and interrupted sidecars", async () => {
		const root = await workspace();
		const fixtures = [
			["looper.toml", "absent", undefined],
			["looper-1.toml", "partial", { status: { "1": "completed" } }],
			["looper-2.toml", "done", { status: { "1": "completed", "2": "completed" } }],
			["looper-3.toml", "failed", { status: { "1": "failed" } }],
			["looper-4.toml", "running", { status: { "1": "running" } }],
		] as const;
		for (const [name, title, sidecar] of fixtures) {
			await writeFile(join(root, name), tree(title, 2).toToml());
			if (sidecar !== undefined) {
				await writeFile(join(root, name.replace(/\.toml$/, ".run.json")), JSON.stringify(sidecar));
			}
		}
		const source = new LoopWorkspace(root, { now: () => new Date("2026-08-08T12:00:00Z") });
		await source.refresh("initial");
		const byName = new Map(source.getSnapshot().loops.map((summary) => [summary.name, summary]));
		expect(byName.get("absent")?.status).toBe("draft");
		expect(byName.get("partial")?.status).toBe("draft");
		expect(byName.get("done")?.status).toBe("done");
		expect(byName.get("failed")?.status).toBe("error");
		expect(byName.get("running")?.status).toBe("error");
		expect(byName.get("done")?.progress.completed).toBe(2);
		expect(source.getSnapshot().loading).toBe(false);
	});

	test("isolates malformed state from healthy loops and recovers on refresh", async () => {
		const root = await workspace();
		await writeFile(join(root, "looper.toml"), tree("healthy").toToml());
		await writeFile(join(root, "looper-2.toml"), tree("broken").toToml());
		const source = new LoopWorkspace(root);
		await source.refresh("initial");
		const broken = source.getSnapshot().loops.find((loop) => loop.name === "broken");
		expect(broken).toBeDefined();
		const path = source.states.pathFor(broken?.id ?? "");
		const validState = await readFile(path, "utf8");
		await writeFile(path, "not-json");
		await source.refresh("filesystem");
		expect(source.getSnapshot().loops.find((loop) => loop.name === "broken")?.status).toBe("error");
		expect(source.getSnapshot().loops.find((loop) => loop.name === "healthy")?.status).toBe("draft");
		await writeFile(path, validState);
		await source.refresh("filesystem");
		expect(source.getSnapshot().loops.find((loop) => loop.name === "broken")?.status).toBe("draft");
	});

	test("safely rebases an untouched draft state after its tree is edited", async () => {
		const root = await workspace();
		const path = join(root, "looper.toml");
		await writeFile(path, tree("editable", 1).toToml());
		const source = new LoopWorkspace(root, { now: () => new Date("2026-08-08T12:00:00Z") });
		await source.refresh("initial");
		expect(source.getSnapshot().loops[0]?.progress.total).toBe(1);
		await writeFile(path, tree("editable", 3).toToml());
		await source.refresh("filesystem");
		expect(source.getSnapshot().loops[0]?.status).toBe("draft");
		expect(source.getSnapshot().loops[0]?.progress).toEqual({
			total: 3,
			pending: 3,
			running: 0,
			waiting: 0,
			completed: 0,
			failed: 0,
		});
	});

	test("marks an unresolved question stale when its registered tree disappears", async () => {
		const root = await workspace();
		const path = join(root, "looper.toml");
		await writeFile(path, tree("waiting").toToml());
		const now = () => new Date("2026-08-08T12:00:00Z");
		const source = new LoopWorkspace(root, { now });
		await source.refresh("initial");
		const loopId = source.getSnapshot().loops[0]?.id;
		if (loopId === undefined) throw new Error("missing loop");
		await source.states.mutate(loopId, (current) => ({
			...current,
			runtime: {
				...current.runtime,
				phase: "running",
				runId: "run-1",
				progress: { total: 1, pending: 0, running: 1, waiting: 0, completed: 0, failed: 0 },
				lease: {
					ownerId: "owner",
					acquiredAt: now().toISOString(),
					heartbeatAt: now().toISOString(),
				},
			},
		}));
		const questions = new LoopQuestionService(source.states, new LoopResumeRouter(), { now });
		await questions.recordQuestion({
			loopId,
			runId: "run-1",
			nodeId: "1",
			agent: "codex",
			request: {
				requestId: "request-1",
				source: "native",
				questions: [
					{
						id: "q1",
						prompt: "Continue?",
						options: [],
						multiple: false,
						allowFreeform: true,
					},
				],
			},
		});
		await rm(path);
		await source.refresh("filesystem");
		expect(source.getSnapshot().loops[0]?.status).toBe("error");
		expect((await source.states.read(loopId))?.messages[0]?.state).toBe("stale");
		expect(source.getSnapshot().messages[0]?.state).toBe("stale");
	});

	test("keeps last-good questions when a loop state file disappears", async () => {
		const root = await workspace();
		const { source, loopId, statePath } = await workspaceWithOpenQuestion(root);
		expect(source.getSnapshot().messages[0]?.state).toBe("open");

		await rm(statePath);
		await source.refresh("filesystem");

		expect(source.getSnapshot().loops[0]?.status).toBe("error");
		expect(source.getSnapshot().loops[0]?.issue?.message).toContain("state file disappeared");
		expect(source.getSnapshot().messages[0]?.state).toBe("open");
		expect(await source.states.read(loopId)).toBeUndefined();
	});

	test("marks a queue entry stale when its runtime run id disappears", async () => {
		const root = await workspace();
		const { source, loopId } = await workspaceWithOpenQuestion(root);
		await source.states.mutate(loopId, (current) => ({
			...current,
			runtime: { ...current.runtime, runId: undefined },
		}));

		await source.refresh("filesystem");

		expect(source.getSnapshot().loops[0]?.status).toBe("error");
		expect(source.getSnapshot().messages[0]?.state).toBe("stale");
		expect((await source.states.read(loopId))?.messages[0]?.state).toBe("stale");
	});

	test("publishes deeply immutable workspace snapshots", async () => {
		const root = await workspace();
		const { source } = await workspaceWithOpenQuestion(root);
		const snapshot = source.getSnapshot();

		expect(Object.isFrozen(snapshot)).toBe(true);
		expect(Object.isFrozen(snapshot.loops)).toBe(true);
		expect(Object.isFrozen(snapshot.loops[0]?.progress)).toBe(true);
		expect(Object.isFrozen(snapshot.messages[0]?.request.questions[0]?.options)).toBe(true);
	});

	test("does not let an older refresh replace newer last-good state", async () => {
		const root = await workspace();
		await writeFile(join(root, "looper.toml"), tree("race").toToml());
		const source = new LoopWorkspace(root);
		await source.refresh("initial");
		const loopId = source.getSnapshot().loops[0]?.id;
		if (loopId === undefined) throw new Error("missing loop");

		const read = source.states.read.bind(source.states);
		let releaseOlder: () => void = () => {};
		let markCaptured: () => void = () => {};
		const captured = new Promise<void>((resolve) => {
			markCaptured = resolve;
		});
		const gate = new Promise<void>((resolve) => {
			releaseOlder = resolve;
		});
		let reads = 0;
		source.states.read = async (id) => {
			const state = await read(id);
			if (reads++ === 0) {
				markCaptured();
				await gate;
			}
			return state;
		};

		const older = source.refresh("filesystem");
		await captured;
		await source.states.mutate(loopId, (current) => ({
			...current,
			runtime: {
				...current.runtime,
				phase: "completed",
				progress: { total: 1, pending: 0, running: 0, waiting: 0, completed: 1, failed: 0 },
				finishedAt: "2026-08-08T12:01:00.000Z",
				updatedAt: "2026-08-08T12:01:00.000Z",
			},
		}));
		await source.refresh("runtime-event");
		expect(source.getSnapshot().loops[0]?.status).toBe("done");
		releaseOlder();
		await older;

		await writeFile(source.states.pathFor(loopId), "not-json");
		await source.refresh("filesystem");
		expect(source.getSnapshot().loops[0]?.status).toBe("error");
		expect(source.getSnapshot().loops[0]?.progress.completed).toBe(1);
	});
});
