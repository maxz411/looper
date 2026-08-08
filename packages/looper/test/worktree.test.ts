// Ported from the #[cfg(test)] module in src/worktree.rs.

import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { run } from "../src/git.ts";
import { WorktreeManager } from "../src/worktree.ts";

function tempDir(name: string): Promise<string> {
	return mkdtemp(join(tmpdir(), `looper-wt-test-${name}-`));
}

async function git(dir: string, args: string[]): Promise<void> {
	const out = await run(dir, args);
	if (!out.ok) {
		throw new Error(`git ${JSON.stringify(args)} failed: ${out.stderr}`);
	}
}

/** A unique run id so concurrent test runs never collide on branches or roots. */
function testRunId(name: string): string {
	return `test-${name}-${Date.now().toString(16)}-${Math.floor(Math.random() * 0xffff).toString(16)}`;
}

test("tryNew reports outside git worktree", async () => {
	const dir = await tempDir("not-git");

	const result = await WorktreeManager.tryNew(dir);

	expect(result.kind).toBe("unavailable");
	if (result.kind === "unavailable") {
		expect(result.reason).toContain("not inside a git worktree");
	}
	await rm(dir, { recursive: true, force: true });
});

test("tryNew reports git repo without commits", async () => {
	const dir = await tempDir("no-commits");
	await git(dir, ["init", "-q"]);

	const result = await WorktreeManager.tryNew(dir);

	expect(result.kind).toBe("unavailable");
	if (result.kind === "unavailable") {
		expect(result.reason).toContain("no commits");
	}
	await rm(dir, { recursive: true, force: true });
});

test("fan out join merges cleanly", async () => {
	const dir = await tempDir("fan-out");

	await git(dir, ["init", "-q"]);
	await git(dir, ["config", "user.email", "t@t"]);
	await git(dir, ["config", "user.name", "t"]);
	await writeFile(join(dir, "base.txt"), "base\n");
	await git(dir, ["add", "-A"]);
	await git(dir, ["commit", "-q", "-m", "base"]);

	const init = await WorktreeManager.tryNewWithRunId(dir, testRunId("fan-out"));
	if (init.kind !== "ready") {
		throw new Error(`expected worktrees: ${init.reason}`);
	}
	const manager = init.manager;
	const one = "1";
	const two = "2";
	const join3 = "3";

	// Two parallel branches edit different files (no conflict).
	const wt1 = await manager.prepare(one, []);
	await writeFile(join(wt1.path, "a.txt"), "a\n");
	expect(await manager.commitAll(wt1, "node 1")).toBe(true);

	const wt2 = await manager.prepare(two, []);
	await writeFile(join(wt2.path, "b.txt"), "b\n");
	expect(await manager.commitAll(wt2, "node 2")).toBe(true);

	// The join branches off 1 and merges 2.
	const wtj = await manager.prepare(join3, [wt1.branch, wt2.branch]);
	const report = await manager.merge(wtj, wt2.branch);
	expect(report.clean).toBe(true);
	expect(existsSync(join(wtj.path, "a.txt"))).toBe(true);
	expect(existsSync(join(wtj.path, "b.txt"))).toBe(true);

	// Cleanup.
	await manager.remove(wt1);
	await manager.remove(wt2);
	await manager.remove(wtj);
	await rm(dir, { recursive: true, force: true });
});
