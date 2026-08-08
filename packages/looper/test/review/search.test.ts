import { describe, expect, test } from "bun:test";

import type { ReviewFile } from "../../src/review/files.ts";
import { reviewFileId } from "../../src/review/files.ts";
import type { ReviewSearchResult, RgMatch } from "../../src/review/search.ts";
import { parseRgJson, rankReviewMatches } from "../../src/review/search.ts";

describe("review/search", () => {
	test("parses match events only", () => {
		const json = [
			'{"type":"begin","data":{"path":{"text":"src/lib.rs"}}}',
			'{"type":"match","data":{"path":{"text":"src/lib.rs"},"lines":{"text":"let review = true;\\n"},"line_number":12,"submatches":[{"match":{"text":"review"},"start":4,"end":10}]}}',
			'{"type":"end","data":{"path":{"text":"src/lib.rs"}}}',
		].join("\n");

		const matches = parseRgJson(json, "review");

		expect(matches).toEqual([
			{
				path: "src/lib.rs",
				lineNumber: 12,
				column: 5,
				preview: "let review = true;",
			},
		] satisfies RgMatch[]);
	});

	test("ranks first match per file and adds path matches", () => {
		const files: ReviewFile[] = [
			{
				path: "src/first.rs",
				oldPath: undefined,
				status: "modified",
			},
			{
				path: "deleted_target.rs",
				oldPath: undefined,
				status: "deleted",
			},
		];
		const matches: RgMatch[] = [
			{
				path: "src/first.rs",
				lineNumber: 3,
				column: 7,
				preview: "needle();",
			},
			{
				path: "src/first.rs",
				lineNumber: 8,
				column: 1,
				preview: "needle_again();",
			},
		];

		const results = rankReviewMatches(files, matches, "target");

		expect(results).toEqual([
			{
				fileId: reviewFileId(files[0] as ReviewFile),
				path: "src/first.rs",
				lineNumber: 3,
				column: 7,
				preview: "needle();",
				score: 0,
			},
			{
				fileId: reviewFileId(files[1] as ReviewFile),
				path: "deleted_target.rs",
				lineNumber: undefined,
				column: undefined,
				preview: "path: deleted_target.rs",
				score: 1,
			},
		] satisfies ReviewSearchResult[]);
	});
});
