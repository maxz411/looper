// Git checkpoints around a tree run.
//
// The checkpoint records the repo HEAD and, when the worktree is dirty, creates
// a stash that includes untracked files. The stash is immediately reapplied so
// the run still sees the user's current worktree. Restoring is intentionally
// destructive, but only called after the user confirms in the TUI modal.
//
// The Rust source ran these synchronously; in Bun every subprocess is async,
// so the checkpoint functions return promises instead.

import { detail, run, type GitOut } from "./git.ts";

export interface Checkpoint {
	repo: string;
	head: string;
	stash: string | undefined;
}

export function summary(checkpoint: Checkpoint): string {
	const short = checkpoint.head.slice(0, 8);
	if (checkpoint.stash !== undefined) {
		return `HEAD ${short}, stash ${checkpoint.stash.slice(0, 8)}`;
	}
	return `HEAD ${short}, clean tree`;
}

export type CheckpointInit =
	| { kind: "created"; checkpoint: Checkpoint }
	| { kind: "unavailable"; reason: string };

/**
 * Create a checkpoint for `cwd` if it is inside a git repo with a commit.
 * Returns an explicit unavailable reason outside git or before the first commit.
 */
export async function create(cwd: string): Promise<CheckpointInit> {
	const inside = await run(cwd, ["rev-parse", "--is-inside-work-tree"]);
	if (!inside.ok || inside.stdout.trim() !== "true") {
		return { kind: "unavailable", reason: "checkpoint off: not inside a git worktree" };
	}

	const toplevel = await run(cwd, ["rev-parse", "--show-toplevel"]);
	if (!toplevel.ok) {
		return {
			kind: "unavailable",
			reason: `checkpoint off: could not determine git top-level: ${detail(toplevel)}`,
		};
	}
	const repo = toplevel.stdout.trim();

	const headOut = await run(repo, ["rev-parse", "HEAD"]);
	if (!headOut.ok) {
		return { kind: "unavailable", reason: "checkpoint off: git repo has no commits yet" };
	}
	const head = headOut.stdout.trim();

	const dirty = (await run(repo, ["status", "--porcelain"])).stdout.trim() !== "";
	const stash = dirty ? await stashCheckpoint(repo) : undefined;

	return { kind: "created", checkpoint: { repo, head, stash } };
}

/**
 * Restore the working tree to the checkpoint. This discards post-checkpoint
 * changes and reapplies the saved pre-run stash, if there was one.
 */
export async function restore(checkpoint: Checkpoint): Promise<void> {
	await mustGit(checkpoint.repo, ["reset", "--hard", checkpoint.head]);
	await mustGit(checkpoint.repo, ["clean", "-fd"]);
	if (checkpoint.stash !== undefined) {
		await mustGit(checkpoint.repo, ["stash", "apply", "--index", checkpoint.stash]);
	}
}

async function stashCheckpoint(repo: string): Promise<string> {
	const message = `looper checkpoint ${Math.floor(Date.now() / 1000)}`;
	await mustGit(repo, ["stash", "push", "--include-untracked", "-m", message]);
	const stash = (await mustGit(repo, ["rev-parse", "-q", "--verify", "stash@{0}"])).stdout.trim();
	if (stash === "") {
		throw new Error("git did not create a stash checkpoint");
	}

	// Put the worktree back exactly where it was so the run sees the user's
	// in-progress files. The stash remains stored as the checkpoint.
	await mustGit(repo, ["stash", "apply", "--index", stash]);
	return stash;
}

/** Run a git command that must succeed, surfacing a failure as an error. */
async function mustGit(dir: string, args: readonly string[]): Promise<GitOut> {
	const out = await run(dir, args);
	if (!out.ok) {
		throw new Error(`git ${args.join(" ")} failed: ${out.stderr.trim()}`);
	}
	return out;
}
