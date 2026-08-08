import { describe, expect, test } from "bun:test";

import { tokenUsageFrom } from "../../src/agent/process.ts";

describe("process", () => {
	test("token usage accepts both field spellings", () => {
		const codex = tokenUsageFrom({
			input_tokens: 10,
			output_tokens: 4,
			total_tokens: 14,
		});
		expect(codex).toEqual({ input: 10, output: 4, total: 14 });

		const openai = tokenUsageFrom({
			prompt_tokens: 7,
			completion_tokens: 3,
		});
		expect(openai).toEqual({ input: 7, output: 3, total: 0 });
	});
});
