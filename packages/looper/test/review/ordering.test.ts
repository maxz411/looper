import { describe, expect, test } from "bun:test";

import type { ReviewFile, ReviewFileStatus } from "../../src/review/files.ts";
import { reviewFileId } from "../../src/review/files.ts";
import type { GitFileAge } from "../../src/review/ordering.ts";
import {
	ReviewOrderingError,
	alphabeticalOrder,
	decodeAiOrder,
	orderByFileAges,
	validateAiOrder,
} from "../../src/review/ordering.ts";

function file(path: string, status: ReviewFileStatus): ReviewFile {
	return { path, oldPath: undefined, status };
}

function renamed(oldPath: string, path: string): ReviewFile {
	return { path, oldPath, status: "renamed" };
}

function orderingErrorKind(run: () => unknown): string {
	try {
		run();
	} catch (error) {
		if (error instanceof ReviewOrderingError) {
			return error.data.kind;
		}
		throw error;
	}
	throw new Error("expected a ReviewOrderingError");
}

describe("review/ordering", () => {
	test("alphabetical order includes every review file kind", () => {
		const files = [
			file("z_untracked.rs", "untracked"),
			renamed("old_name.rs", "new_name.rs"),
			file("deleted.rs", "deleted"),
			file("src/lib.rs", "modified"),
		];

		const order = alphabeticalOrder(files);

		expect(order).toEqual([
			reviewFileId(files[2] as ReviewFile),
			reviewFileId(files[1] as ReviewFile),
			reviewFileId(files[3] as ReviewFile),
			reviewFileId(files[0] as ReviewFile),
		]);
	});

	test("smart age order puts unknown history after known history", () => {
		const old = file("old.rs", "modified");
		const young = file("young.rs", "modified");
		const newFile = file("new.rs", "added");
		const files = [newFile, young, old];
		const ages: GitFileAge[] = [
			{
				fileId: reviewFileId(newFile),
				path: newFile.path,
				oldestCommitUnix: undefined,
			},
			{
				fileId: reviewFileId(young),
				path: young.path,
				oldestCommitUnix: 200,
			},
			{
				fileId: reviewFileId(old),
				path: old.path,
				oldestCommitUnix: 100,
			},
		];

		expect(orderByFileAges(files, ages)).toEqual([
			reviewFileId(old),
			reviewFileId(young),
			reviewFileId(newFile),
		]);
	});

	test("ai order validation rejects missing duplicate and unknown files", () => {
		const first = file("first.rs", "modified");
		const second = file("second.rs", "deleted");
		const files = [first, second];

		expect(validateAiOrder(files, [reviewFileId(second), reviewFileId(first)])).toEqual([
			reviewFileId(second),
			reviewFileId(first),
		]);
		expect(orderingErrorKind(() => validateAiOrder(files, [reviewFileId(first)]))).toBe(
			"incomplete-order",
		);
		expect(
			orderingErrorKind(() => validateAiOrder(files, [reviewFileId(first), reviewFileId(first)])),
		).toBe("duplicate-file");
		expect(orderingErrorKind(() => decodeAiOrder(files, ["M missing.rs"]))).toBe("unknown-file");
	});

	test("git failure display includes debugging context", () => {
		const error = new ReviewOrderingError({
			kind: "git-failed",
			cwd: "/repo",
			scope: "head-to-working-tree",
			path: "src/lib.rs",
			command: "git log --follow --format=%ct -- src/lib.rs",
			status: "128",
			stdout: "stdout detail",
			stderr: "stderr detail",
		});
		const text = error.message;

		expect(text).toContain("src/lib.rs");
		expect(text).toContain("HEAD -> working tree");
		expect(text).toContain("/repo");
		expect(text).toContain("status 128");
		expect(text).toContain("stderr detail");
		expect(text).toContain("stdout detail");
	});
});
