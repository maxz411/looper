// Ported from the #[cfg(test)] module in src/checkpoint.rs.

import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { create, restore, type Checkpoint } from "../src/checkpoint.ts";
import { run } from "../src/git.ts";

function tempRepo(name: string): Promise<string> {
	return mkdtemp(join(tmpdir(), `looper-checkpoint-${name}-`));
}

async function git(dir: string, args: string[]): Promise<void> {
	const out = await run(dir, args);
	if (!out.ok) {
		throw new Error(`git ${args.join(" ")} failed: ${out.stderr.trim()}`);
	}
}

async function initRepo(dir: string): Promise<void> {
	await git(dir, ["init", "-q"]);
	await git(dir, ["config", "user.email", "t@t"]);
	await git(dir, ["config", "user.name", "t"]);
	await writeFile(join(dir, "tracked.txt"), "base\n");
	await git(dir, ["add", "-A"]);
	await git(dir, ["commit", "-q", "-m", "base"]);
}

async function expectCreated(dir: string): Promise<Checkpoint> {
	const result = await create(dir);
	if (result.kind !== "created") {
		throw new Error(`expected checkpoint: ${result.reason}`);
	}
	return result.checkpoint;
}

test("create reports outside git worktree", async () => {
	const dir = await tempRepo("not-git");

	const result = await create(dir);

	expect(result.kind).toBe("unavailable");
	if (result.kind === "unavailable") {
		expect(result.reason).toContain("not inside a git worktree");
	}
	await rm(dir, { recursive: true, force: true });
});

test("create reports git repo without commits", async () => {
	const dir = await tempRepo("no-commits");
	await git(dir, ["init", "-q"]);

	const result = await create(dir);

	expect(result.kind).toBe("unavailable");
	if (result.kind === "unavailable") {
		expect(result.reason).toContain("no commits");
	}
	await rm(dir, { recursive: true, force: true });
});

test("dirty checkpoint restores pre-run tracked and untracked state", async () => {
	const dir = await tempRepo("dirty");
	await initRepo(dir);

	await writeFile(join(dir, "tracked.txt"), "before run\n");
	await writeFile(join(dir, "scratch.txt"), "scratch\n");
	const checkpoint = await expectCreated(dir);

	// Creating the checkpoint should not hide the user's current worktree.
	expect(await readFile(join(dir, "tracked.txt"), "utf8")).toBe("before run\n");
	expect(existsSync(join(dir, "scratch.txt"))).toBe(true);

	await writeFile(join(dir, "tracked.txt"), "after run\n");
	await writeFile(join(dir, "agent.txt"), "agent output\n");
	await restore(checkpoint);

	expect(await readFile(join(dir, "tracked.txt"), "utf8")).toBe("before run\n");
	expect(await readFile(join(dir, "scratch.txt"), "utf8")).toBe("scratch\n");
	expect(existsSync(join(dir, "agent.txt"))).toBe(false);
	await rm(dir, { recursive: true, force: true });
});

test("clean checkpoint restores HEAD and removes run outputs", async () => {
	const dir = await tempRepo("clean");
	await initRepo(dir);
	const checkpoint = await expectCreated(dir);

	await writeFile(join(dir, "tracked.txt"), "after run\n");
	await writeFile(join(dir, "agent.txt"), "agent output\n");
	await restore(checkpoint);

	expect(await readFile(join(dir, "tracked.txt"), "utf8")).toBe("base\n");
	expect(existsSync(join(dir, "agent.txt"))).toBe(false);
	await rm(dir, { recursive: true, force: true });
});
