import { describe, expect, test } from "bun:test";

import { aiOrderPrompt, decodeAiOrderValue } from "../../src/review/ai-order.ts";
import type { ReviewFile } from "../../src/review/files.ts";
import { reviewFileId } from "../../src/review/files.ts";

function file(path: string): ReviewFile {
	return { path, oldPath: undefined, status: "modified" };
}

describe("review/ai-order", () => {
	test("decodes complete file id list", () => {
		const first = file("first.rs");
		const second = file("second.rs");
		const value = {
			file_ids: [reviewFileId(second).toString(), reviewFileId(first).toString()],
		};

		expect(decodeAiOrderValue([first, second], value)).toEqual([
			reviewFileId(second),
			reviewFileId(first),
		]);
	});

	test("prompt uses exact file ids and metadata", () => {
		const prompt = aiOrderPrompt("head-to-working-tree", [
			{
				file: file("src/lib.rs"),
				diffSummary: "text diff: 3 rows",
			},
		]);

		expect(prompt).toContain('id: "M src/lib.rs"');
		expect(prompt).toContain("status: modified");
		expect(prompt).toContain("text diff: 3 rows");
		expect(prompt).toContain("Return every file id exactly once");
	});
});
