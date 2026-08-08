import * as git from "../git.ts";

export type ReviewScope = "head-to-working-tree";

export function reviewScopeLabel(scope: ReviewScope): string {
	switch (scope) {
		case "head-to-working-tree":
			return "HEAD -> working tree";
	}
}

export type ReviewFileStatus =
	| "added"
	| "modified"
	| "deleted"
	| "renamed"
	| "copied"
	| "type-changed"
	| "untracked"
	| "conflict";

export function reviewFileStatusLabel(status: ReviewFileStatus): string {
	switch (status) {
		case "added":
			return "added";
		case "modified":
			return "modified";
		case "deleted":
			return "deleted";
		case "renamed":
			return "renamed";
		case "copied":
			return "copied";
		case "type-changed":
			return "type changed";
		case "untracked":
			return "untracked";
		case "conflict":
			return "conflict";
	}
}

export function reviewFileStatusShort(status: ReviewFileStatus): string {
	switch (status) {
		case "added":
			return "A";
		case "modified":
			return "M";
		case "deleted":
			return "D";
		case "renamed":
			return "R";
		case "copied":
			return "C";
		case "type-changed":
			return "T";
		case "untracked":
			return "?";
		case "conflict":
			return "U";
	}
}

export interface ReviewFile {
	path: string;
	oldPath: string | undefined;
	status: ReviewFileStatus;
}

export class ReviewFileId {
	readonly path: string;
	readonly oldPath: string | undefined;
	readonly status: ReviewFileStatus;

	constructor(path: string, oldPath: string | undefined, status: ReviewFileStatus) {
		this.path = path;
		this.oldPath = oldPath;
		this.status = status;
	}

	displayPath(): string {
		if (this.oldPath !== undefined && this.oldPath !== this.path) {
			return `${this.oldPath} -> ${this.path}`;
		}
		return this.path;
	}

	toString(): string {
		return `${reviewFileStatusShort(this.status)} ${this.displayPath()}`;
	}

	equals(other: ReviewFileId): boolean {
		return (
			this.path === other.path && this.oldPath === other.oldPath && this.status === other.status
		);
	}
}

export function reviewFileId(file: ReviewFile): ReviewFileId {
	return new ReviewFileId(file.path, file.oldPath, file.status);
}

export function reviewFileDisplayPath(file: ReviewFile): string {
	if (file.oldPath !== undefined && file.oldPath !== file.path) {
		return `${file.oldPath} -> ${file.path}`;
	}
	return file.path;
}

export async function loadChangedFiles(cwd: string, scope: ReviewScope): Promise<ReviewFile[]> {
	switch (scope) {
		case "head-to-working-tree":
			return loadHeadToWorkingTree(cwd);
	}
}

async function loadHeadToWorkingTree(cwd: string): Promise<ReviewFile[]> {
	const args = ["status", "--porcelain=v1", "-z", "--untracked-files=all"];
	let out: git.GitOut;
	try {
		out = await git.run(cwd, args);
	} catch (error) {
		throw new Error(`failed to inspect review files in ${cwd}: ${String(error)}`);
	}
	if (!out.ok) {
		throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${git.detail(out)}`);
	}
	return parsePorcelainZ(out.stdout);
}

export function parsePorcelainZ(text: string): ReviewFile[] {
	const files: ReviewFile[] = [];
	const fields = text.split("\0").filter((field) => field.length > 0);

	let index = 0;
	while (index < fields.length) {
		const field = fields[index];
		index += 1;
		if (field === undefined) {
			break;
		}
		if (field.length < 4 || field[2] !== " ") {
			throw new Error(`invalid git status --porcelain=v1 -z record: \`${field}\``);
		}

		const x = field[0] as string;
		const y = field[1] as string;
		if (x === "!" && y === "!") {
			continue;
		}

		const path = field.slice(3);
		const status = statusFromXy(x, y);
		let oldPath: string | undefined;
		if (status === "renamed" || status === "copied") {
			const oldField = fields[index];
			index += 1;
			if (oldField === undefined) {
				throw new Error(`git status reported a rename/copy for \`${path}\` without the old path`);
			}
			oldPath = oldField;
		}

		files.push({ path, oldPath, status });
	}

	files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
	return files;
}

export function statusFromXy(x: string, y: string): ReviewFileStatus {
	if (x === "?" && y === "?") {
		return "untracked";
	}
	if (isUnmerged(x, y)) {
		return "conflict";
	}
	if (x === "R" || y === "R") {
		return "renamed";
	}
	if (x === "C" || y === "C") {
		return "copied";
	}
	if (x === "D" || y === "D") {
		return "deleted";
	}
	if (x === "A" || y === "A") {
		return "added";
	}
	if (x === "T" || y === "T") {
		return "type-changed";
	}
	return "modified";
}

function isUnmerged(x: string, y: string): boolean {
	const pair = x + y;
	return (
		pair === "DD" ||
		pair === "AU" ||
		pair === "UD" ||
		pair === "UA" ||
		pair === "DU" ||
		pair === "AA" ||
		pair === "UU"
	);
}
