import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { inspectRepository, run } from "../src/git.ts";

async function git(dir: string, args: string[]): Promise<void> {
	const out = await run(dir, args);
	if (!out.ok) throw new Error(`git ${args.join(" ")} failed: ${out.stderr.trim()}`);
}

test("inspectRepository resolves nested paths and reports dirty state", async () => {
	const repo = await mkdtemp(join(tmpdir(), "looper-git-inspect-"));
	try {
		await git(repo, ["init", "-q"]);
		await git(repo, ["config", "user.email", "t@t"]);
		await git(repo, ["config", "user.name", "t"]);
		await writeFile(join(repo, "tracked.txt"), "base\n");
		await git(repo, ["add", "-A"]);
		await git(repo, ["commit", "-q", "-m", "base"]);
		const nested = join(repo, "nested");
		await mkdir(nested);

		const clean = await inspectRepository(nested);
		expect(clean.kind).toBe("ready");
		if (clean.kind === "ready") {
			expect(clean.info.repo).toBe(await realpath(repo));
			expect(clean.info.head).not.toBe("");
			expect(clean.info.dirty).toBe(false);
		}

		await writeFile(join(repo, "untracked.txt"), "dirty\n");
		const dirty = await inspectRepository(nested);
		expect(dirty.kind === "ready" && dirty.info.dirty).toBe(true);
	} finally {
		await rm(repo, { recursive: true, force: true });
	}
});
