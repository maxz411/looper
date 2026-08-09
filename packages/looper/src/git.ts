// Shared asynchronous git plumbing with one `GitOut` result shape.

/** The captured result of one git invocation. */
export interface GitOut {
	ok: boolean;
	status: number | undefined;
	stdout: string;
	stderr: string;
}

/** Repository facts shared by checkpoint and worktree setup. */
export interface RepositoryInfo {
	repo: string;
	head: string;
	dirty: boolean;
}

export type RepositoryInspection =
	| { kind: "ready"; info: RepositoryInfo }
	| { kind: "unavailable"; reason: string };

/** A human-readable explanation of a git command, preferring stderr over stdout. */
export function detail(out: GitOut): string {
	const stderr = out.stderr.trim();
	if (stderr.length > 0) {
		return stderr;
	}
	const stdout = out.stdout.trim();
	if (stdout.length > 0) {
		return stdout;
	}
	return "git command failed without output";
}

/** Run `git args` in `dir`. */
export async function run(dir: string, args: readonly string[]): Promise<GitOut> {
	const proc = (() => {
		try {
			return Bun.spawn(["git", ...args], { cwd: dir, stdout: "pipe", stderr: "pipe" });
		} catch (error) {
			throw new Error(`failed to run git ${args.join(" ")}: ${String(error)}`);
		}
	})();
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	// Bun reports signal deaths with a negative/undefined exit code plus signalCode.
	const status = proc.signalCode != null ? undefined : exitCode;
	return {
		ok: exitCode === 0 && proc.signalCode == null,
		status,
		stdout,
		stderr,
	};
}

/** Resolve the repository, current commit, and worktree state for `cwd`. */
export async function inspectRepository(cwd: string): Promise<RepositoryInspection> {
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

	const dirty = (await run(repo, ["status", "--porcelain"])).stdout.trim() !== "";
	return { kind: "ready", info: { repo, head: head.stdout.trim(), dirty } };
}
