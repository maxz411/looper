import * as git from "../git.ts";
import type { ReviewFile, ReviewScope } from "./files.ts";
import { ReviewFileId, reviewFileDisplayPath, reviewFileId, reviewScopeLabel } from "./files.ts";

export type ReviewOrderMode = "smart" | "alphabetical" | "ai";

export function reviewOrderModeLabel(mode: ReviewOrderMode): string {
	switch (mode) {
		case "smart":
			return "smart";
		case "alphabetical":
			return "alphabetical";
		case "ai":
			return "ai";
	}
}

export interface ReviewOrder {
	mode: ReviewOrderMode;
	fileIds: ReviewFileId[];
}

export function reviewOrder(mode: ReviewOrderMode, fileIds: ReviewFileId[]): ReviewOrder {
	return { mode, fileIds };
}

export interface GitFileAge {
	fileId: ReviewFileId;
	path: string;
	oldestCommitUnix: number | undefined;
}

export type ReviewOrderingErrorData =
	| {
			kind: "git-failed";
			cwd: string;
			scope: ReviewScope;
			path: string;
			command: string;
			status: string;
			stdout: string;
			stderr: string;
	  }
	| { kind: "invalid-git-timestamp"; cwd: string; path: string; command: string; line: string }
	| { kind: "duplicate-file"; fileId: string }
	| { kind: "unknown-file"; fileId: string }
	| { kind: "incomplete-order"; missing: string[] };

export class ReviewOrderingError extends Error {
	readonly data: ReviewOrderingErrorData;

	constructor(data: ReviewOrderingErrorData) {
		super(formatReviewOrderingError(data));
		this.name = "ReviewOrderingError";
		this.data = data;
	}
}

function formatReviewOrderingError(data: ReviewOrderingErrorData): string {
	switch (data.kind) {
		case "git-failed":
			return `git history failed for ${data.path} in ${reviewScopeLabel(data.scope)} review scope at ${data.cwd} using \`${data.command}\` with status ${data.status}: ${data.stderr.trim()}${stdoutDetail(data.stdout, data.stderr)}`;
		case "invalid-git-timestamp":
			return `git history for ${data.path} in ${data.cwd} returned invalid timestamp \`${data.line}\` from \`${data.command}\``;
		case "duplicate-file":
			return `duplicate file id ${data.fileId} in structured response`;
		case "unknown-file":
			return `unknown file id ${data.fileId} in structured response`;
		case "incomplete-order":
			return `structured response omitted ${data.missing.length} review file${plural(data.missing.length)}: ${data.missing.join(", ")}`;
	}
}

export function alphabeticalOrder(files: ReviewFile[]): ReviewFileId[] {
	const ordered = [...files];
	ordered.sort((left, right) => {
		const byDisplay = cmp(reviewFileDisplayPath(left), reviewFileDisplayPath(right));
		if (byDisplay !== 0) {
			return byDisplay;
		}
		return cmp(reviewFileId(left).toString(), reviewFileId(right).toString());
	});
	return ordered.map(reviewFileId);
}

export async function smartOrder(
	cwd: string,
	scope: ReviewScope,
	files: ReviewFile[],
): Promise<ReviewFileId[]> {
	const ages: GitFileAge[] = [];
	for (const file of files) {
		const path = historyPath(file);
		const oldestCommitUnix = await oldestCommitUnixFor(cwd, scope, file, path);
		ages.push({ fileId: reviewFileId(file), path, oldestCommitUnix });
	}
	return orderByFileAges(files, ages);
}

export function orderByFileAges(files: ReviewFile[], ages: GitFileAge[]): ReviewFileId[] {
	const displayPaths = new Map<string, string>();
	for (const file of files) {
		displayPaths.set(reviewFileId(file).toString(), reviewFileDisplayPath(file));
	}
	const ordered = [...ages];
	ordered.sort((left, right) => {
		let byAge: number;
		if (left.oldestCommitUnix !== undefined && right.oldestCommitUnix !== undefined) {
			byAge = cmpNumber(left.oldestCommitUnix, right.oldestCommitUnix);
		} else if (left.oldestCommitUnix !== undefined) {
			byAge = -1;
		} else if (right.oldestCommitUnix !== undefined) {
			byAge = 1;
		} else {
			byAge = 0;
		}
		if (byAge !== 0) {
			return byAge;
		}
		const byDisplay = cmpOptional(
			displayPaths.get(left.fileId.toString()),
			displayPaths.get(right.fileId.toString()),
		);
		if (byDisplay !== 0) {
			return byDisplay;
		}
		return cmp(left.fileId.toString(), right.fileId.toString());
	});
	return ordered.map((age) => age.fileId);
}

