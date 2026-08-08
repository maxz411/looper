import { readFile } from "node:fs/promises";
import { join } from "node:path";

import * as git from "../git.ts";
import type { ReviewFile, ReviewScope } from "./files.ts";

export interface FileDiff {
	file: ReviewFile;
	scope: ReviewScope;
	kind: FileDiffKind;
}

export type FileDiffKind =
	| { kind: "text"; rows: SideBySideRow[]; notice: string | undefined }
	| { kind: "binary"; message: string };

export type DiffRowKind = "context" | "added" | "removed" | "modified";

export interface SideBySideRow {
	oldLine: number | undefined;
	newLine: number | undefined;
	oldText: string;
	newText: string;
	kind: DiffRowKind;
}

export async function loadFileDiff(
	cwd: string,
	scope: ReviewScope,
	file: ReviewFile,
): Promise<FileDiff> {
	switch (file.status) {
		case "untracked":
			return loadUntrackedDiff(cwd, scope, file);
		default:
			return loadGitDiff(cwd, scope, file);
	}
}

async function loadUntrackedDiff(
	cwd: string,
	scope: ReviewScope,
	file: ReviewFile,
): Promise<FileDiff> {
	const absolute = join(cwd, file.path);
	let bytes: Buffer;
	try {
		bytes = await readFile(absolute);
	} catch (error) {
		throw new Error(`failed to read untracked file ${absolute}: ${String(error)}`);
	}
	if (bytes.includes(0)) {
		return {
			file: { ...file },
			scope,
			kind: {
				kind: "binary",
				message: `${file.path} is untracked and appears to be binary`,
			},
		};
	}

	let text: string;
	try {
		text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
	} catch {
		return {
			file: { ...file },
			scope,
			kind: {
				kind: "binary",
				message: `${file.path} is untracked and is not valid UTF-8`,
			},
		};
	}

	const rows = splitLines(text).map(
		(line, index): SideBySideRow => ({
			oldLine: undefined,
			newLine: index + 1,
			oldText: "",
			newText: line,
			kind: "added",
		}),
	);
	const notice = rows.length === 0 ? "untracked empty file" : undefined;

	return {
		file: { ...file },
		scope,
		kind: { kind: "text", rows, notice },
	};
}

async function loadGitDiff(cwd: string, scope: ReviewScope, file: ReviewFile): Promise<FileDiff> {
	const args = ["diff", "--no-ext-diff", "--no-color", "--find-renames", "HEAD", "--"];
	if (file.oldPath !== undefined) {
		args.push(file.oldPath);
	}
	args.push(file.path);

	let out: git.GitOut;
	try {
		out = await git.run(cwd, args);
	} catch (error) {
		throw new Error(`failed to load diff for ${file.path}: ${String(error)}`);
	}
	if (!out.ok) {
		throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${git.detail(out)}`);
	}

	if (splitLines(out.stdout).some((line) => line.startsWith("Binary files "))) {
		return {
			file: { ...file },
			scope,
			kind: { kind: "binary", message: out.stdout.trim() },
		};
	}

	let rows: SideBySideRow[];
	try {
		rows = parseUnifiedDiff(out.stdout);
	} catch (error) {
		throw new Error(`failed to parse git diff for ${file.path}: ${String(error)}`);
	}
	const notice = rows.length === 0 ? `no textual diff for ${file.path}` : undefined;

	return {
		file: { ...file },
		scope,
		kind: { kind: "text", rows, notice },
	};
}

export function parseUnifiedDiff(text: string): SideBySideRow[] {
	const parser = new DiffParser();
	for (const line of splitLines(text)) {
		if (line.startsWith("@@ ")) {
			parser.flushChanges();
			const [oldStart, newStart] = parseHunkHeader(line);
			parser.oldLine = oldStart;
			parser.newLine = newStart;
			parser.inHunk = true;
			continue;
		}
		if (!parser.inHunk) {
			continue;
		}

		switch (line[0]) {
			case " ": {
				parser.flushChanges();
				const rowText = line.slice(1);
				parser.rows.push({
					oldLine: nonzeroLine(parser.oldLine),
					newLine: nonzeroLine(parser.newLine),
					oldText: rowText,
					newText: rowText,
					kind: "context",
				});
				parser.oldLine += 1;
				parser.newLine += 1;
				break;
			}
			case "-": {
				parser.pendingRemoved.push([parser.oldLine, line.slice(1)]);
				parser.oldLine += 1;
				break;
			}
			case "+": {
				parser.pendingAdded.push([parser.newLine, line.slice(1)]);
				parser.newLine += 1;
				break;
			}
			case "\\":
				break;
			default: {
				parser.flushChanges();
				parser.inHunk = false;
			}
		}
	}
	parser.flushChanges();
	return parser.rows;
}

class DiffParser {
	rows: SideBySideRow[] = [];
	inHunk = false;
	oldLine = 0;
	newLine = 0;
	pendingRemoved: Array<[number, string]> = [];
	pendingAdded: Array<[number, string]> = [];

	flushChanges(): void {
		const max = Math.max(this.pendingRemoved.length, this.pendingAdded.length);
		for (let index = 0; index < max; index += 1) {
			const removed = this.pendingRemoved[index];
			const added = this.pendingAdded[index];
			let kind: DiffRowKind;
			if (removed !== undefined && added !== undefined) {
				kind = "modified";
			} else if (removed !== undefined) {
				kind = "removed";
			} else if (added !== undefined) {
				kind = "added";
			} else {
				continue;
			}
			this.rows.push({
				oldLine: removed === undefined ? undefined : nonzeroLine(removed[0]),
				newLine: added === undefined ? undefined : nonzeroLine(added[0]),
				oldText: removed === undefined ? "" : removed[1],
				newText: added === undefined ? "" : added[1],
				kind,
			});
		}
		this.pendingRemoved = [];
		this.pendingAdded = [];
	}
}

function nonzeroLine(line: number): number | undefined {
	return line > 0 ? line : undefined;
}

function parseHunkHeader(line: string): [number, number] {
	let oldStart: number | undefined;
	let newStart: number | undefined;
	for (const part of line.split(/\s+/)) {
		if (part.startsWith("-")) {
			oldStart = parseRangeStart(part.slice(1), line);
		} else if (part.startsWith("+")) {
			newStart = parseRangeStart(part.slice(1), line);
		}
	}
	if (oldStart !== undefined && newStart !== undefined) {
		return [oldStart, newStart];
	}
	throw new Error(`invalid unified diff hunk header \`${line}\``);
}

function parseRangeStart(range: string, header: string): number {
	const first = range.split(",")[0] ?? range;
	if (!/^\d+$/.test(first)) {
		throw new Error(`invalid line range in hunk header \`${header}\``);
	}
	return Number.parseInt(first, 10);
}

/** Equivalent of Rust's `str::lines`: split on `\n`, strip one trailing `\r`, no final empty line. */
function splitLines(text: string): string[] {
	if (text.length === 0) {
		return [];
	}
	const lines = text.split("\n");
	if (lines[lines.length - 1] === "") {
		lines.pop();
	}
	return lines.map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
}
