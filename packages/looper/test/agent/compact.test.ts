import { describe, expect, test } from "bun:test";

import { compact, type CompactRequest } from "../../src/agent/compact.ts";
import { truncateChars } from "../../src/agent/process.ts";
import type {
	Agent,
	AgentOutcome,
	AgentRequest,
	EventSink,
	JsonValue,
	PlanRequest,
	ResponseRequest,
} from "../../src/agent/types.ts";

/** An agent whose `respond` returns a canned reply; `engage` must never run. */
class FixedAgent implements Agent {
	readonly name = "fixed";
	lastRequest: ResponseRequest | undefined;

	constructor(private readonly reply: string) {}

	supportsResume(): boolean {
		return false;
	}

	supportsPlan(): boolean {
		return false;
	}

	async engage(_req: AgentRequest, _sink: EventSink): Promise<AgentOutcome> {
		throw new Error("compaction must go through respond, not engage");
	}

	async plan(_req: PlanRequest): Promise<JsonValue> {
		throw new Error("unsupported");
	}

	async respond(req: ResponseRequest): Promise<string> {
		this.lastRequest = req;
		return this.reply;
	}
}

function request(text: string, max: number): CompactRequest {
	return { cwd: ".", text, maxChars: max };
}

describe("compact", () => {
	test("passes through without calling the agent when already small", async () => {
		// `reply` would be wrong; it must not be used because the text already fits.
		const agent = new FixedAgent("WRONG");
		const out = await compact(agent, request("short text", 100));
		expect(out).toBe("short text");
	});

	test("caps an overflowing reply to the budget", async () => {
		const agent = new FixedAgent("x".repeat(50));
		const out = await compact(agent, request("y".repeat(200), 10));
		expect([...out].length).toBe(10);
		expect(out.endsWith("…")).toBe(true);
	});

	test("forwards cancellation to the response request", async () => {
		const controller = new AbortController();
		const agent = new FixedAgent("short");
		await compact(agent, {
			...request("y".repeat(200), 10),
			signal: controller.signal,
		});
		expect(agent.lastRequest?.signal).toBe(controller.signal);
	});

	test("truncateChars is char safe and bounded", () => {
		expect(truncateChars("hello", 10)).toBe("hello");
		expect([...truncateChars("hello world", 5)].length).toBe(5);
		expect(truncateChars("", 0)).toBe("");
	});
});
