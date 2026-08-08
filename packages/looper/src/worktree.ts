// Git worktrees so parallel nodes edit in isolation. Each node gets its own
// worktree on branch `looper/<run>/<id>`, based off its blockers' branches; a
// join merges those branches (an agent resolves conflicts), and completed sink
// branches merge back to the base branch at the end.
//
// All git invocations are serialized through one lock: per-worktree work happens
// concurrently, but operations touching the shared repo stay safe.

import { mkdir, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { detail, run } from "./git.ts";
import type { NodeId } from "./tree.ts";

/** A checked-out worktree on its own branch. */
export interface Worktree {
	path: string;
	branch: string;
}

/** The result of merging one branch into a worktree. */
export interface MergeReport {
	branch: string;
	clean: boolean;
	conflicts: string[];
}

export type WorktreeInit =
	| { kind: "ready"; manager: WorktreeManager }
	| { kind: "unavailable"; reason: string };

export class WorktreeManager {
	private readonly repo: string;
	private readonly root: string;
	private readonly runId: string;
	private readonly baseRef: string;
	private readonly baseBranchName: string;
	/** Tail of the promise chain serializing every git invocation. */
	private lockTail: Promise<void> = Promise.resolve();

	private constructor(repo: string, root: string, runId: string, baseRef: string, baseBranch: string) {
		this.repo = repo;
		this.root = root;
		this.runId = runId;
		this.baseRef = baseRef;
		this.baseBranchName = baseBranch;
	}

	/**
	 * Build a manager if `cwd` is a clean git repo with at least one commit;
	 * otherwise return a reason so the caller can run nodes directly in `cwd`.
	 * (Test-only in the Rust source; kept here for the same use.)
	 */
	static async tryNew(cwd: string): Promise<WorktreeInit> {
		const nanos = Math.floor(Date.now() / 1000);
		return WorktreeManager.tryNewWithRunId(cwd, nanos.toString(16));
	}

	/**
	 * Build a manager using an externally chosen run id, so worktree branches
	 * and persisted run artifacts can be correlated in diagnostics.
	 */
	static async tryNewWithRunId(cwd: string, runId: string): Promise<WorktreeInit> {
		validateRunId(runId);

		const inside = await run(cwd, ["rev-parse", "--is-inside-work-tree"]);
		if (!inside.ok || inside.stdout.trim() !== "true") {
			return { kind: "unavailable", reason: "not inside a git worktree" };
		}
		const toplevel = await run(cwd, ["rev-parse", "--show-toplevel"]);
		if (!toplevel.ok) {
			return {
				kind: "unavailable",
				reason: `could not determine git top-level: ${detail(toplevel)}`,
			};
		}
		const repo = toplevel.stdout.trim();
		const head = await run(repo, ["rev-parse", "HEAD"]);
		if (!head.ok) {
			return { kind: "unavailable", reason: "git repo has no commits yet" };
		}
		const baseRef = head.stdout.trim();
		const dirty = (await run(repo, ["status", "--porcelain"])).stdout.trim() !== "";
		if (dirty) {
			return {
				kind: "unavailable",
				reason: "git repo has uncommitted changes; commit or stash before running with worktrees",
			};
		}
		const baseBranch = (await run(repo, ["rev-parse", "--abbrev-ref", "HEAD"])).stdout.trim();

		const root = join(tmpdir(), "looper-worktrees", runId);

		return {
			kind: "ready",
			manager: new WorktreeManager(repo, root, runId, baseRef, baseBranch),
		};
	}

	baseBranch(): string {
		return this.baseBranchName;
	}

	private branchName(node: NodeId): string {
		return `looper/${this.runId}/${node}`;
	}

	/** Serialize `fn` behind the repo lock. */
	private async withLock<T>(fn: () => Promise<T>): Promise<T> {
		const previous = this.lockTail;
		let release!: () => void;
		this.lockTail = new Promise<void>((resolve) => {
			release = resolve;
		});
		await previous;
		try {
			return await fn();
		} finally {
			release();
		}
	}

	/**
	 * Create a fresh worktree+branch for `node`, based off its first blocker
	 * branch (or the run's base commit when it has none).
	 */
	async prepare(node: NodeId, baseBranches: readonly string[]): Promise<Worktree> {
		return this.withLock(async () => {
			const branch = this.branchName(node);
			const start = baseBranches[0] ?? this.baseRef;
			const path = join(this.root, node);

			// Replace any stale worktree/branch from a previous attempt.
			await run(this.repo, ["worktree", "remove", "--force", path]);
			await run(this.repo, ["branch", "-D", branch]);
			await mkdir(this.root, { recursive: true }).catch(() => {});

			const out = await run(this.repo, ["worktree", "add", "-b", branch, path, start]);
			if (!out.ok) {
				throw new Error(`git worktree add failed: ${out.stderr.trim()}`);
			}
			return { path, branch };
		});
	}

	/** Merge `branch` into the worktree, reporting any conflicts. */
	async merge(worktree: Worktree, branch: string): Promise<MergeReport> {
		return this.withLock(() => reportMerge(worktree.path, branch));
	}

	/** Finish a conflicted merge after an agent has resolved the files. */
	async completeMerge(worktree: Worktree): Promise<void> {
		return this.withLock(async () => {
			await run(worktree.path, ["add", "-A"]);
			await run(worktree.path, ["commit", "--no-edit"]);
		});
	}

	/** Stage and commit everything in the worktree. Returns whether a commit was made. */
	async commitAll(worktree: Worktree, message: string): Promise<boolean> {
		return this.withLock(async () => {
			await run(worktree.path, ["add", "-A"]);
			const dirty = (await run(worktree.path, ["status", "--porcelain"])).stdout.trim() !== "";
			if (!dirty) {
				return false;
			}
			const out = await run(worktree.path, ["commit", "-m", message]);
			return out.ok;
		});
	}

	/** Remove the worktree directory (the branch stays). */
	async remove(worktree: Worktree): Promise<void> {
		return this.withLock(async () => {
			await run(this.repo, ["worktree", "remove", "--force", worktree.path]);
		});
	}

	/** Merge a finished branch into the base branch in the main repo. */
	async mergeToBase(branch: string): Promise<MergeReport> {
		return this.withLock(async () => {
			await run(this.repo, ["checkout", this.baseBranchName]);
			return reportMerge(this.repo, branch);
		});
	}

	/** Commit any dirty worktrees left behind by interrupted or failed nodes. */
	async commitDirtyWorktrees(): Promise<Array<[NodeId, string]>> {
		return this.withLock(async () => {
			let entries;
			try {
				entries = await readdir(this.root, { withFileTypes: true });
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") {
					return [];
				}
				throw error;
			}

			const committed: Array<[NodeId, string]> = [];
			for (const entry of entries) {
				if (!entry.isDirectory()) {
					continue;
				}
				const node: NodeId = entry.name;
				const branch = this.branchName(node);
				const worktree: Worktree = { path: join(this.root, entry.name), branch };
				const message = `looper node ${node} (partial)`;
				await run(worktree.path, ["add", "-A"]);
				const dirty = (await run(worktree.path, ["status", "--porcelain"])).stdout.trim() !== "";
				if (dirty) {
					const out = await run(worktree.path, ["commit", "-m", message]);
					if (!out.ok) {
						continue;
					}
				}
				committed.push([node, branch]);
			}
			return committed;
		});
	}

	/** Remove every ephemeral worktree directory for this run. */
	async removeRunWorktrees(): Promise<void> {
		return this.withLock(async () => {
			let entries;
			try {
				entries = await readdir(this.root, { withFileTypes: true });
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") {
					return;
				}
				throw error;
			}
			for (const entry of entries) {
				if (!entry.isDirectory()) {
					continue;
				}
				await run(this.repo, ["worktree", "remove", "--force", join(this.root, entry.name)]);
			}
		});
	}
}

function validateRunId(runId: string): void {
	if (runId.trim() === "") {
		throw new Error("looper run id is empty and cannot be used for worktree branches");
	}
	if (runId === "." || runId === ".." || runId.includes("/") || runId.includes("\\")) {
		throw new Error(`looper run id \`${runId}\` cannot be used for worktree branches`);
	}
}

/**
 * Merge `branch` in `dir`, reporting whether it was clean and which paths
 * conflicted. The caller holds the repo lock, so this never re-locks.
 */
async function reportMerge(dir: string, branch: string): Promise<MergeReport> {
	const out = await run(dir, ["merge", "--no-ff", "--no-edit", branch]);
	if (out.ok) {
		return { branch, clean: true, conflicts: [] };
	}
	const conflicts = (await run(dir, ["diff", "--name-only", "--diff-filter=U"])).stdout
		.split("\n")
		.filter((line) => line !== "");
	return { branch, clean: false, conflicts };
}
