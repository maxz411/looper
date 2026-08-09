import { describe, expect, test } from "bun:test";

import { runStructured, type StructuredRequest } from "../../src/agent/structured.ts";
import type {
	Agent,
	AgentOutcome,
	AgentRequest,
	EventSink,
	JsonValue,
	PlanRequest,
	ResponseRequest,
} from "../../src/agent/types.ts";

type Queued<T> = { ok: true; value: T } | { ok: false; error: string };

class MockAgent implements Agent {
	readonly name = "mock";

	private readonly plansSupported: boolean;
	private readonly responseQueue: Queued<string>[];
	private readonly planQueue: Queued<JsonValue>[];
	readonly promptLog: string[] = [];
	readonly signalLog: Array<AbortSignal | undefined> = [];

	private constructor(
		plansSupported: boolean,
		responses: Queued<string>[],
		plans: Queued<JsonValue>[],
	) {
		this.plansSupported = plansSupported;
		this.responseQueue = responses;
		this.planQueue = plans;
	}

	static responses(items: Queued<string>[]): MockAgent {
		return new MockAgent(false, items, []);
	}

	static plans(items: Queued<JsonValue>[]): MockAgent {
		return new MockAgent(true, [], items);
	}

	supportsResume(): boolean {
		return false;
	}

	supportsPlan(): boolean {
		return this.plansSupported;
	}

	async engage(_req: AgentRequest, _sink: EventSink): Promise<AgentOutcome> {
		throw new Error("structured tests call plan/respond directly");
	}

	async plan(req: PlanRequest): Promise<JsonValue> {
		this.promptLog.push(req.prompt);
		this.signalLog.push(req.signal);
		const next = this.planQueue.shift() ?? { ok: false, error: "no planned response" };
		if (!next.ok) throw new Error(next.error);
		return next.value;
	}

	async respond(req: ResponseRequest): Promise<string> {
		this.promptLog.push(req.prompt);
		this.signalLog.push(req.signal);
		const next = this.responseQueue.shift() ?? { ok: false, error: "no text response" };
		if (!next.ok) throw new Error(next.error);
		return next.value;
	}
}

function request(maxAttempts: number): StructuredRequest {
	return {
		cwd: "/repo",
		sandbox: "read-only",
		schemaName: "test_schema",
		schema: {
			type: "object",
			required: ["value"],
			properties: {
				value: { type: "integer" },
			},
		},
		prompt: "Return the value.",
		maxAttempts,
	};
}

function valueValidator(value: JsonValue): number {
	if (value !== null && typeof value === "object" && !Array.isArray(value)) {
		const inner = value["value"];
		if (typeof inner === "number" && Number.isInteger(inner)) {
			return inner;
		}
	}
	throw new Error("missing integer `value`");
}

describe("structured", () => {
	test("parses valid JSON response", async () => {
		const agent = MockAgent.responses([{ ok: true, value: '{"value": 7}' }]);

		const value = await runStructured(agent, request(1), valueValidator);

		expect(value).toBe(7);
	});

	test("retries parse and validation failures with the error", async () => {
		const agent = MockAgent.responses([
			{ ok: true, value: "not json" },
			{ ok: true, value: '{"value": 9}' },
		]);

		const value = await runStructured(agent, request(2), valueValidator);

		const prompts = agent.promptLog;
		expect(value).toBe(9);
		expect(prompts.length).toBe(2);
		expect(prompts[1]).toContain("failed to parse or validate");
		expect(prompts[1]).toContain("structured response did not contain");
		expect(prompts[1]).toContain("Try again with valid structured output only");
	});

	test("uses plan when supported", async () => {
		const agent = MockAgent.plans([{ ok: true, value: { value: 11 } }]);

		const value = await runStructured(agent, request(1), valueValidator);

		expect(value).toBe(11);
	});

	test("forwards cancellation to structured attempts", async () => {
		const controller = new AbortController();
		const agent = MockAgent.responses([{ ok: true, value: '{"value": 12}' }]);
		const req = request(1);
		req.signal = controller.signal;

		const value = await runStructured(agent, req, valueValidator);

		expect(value).toBe(12);
		expect(agent.signalLog).toEqual([controller.signal]);
	});

	test("exhausted error includes last error and raw excerpt", async () => {
		const agent = MockAgent.responses([{ ok: true, value: '{"wrong": true}' }]);

		expect.assertions(2);
		try {
			await runStructured(agent, request(1), valueValidator);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			expect(message).toContain("missing integer `value`");
			expect(message).toContain('{"wrong": true}');
		}
	});
});
