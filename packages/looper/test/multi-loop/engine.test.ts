import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type {
	Agent,
	AgentOutcome,
	AgentRequest,
	EventSink,
	JsonValue,
	PlanRequest,
	ResponseRequest,
} from "../../src/agent/types.ts";
import { emptyOutcome, respondViaEngage, UnsupportedPlanError } from "../../src/agent/types.ts";
import { MultiLoopEnginePlatform } from "../../src/multi-loop/engine.ts";
import { LoopQuestionService, LoopResumeRouter } from "../../src/multi-loop/questions.ts";
import { LoopStateStore } from "../../src/multi-loop/state.ts";
import { Engine, RunState, type Command, type RunEvent } from "../../src/run.ts";
import { newNode, Tree, type Node } from "../../src/tree.ts";
import { Channel } from "../../src/util/channel.ts";

const LOOP_ID = "123e4567-e89b-42d3-a456-426614174000";

class QuestionAgent implements Agent {
	readonly name = "question-fixture";
	supportsResume = () => true;
	supportsPlan = () => false;

	async engage(req: AgentRequest, _sink: EventSink): Promise<AgentOutcome> {
		if (req.prompt.includes("User answers to your input request:")) {
			return { ...emptyOutcome(), sessionId: "session-1", finalMessage: "answer applied" };
		}
		const id = (req.prompt.split("\n")[0] ?? "").trim();
		if (id === "1") {
			return {
				...emptyOutcome(),
				sessionId: "session-1",
				finalMessage: "Need a deployment target.",
				inputRequest: {
					requestId: "deploy-target",
					source: "native",
					questions: [
						{
							id: "target",
							prompt: "Where should this deploy?",
							options: [{ id: "staging", label: "Staging" }],
							multiple: false,
							allowFreeform: false,
						},
					],
				},
			};
		}
		return { ...emptyOutcome(), finalMessage: `${id} complete` };
	}

	async plan(_req: PlanRequest): Promise<JsonValue> {
		throw new UnsupportedPlanError();
	}

	async respond(req: ResponseRequest): Promise<string> {
		return respondViaEngage(this, req);
	}
}

describe("live engine question bridge", () => {
	test("persists a wait, resumes the exact node, and keeps normal reconcile scheduling", async () => {
		const root = await mkdtemp(join(tmpdir(), "looper-engine-platform-"));
		try {
			const tree = treeWith([
				node("1", []),
				node("2", []),
				node("3", ["1"]),
			]);
			const state = RunState.forTree(tree);
			const states = new LoopStateStore(root);
			const router = new LoopResumeRouter();
			const questions = new LoopQuestionService(states, router);
			const platform = new MultiLoopEnginePlatform(
				LOOP_ID,
				states,
				questions,
				router,
				() => {},
			);
			const events: RunEvent[] = [];
			const commands = new Channel<Command>();
			const engine = new Engine(
				tree,
				"codex",
				undefined,
				new Map(),
				(event) => events.push(event),
				state,
				undefined,
				platform,
				"run-1",
			);
			engine.agents.set("codex", new QuestionAgent());
			await platform.begin({
				runId: "run-1",
				tree,
				state,
				admitResume: (command) => engine.admitResume(command),
			});
			const drive = engine.drive(commands, true);

			let durable = await states.read(LOOP_ID);
			for (let attempt = 0; attempt < 200 && durable?.messages[0]?.state !== "open"; attempt += 1) {
				await Bun.sleep(2);
				durable = await states.read(LOOP_ID);
			}
			const message = durable?.messages[0];
			expect(message?.state).toBe("open");
			for (let attempt = 0; attempt < 200 && durable?.runtime.progress.completed !== 1; attempt += 1) {
				await Bun.sleep(2);
				durable = await states.read(LOOP_ID);
			}
			expect(durable?.runtime.progress).toMatchObject({ waiting: 1, completed: 1 });
			expect(
				events.some(
					(event) =>
						event.kind === "transcript" && event.event.kind === "input-request",
				),
			).toBe(true);
			if (message === undefined) throw new Error("question was not persisted");

			const submitted = await questions.submitAnswer({
				loopId: LOOP_ID,
				messageId: message.id,
				expectedMessageRevision: message.revision,
				answer: {
					submissionId: "submission-1",
					submittedAt: new Date().toISOString(),
					responses: [{ questionId: "target", text: "", optionIds: ["staging"] }],
				},
			});
			expect(submitted.dispatched).toBe(true);
			await platform.resync();
			await drive;
			await platform.end({ runId: "run-1", tree, state });

			expect(state.statusOf("1")).toBe("completed");
			expect(state.statusOf("2")).toBe("completed");
			expect(state.statusOf("3")).toBe("completed");
			durable = await states.read(LOOP_ID);
			expect(durable?.messages[0]?.state).toBe("answered");
			expect(durable?.runtime.phase).toBe("completed");
			expect(durable?.runtime.progress.completed).toBe(3);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});
});

function node(id: string, blockers: string[]): Node {
	const value = newNode(id, blockers);
	value.prompt = id;
	return value;
}

function treeWith(nodes: Node[]): Tree {
	const tree = new Tree();
	tree.worktrees = false;
	tree.nodes = nodes;
	return tree;
}
