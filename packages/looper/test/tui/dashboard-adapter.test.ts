import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { treeRevision } from "../../src/multi-loop/workspace.ts";
import { newNode, Tree } from "../../src/tree.ts";
import { workspaceLoopDashboardAdapter } from "../../src/tui/dashboard/adapter.ts";

describe("real dashboard adapter", () => {
	test("discovers, opens, and live-refreshes independent loop states", async () => {
		const root = await mkdtemp(join(tmpdir(), "looper-dashboard-adapter-"));
		try {
			const firstPath = join(root, "looper.toml");
			const secondPath = join(root, "looper-2.toml");
			await writeFile(firstPath, loopToml(root, "Build"));
			await writeFile(secondPath, loopToml(root, "Verify"));
			const adapter = workspaceLoopDashboardAdapter(root);

			await adapter.refresh("initial");
			let snapshot = adapter.getSnapshot();
			expect(snapshot.loops.map((loop) => loop.name).sort()).toEqual(["Build", "Verify"]);
			const first = snapshot.loops.find((loop) => loop.name === "Build");
			const second = snapshot.loops.find((loop) => loop.name === "Verify");
			if (first === undefined || second === undefined) throw new Error("loops were not discovered");
			const opened = await adapter.openLoop(first.id);
			expect(opened.path).toBe(firstPath);
			expect(opened.tree.title).toBe("Build");
			expect(opened.platform).toBeDefined();

			await adapter.workspace.states.mutate(first.id, (current) => {
				const now = new Date().toISOString();
				return {
					...current,
					runtime: {
						...current.runtime,
						phase: "running",
						progress: {
							total: 1,
							pending: 0,
							running: 1,
							waiting: 0,
							completed: 0,
							failed: 0,
						},
						lease: { ownerId: "runtime-1", acquiredAt: now, heartbeatAt: now },
						updatedAt: now,
					},
				};
			});
			await adapter.refresh("runtime-event");
			snapshot = adapter.getSnapshot();
			expect(snapshot.loops.find((loop) => loop.id === first.id)?.status).toBe("running");
			expect(snapshot.loops.find((loop) => loop.id === second.id)?.status).toBe("draft");

			await adapter.workspace.states.mutate(first.id, (current) => {
				const now = new Date().toISOString();
				return {
					...current,
					runtime: {
						...current.runtime,
						phase: "completed",
						progress: {
							total: 1,
							pending: 0,
							running: 0,
							waiting: 0,
							completed: 1,
							failed: 0,
						},
						lease: undefined,
						finishedAt: now,
						updatedAt: now,
					},
				};
			});
			await unlink(secondPath);
			await adapter.refresh("filesystem");
			snapshot = adapter.getSnapshot();
			expect(snapshot.loops.find((loop) => loop.id === first.id)?.status).toBe("done");
			expect(snapshot.loops.find((loop) => loop.id === second.id)?.status).toBe("error");
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});
});

function loopToml(root: string, title: string): string {
	const tree = new Tree();
	tree.cwd = root;
	tree.title = title;
	const node = newNode("1");
	node.prompt = title;
	tree.nodes.push(node);
	// Ensure this helper exercises the same normalized revision the workspace
	// will later retain in its state document.
	expect(treeRevision(tree)).toHaveLength(64);
	return tree.toToml();
}
