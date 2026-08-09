import { describe, expect, test } from "bun:test";

import { cliErrorText, streamCommand, tokenUsageFrom } from "../../src/agent/process.ts";
import { handleLine, newAcc, runEngage } from "../../src/agent/streamjson.ts";
import type { AgentEvent } from "../../src/agent/types.ts";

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

	test("extracts readable nested messages from JSONL stderr", () => {
		const stderr = [
			"Reading additional input from stdin...",
			'{"type":"error","status":400,"error":{"message":"model one is unavailable"}}',
			'{"type":"error","status":400,"error":{"message":"model two is unavailable"}}',
		].join("\n");

		expect(cliErrorText(stderr, "failed")).toBe(
			"model one is unavailable\nmodel two is unavailable",
		);
	});

	test("stream-json error events use their nested message", () => {
		const events: AgentEvent[] = [];
		const acc = newAcc();
		handleLine(
			'{"type":"error","status":400,"error":{"message":"model is not supported"}}',
			(event) => events.push(event),
			acc,
		);

		expect(acc.failed).toBe(true);
		expect(events).toEqual([{ kind: "error", text: "model is not supported" }]);
	});

	test("abort signal terminates a streamed child process", async () => {
		const controller = new AbortController();
		const lines: string[] = [];
		const fallback = setTimeout(() => controller.abort(), 1_000);
		try {
			const result = await streamCommand(
				process.execPath,
				["-e", 'console.log("ready"); setInterval(() => {}, 1_000)'],
				process.cwd(),
				(line) => {
					lines.push(line);
					controller.abort();
				},
				controller.signal,
			);

			expect(lines).toEqual(["ready"]);
			expect(result.exitOk).toBe(false);
		} finally {
			clearTimeout(fallback);
		}
	}, 3_000);

	test("an aborted stream-json command does not report a process error", async () => {
		const controller = new AbortController();
		const events: AgentEvent[] = [];
		const fallback = setTimeout(() => controller.abort(), 1_000);
		let outcome;
		try {
			outcome = await runEngage(
				process.execPath,
				["-e", 'console.log("ready"); setInterval(() => {}, 1_000)'],
				process.cwd(),
				(event) => {
					events.push(event);
					controller.abort();
				},
				controller.signal,
			);
		} finally {
			clearTimeout(fallback);
		}

		expect(outcome.failed).toBe(true);
		expect(events).toEqual([{ kind: "system", text: "ready" }]);
	}, 3_000);

	test("a final text fallback becomes input without exposing its marker as assistant prose", async () => {
		const marker =
			'LOOPER_QUESTION_JSON: {"questions":[{"id":"q1","prompt":"Continue?","options":[],"allow_freeform":true}]}';
		const final = `Useful context\n${marker}`;
		const lines = [
			JSON.stringify({
				type: "assistant",
				message: { content: [{ type: "text", text: final }] },
			}),
			JSON.stringify({ type: "result", subtype: "success", result: final }),
		];
		const events: AgentEvent[] = [];
		const outcome = await runEngage(
			process.execPath,
			["-e", `for (const line of ${JSON.stringify(lines)}) console.log(line)`],
			process.cwd(),
			(event) => events.push(event),
		);
		expect(outcome.inputRequest?.source).toBe("text-fallback");
		expect(outcome.finalMessage).toBe("Useful context");
		expect(events).toEqual([{ kind: "assistant", text: "Useful context" }]);
	});

	test("normalizes a complete native input-required exit without treating it as failure", async () => {
		const lines = [
			JSON.stringify({
				type: "assistant",
				message: {
					content: [
						{
							type: "tool_use",
							id: "tool-1",
							name: "AskUserQuestion",
							input: {
								questions: [{ id: "q1", question: "Continue?", options: [] }],
							},
						},
					],
				},
			}),
			JSON.stringify({ type: "result", subtype: "input_required", is_error: true }),
		];
		const outcome = await runEngage(
			process.execPath,
			["-e", `for (const line of ${JSON.stringify(lines)}) console.log(line)`],
			process.cwd(),
			() => {},
		);

		expect(outcome.failed).toBe(false);
		expect(outcome.inputRequest).toMatchObject({ requestId: "tool-1", source: "native" });
	});

	test("fails an input-required exit whose request was incomplete", async () => {
		const events: AgentEvent[] = [];
		const line = JSON.stringify({ type: "result", subtype: "input_required", is_error: true });
		const outcome = await runEngage(
			process.execPath,
			["-e", `console.log(${JSON.stringify(line)})`],
			process.cwd(),
			(event) => events.push(event),
		);

		expect(outcome.failed).toBe(true);
		expect(outcome.inputRequest).toBeUndefined();
		expect(events).toContainEqual({
			kind: "error",
			text: "agent requested input without a complete supported question",
		});
	});
});
