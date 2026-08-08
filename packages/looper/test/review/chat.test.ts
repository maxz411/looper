import { describe, expect, test } from "bun:test";

import { buildReviewPrompt } from "../../src/review/chat.ts";
import type { ReviewFile } from "../../src/review/files.ts";

describe("review/chat", () => {
	test("prompt includes scope selected file and history when requested", () => {
		const file: ReviewFile = {
			path: "src/lib.rs",
			oldPath: undefined,
			status: "modified",
		};
		const prompt = buildReviewPrompt({
			scope: "head-to-working-tree",
			selectedFile: file,
			recentMessages: [
				{
					role: "assistant",
					text: "Earlier context",
				},
			],
			userMessage: "What should I look at first?",
			includeHistory: true,
		});

		expect(prompt).toContain("Review scope: HEAD -> working tree");
		expect(prompt).toContain("Selected file: src/lib.rs");
		expect(prompt).toContain("assistant: Earlier context");
		expect(prompt).toContain("What should I look at first?");
	});
});
