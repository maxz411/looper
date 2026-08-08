// Shared git plumbing. The Rust source split sync/async runners; in Bun every
// subprocess is async, so one runner covers both callers. They share one
// `GitOut` shape.

/** The captured result of one git invocation. */
export interface GitOut {
	ok: boolean;
	status: number | undefined;
	stdout: string;
	stderr: string;
}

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