export function validateAiOrder(files: ReviewFile[], proposed: ReviewFileId[]): ReviewFileId[] {
	const expected = new Set(files.map((file) => reviewFileId(file).toString()));
	const seen = new Set<string>();

	for (const fileId of proposed) {
		const text = fileId.toString();
		if (!expected.has(text)) {
			throw new ReviewOrderingError({ kind: "unknown-file", fileId: text });
		}
		if (seen.has(text)) {
			throw new ReviewOrderingError({ kind: "duplicate-file", fileId: text });
		}
		seen.add(text);
	}

	const missing = [...expected].filter((text) => !seen.has(text));
	missing.sort();
	if (missing.length > 0) {
		throw new ReviewOrderingError({ kind: "incomplete-order", missing });
	}
	return [...proposed];
}

export function decodeAiOrder(files: ReviewFile[], proposedIds: string[]): ReviewFileId[] {
	const byText = new Map<string, ReviewFileId>();
	for (const file of files) {
		const fileId = reviewFileId(file);
		byText.set(fileId.toString(), fileId);
	}
	const proposed: ReviewFileId[] = [];
	for (const text of proposedIds) {
		const fileId = byText.get(text);
		if (fileId === undefined) {
			throw new ReviewOrderingError({ kind: "unknown-file", fileId: text });
		}
		proposed.push(fileId);
	}
	return validateAiOrder(files, proposed);
}

export function filesFingerprint(files: ReviewFile[]): string {
	const ids = files.map((file) => reviewFileId(file).toString());
	ids.sort();
	const mask = 0xffffffffffffffffn;
	let hash = 0xcbf29ce484222325n;
	for (const byte of new TextEncoder().encode(ids.join("\n"))) {
		hash ^= BigInt(byte);
		hash = (hash * 0x100000001b3n) & mask;
	}
	return hash.toString(16).padStart(16, "0");
}

export function filesInOrder(files: ReviewFile[], order: ReviewFileId[]): ReviewFile[] {
	const byId = new Map<string, ReviewFile>();
	for (const file of files) {
		byId.set(reviewFileId(file).toString(), file);
	}
	const ordered: ReviewFile[] = [];
	for (const fileId of order) {
		const file = byId.get(fileId.toString());
		if (file !== undefined) {
			ordered.push(file);
		}
	}
	return ordered.length === files.length ? ordered : [...files];
}

async function oldestCommitUnixFor(
	cwd: string,
	scope: ReviewScope,
	file: ReviewFile,
	path: string,
): Promise<number | undefined> {
	if (file.status === "untracked") {
		return undefined;
	}
	const args = ["log", "--follow", "--format=%ct", "--", path];
	const command = `git ${args.join(" ")}`;
	let out: git.GitOut;
	try {
		out = await git.run(cwd, args);
	} catch (error) {
		throw new ReviewOrderingError({
			kind: "git-failed",
			cwd,
			scope,
			path,
			command,
			status: "spawn failed",
			stdout: "",
			stderr: error instanceof Error ? error.message : String(error),
		});
	}
	if (!out.ok) {
		throw new ReviewOrderingError({
			kind: "git-failed",
			cwd,
			scope,
			path,
			command,
			status: out.status === undefined ? "signal" : String(out.status),
			stdout: out.stdout,
			stderr: out.stderr,
		});
	}

	let oldest: number | undefined;
	for (const rawLine of out.stdout.split("\n")) {
		const line = rawLine.trim();
		if (line.length === 0) {
			continue;
		}
		if (!/^-?\d+$/.test(line)) {
			throw new ReviewOrderingError({
				kind: "invalid-git-timestamp",
				cwd,
				path,
				command,
				line,
			});
		}
		const timestamp = Number.parseInt(line, 10);
		oldest = oldest === undefined ? timestamp : Math.min(oldest, timestamp);
	}
	return oldest;
}

function historyPath(file: ReviewFile): string {
	switch (file.status) {
		case "renamed":
		case "copied":
			return file.oldPath ?? file.path;
		default:
			return file.path;
	}
}

function stdoutDetail(stdout: string, stderr: string): string {
	if (stdout.trim().length === 0) {
		return "";
	}
	if (stderr.trim().length === 0) {
		return stdout.trim();
	}
	return `; stdout: ${stdout.trim()}`;
}

function plural(count: number): string {
	return count === 1 ? "" : "s";
}

function cmp(left: string, right: string): number {
	return left < right ? -1 : left > right ? 1 : 0;
}

function cmpNumber(left: number, right: number): number {
	return left < right ? -1 : left > right ? 1 : 0;
}

/** Option ordering: undefined sorts before any value, matching Rust's `None < Some`. */
function cmpOptional(left: string | undefined, right: string | undefined): number {
	if (left === undefined && right === undefined) {
		return 0;
	}
	if (left === undefined) {
		return -1;
	}
	if (right === undefined) {
		return 1;
	}
	return cmp(left, right);
}
