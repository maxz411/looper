import { stat } from "node:fs/promises";
import { join } from "node:path";

import type { ReviewFile, ReviewFileId } from "./files.ts";
import { reviewFileDisplayPath, reviewFileId } from "./files.ts";

export interface RgMatch {
	path: string;
	lineNumber: number;
	column: number | undefined;
	preview: string;
}

export interface ReviewSearchResult {
	fileId: ReviewFileId;
	path: string;
	lineNumber: number | undefined;
	column: number | undefined;
	preview: string;
	score: number;
}

export async function searchReviewFiles(
	cwd: string,
	files: ReviewFile[],
	query: string,
): Promise<ReviewSearchResult[]> {
	const matches = await searchFiles(cwd, query, files);
	return rankReviewMatches(files, matches, query);
}

export async function searchFiles(
	cwd: string,
	query: string,
	files: ReviewFile[],
): Promise<RgMatch[]> {
	const trimmed = query.trim();
	if (trimmed.length === 0) {
		throw new Error("ripgrep query is empty");
	}
	const searchable: ReviewFile[] = [];
	for (const file of files) {
		if (await isFile(join(cwd, file.path))) {
			searchable.push(file);
		}
	}
	if (searchable.length === 0) {
		return [];
	}

	const commandShape = `rg --json --line-number --column -- ${trimmed} <${searchable.length} review files>`;
	const argv = [
		"rg",
		"--json",
		"--line-number",
		"--column",
		"--",
		trimmed,
		...searchable.map((file) => file.path),
	];

	const proc = (() => {
		try {
			return Bun.spawn(argv, { cwd, stdout: "pipe", stderr: "pipe" });
		} catch (error) {
			throw new Error(`failed to run \`${commandShape}\` in ${cwd}: ${String(error)}`);
		}
	})();
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);

	if (exitCode !== 0 && exitCode !== 1) {
		const status = proc.signalCode != null ? "signal" : String(exitCode);
		throw new Error(
			`\`${commandShape}\` failed in ${cwd} with status ${status}: ${stderr.trim()}`,
		);
	}

	return parseRgJson(stdout, trimmed);
}

async function isFile(path: string): Promise<boolean> {
	try {
		return (await stat(path)).isFile();
	} catch {
		return false;
	}
}

export function rankReviewMatches(
	files: ReviewFile[],
	matches: RgMatch[],
	query: string,
): ReviewSearchResult[] {
	const order = new Map<string, [ReviewFileId, number]>();
	files.forEach((file, index) => {
		order.set(file.path, [reviewFileId(file), index]);
	});
	const seen = new Set<string>();
	const results: ReviewSearchResult[] = [];

	for (const item of matches) {
		if (seen.has(item.path)) {
			continue;
		}
		seen.add(item.path);
		const entry = order.get(item.path);
		if (entry === undefined) {
			continue;
		}
		const [fileId, score] = entry;
		results.push({
			fileId,
			path: item.path,
			lineNumber: item.lineNumber,
			column: item.column,
			preview: item.preview,
			score,
		});
	}

	const trimmed = query.trim();
	if (trimmed.length > 0) {
		files.forEach((file, index) => {
			if (seen.has(file.path)) {
				return;
			}
			const display = reviewFileDisplayPath(file);
			if (display.includes(trimmed)) {
				seen.add(file.path);
				results.push({
					fileId: reviewFileId(file),
					path: file.path,
					lineNumber: undefined,
					column: undefined,
					preview: `path: ${display}`,
					score: index,
				});
			}
		});
	}

	return results;
}

export function parseRgJson(stdout: string, query: string): RgMatch[] {
	const matches: RgMatch[] = [];
	const lines = stdout.split("\n");
	for (let index = 0; index < lines.length; index += 1) {
		const line = lines[index];
		if (line === undefined || line.trim().length === 0) {
			continue;
		}
		let value: unknown;
		try {
			value = JSON.parse(line);
		} catch (error) {
			throw new Error(
				`failed to parse rg --json line ${index + 1} for query \`${query}\`: ${line}: ${String(error)}`,
			);
		}
		if (!isRecord(value) || value["type"] !== "match") {
			continue;
		}
		const data = value["data"];
		if (!isRecord(data)) {
			throw new Error(`rg match event missing data: ${line}`);
		}
		const path = textField(data, ["path", "text"]);
		if (path === undefined) {
			throw new Error(`rg match event missing path.text: ${line}`);
		}
		const preview = (textField(data, ["lines", "text"]) ?? "").replace(/[\n\r]+$/, "");
		const lineNumber = data["line_number"];
		if (typeof lineNumber !== "number") {
			throw new Error(`rg match event missing line_number: ${line}`);
		}
		let column: number | undefined;
		const submatches = data["submatches"];
		if (Array.isArray(submatches)) {
			const first = submatches[0];
			if (isRecord(first) && typeof first["start"] === "number") {
				column = first["start"] + 1;
			}
		}

		matches.push({ path, lineNumber, column, preview });
	}
	return matches;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function textField(value: Record<string, unknown>, path: string[]): string | undefined {
	let current: unknown = value;
	for (const segment of path) {
		if (!isRecord(current)) {
			return undefined;
		}
		current = current[segment];
	}
	return typeof current === "string" ? current : undefined;
}
