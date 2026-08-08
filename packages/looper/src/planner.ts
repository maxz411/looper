// Agent-agnostic structured planning: ask the agent (via its JSON-schema output)
// to turn a single prompt into a runnable graph. Backed by `Agent.plan`.

import type { Agent, JsonValue } from "./agent/types.ts";
import { asArray, asString, jsonGet } from "./agent/process.ts";
import { type AgentKind, type Blocker, newNode, type SandboxMode, Tree } from "./tree.ts";

/** Generate a tree from a freeform prompt using the agent's structured planner. */
export async function planTree(
	agent: Agent,
	prompt: string,
	cwd: string,
	sandbox: SandboxMode,
	agentKind: AgentKind,
): Promise<Tree> {
	if (!agent.supportsPlan()) {
		throw new Error(`the \`${agent.name}\` agent cannot generate plans; use --agent codex`);
	}

	let value: JsonValue;
	try {
		value = await agent.plan({
			cwd,
			sandbox,
			prompt: plannerPrompt(prompt),
			schema: plannerSchema(),
		});
	} catch (error) {
		throw new Error(`planning failed: ${error instanceof Error ? error.message : error}`);
	}
	const tree = treeFromPlan(value);
	tree.cwd = cwd;
	tree.sandbox = sandbox;
	tree.agent = agentKind;
	if (!tree.isAcyclic()) {
		throw new Error("the generated plan contains a dependency cycle");
	}
	return tree;
}

function plannerPrompt(userPrompt: string): string {
	return [
		"Plan a dependency-safe graph of prompts for coding agents working in this repository.",
		"Each node's prompt will be executed by a separate agent in this same repo.",
		"Use `blockers` to express ordering; nodes with no shared dependency may run in parallel.",
		"Prefer extracting shared contracts before parallel implementation, and include a final",
		"integration node when there is parallel work. Keep prompts direct and copy-pastable.",
		"Keep the graph compact (2 to 6 nodes). Do not emit prose outside the structured output.",
		"",
		"User request:",
		userPrompt.trim(),
	].join("\n");
}

/** Build a `Tree` from the planner's JSON output. */
function treeFromPlan(value: JsonValue): Tree {
	const nodesJson = asArray(jsonGet(value, "nodes"));
	if (nodesJson === undefined) {
		throw new Error("plan is missing `nodes`");
	}
	if (nodesJson.length === 0) {
		throw new Error("plan contains no nodes");
	}

	const tree = new Tree();
	tree.title = asString(jsonGet(value, "title"));

	for (const node of nodesJson) {
		const id = asString(jsonGet(node, "id"));
		if (id === undefined) {
			throw new Error("plan node is missing `id`");
		}
		const prompt = asString(jsonGet(node, "prompt"));
		if (prompt === undefined) {
			throw new Error("plan node is missing `prompt`");
		}
		const blockers: Blocker[] = (asArray(jsonGet(node, "blockers")) ?? [])
			.map((d) => asString(d))
			.filter((d): d is string => d !== undefined);
		tree.nodes.push({
			...newNode(id, blockers),
			title: asString(jsonGet(node, "title")),
			prompt,
		});
	}

	try {
		tree.validate();
	} catch (error) {
		throw new Error(`invalid planned tree: ${error instanceof Error ? error.message : error}`);
	}
	return tree;
}

/** JSON Schema constraining the planner output. */
function plannerSchema(): JsonValue {
	return {
		$schema: "https://json-schema.org/draft/2020-12/schema",
		type: "object",
		additionalProperties: false,
		required: ["title", "nodes"],
		properties: {
			title: { type: "string", minLength: 1, maxLength: 80 },
			nodes: {
				type: "array",
				minItems: 1,
				maxItems: 8,
				items: {
					type: "object",
					additionalProperties: false,
					required: ["id", "title", "prompt", "blockers"],
					properties: {
						id: { type: "string", pattern: "^[a-z0-9][a-z0-9-]{0,31}$" },
						title: { type: "string", minLength: 1, maxLength: 80 },
						prompt: { type: "string", minLength: 1, maxLength: 4000 },
						blockers: {
							type: "array",
							items: { type: "string", pattern: "^[a-z0-9][a-z0-9-]{0,31}$" },
						},
					},
				},
			},
		},
	};
}
