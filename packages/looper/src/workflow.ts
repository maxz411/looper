// The self-improving task loop: a set of tasks compiled into a linear blocker
// chain of `plan -> (exec + review)* -> final review`, all sharing one
// conversation so context carries forward (compaction handles growth).

import { parse as parseToml } from "smol-toml";

import {
	defaultEngagement,
	engagementFromWire,
	type EngagementStrategy,
} from "./engagement.ts";
import {
	type AgentKind,
	DEFAULT_AGENT,
	DEFAULT_CONTEXT_WINDOW,
	DEFAULT_CWD,
	DEFAULT_MAX_RETRIES,
	DEFAULT_SANDBOX,
	newNode,
	type Node,
	type NodeId,
	type ReviewPolicy,
	type SandboxMode,
	Tree,
} from "./tree.ts";

// Local copies of the enum wire values; tree.ts keeps its own lists private.
const SANDBOX_MODES: readonly SandboxMode[] = ["workspace-write", "read-only", "danger-full-access"];
const AGENT_KINDS: readonly AgentKind[] = ["codex", "cursor", "claude"];

/**
 * The `loop.toml` schema. Field defaults mirror [`Tree`] so a loop inherits the
 * same values a hand-written tree would.
 */
export class WorkflowSpec {
	title: string | undefined = undefined;
	cwd: string = DEFAULT_CWD;
	sandbox: SandboxMode = DEFAULT_SANDBOX;
	agent: AgentKind = DEFAULT_AGENT;
	contextWindow: number = DEFAULT_CONTEXT_WINDOW;
	engagement: EngagementStrategy = defaultEngagement();
	maxReviewRetries: number = DEFAULT_MAX_RETRIES;
	tasks: string[] = [];

	static fromToml(text: string): WorkflowSpec {
		let raw: Record<string, unknown>;
		try {
			raw = parseToml(text);
		} catch (error) {
			throw new Error(`invalid workflow TOML: ${error instanceof Error ? error.message : error}`);
		}
		const spec = workflowFromWire(raw);
		if (spec.tasks.length === 0) {
			throw new Error("a workflow needs at least one task");
		}
		return spec;
	}

	/** Compile the workflow into a runnable linear tree. */
	intoTree(): Tree {
		const tree = new Tree();
		tree.title = this.title;
		tree.cwd = this.cwd;
		tree.sandbox = this.sandbox;
		tree.contextWindow = this.contextWindow;
		tree.agent = this.agent;
		tree.worktrees = true;
		tree.nodes = [];

		const review: ReviewPolicy = {
			maxRetries: this.maxReviewRetries,
			instructions:
				"Confirm the task is fully and correctly completed and is consistent with the other tasks.",
		};

		// 1. The planning pass sees every task and plans with neighbors in mind.
		const planId: NodeId = "1";
		const plan: Node = newNode(planId, []);
		plan.title = "plan";
		plan.prompt = planPrompt(this.tasks);
		plan.engagement = structuredClone(this.engagement);
		tree.nodes.push(plan);

		// 2. Sequential exec+review nodes, each blocked by the previous.
		let previous = planId;
		this.tasks.forEach((task, index) => {
			const id = tree.nextId();
			const node: Node = newNode(id, [previous]);
			node.title = `task ${index + 1}`;
			node.prompt = `Complete task ${index + 1}:\n${task}`;
			node.engagement = structuredClone(this.engagement);
			node.review = structuredClone(review);
			tree.nodes.push(node);
			previous = id;
		});

		// 3. A final review over the whole sequence.
		const finalId = tree.nextId();
		const finalNode: Node = newNode(finalId, [previous]);
		finalNode.title = "final review";
		finalNode.prompt =
			"Review the entire sequence of completed tasks for overall correctness, consistency, and completeness. Fix any remaining issues.";
		finalNode.engagement = structuredClone(this.engagement);
		tree.nodes.push(finalNode);

		return tree;
	}
}

function planPrompt(tasks: string[]): string {
	let prompt =
		"You are about to complete the following tasks in order. Produce a short plan for each task that takes into account the previous and next tasks, so the work stays consistent. Then wait for each task to be requested individually.\n\nTasks:\n";
	tasks.forEach((task, index) => {
		prompt += `${index + 1}. ${task}\n`;
	});
	return prompt;
}

// --- wire (TOML) form --------------------------------------------------------

type WireTable = Record<string, unknown>;

function optionalString(table: WireTable, key: string): string | undefined {
	const value = table[key];
	if (value === undefined) return undefined;
	if (typeof value !== "string") {
		throw new Error(`invalid workflow TOML: \`${key}\` must be a string`);
	}
	return value;
}

function optionalNumber(table: WireTable, key: string): number | undefined {
	const value = table[key];
	if (value === undefined) return undefined;
	if (typeof value !== "number" || !Number.isFinite(value)) {
		throw new Error(`invalid workflow TOML: \`${key}\` must be a number`);
	}
	return value;
}

function enumValue<T extends string>(
	table: WireTable,
	key: string,
	allowed: readonly T[],
): T | undefined {
	const value = optionalString(table, key);
	if (value === undefined) return undefined;
	if (!allowed.includes(value as T)) {
		throw new Error(
			`invalid workflow TOML: \`${key}\` must be one of ${allowed.map((v) => `\`${v}\``).join(", ")}`,
		);
	}
	return value as T;
}

function workflowFromWire(raw: WireTable): WorkflowSpec {
	const spec = new WorkflowSpec();
	spec.title = optionalString(raw, "title");
	spec.cwd = optionalString(raw, "cwd") ?? DEFAULT_CWD;
	spec.sandbox = enumValue(raw, "sandbox", SANDBOX_MODES) ?? DEFAULT_SANDBOX;
	spec.agent = enumValue(raw, "agent", AGENT_KINDS) ?? DEFAULT_AGENT;
	spec.contextWindow = optionalNumber(raw, "context_window") ?? DEFAULT_CONTEXT_WINDOW;
	if (raw["engagement"] !== undefined) {
		spec.engagement = engagementFromWire(raw["engagement"]);
	}
	spec.maxReviewRetries = optionalNumber(raw, "max_review_retries") ?? DEFAULT_MAX_RETRIES;

	const tasks = raw["tasks"];
	if (tasks === undefined) {
		throw new Error("invalid workflow TOML: missing `tasks`");
	}
	if (!Array.isArray(tasks) || tasks.some((item) => typeof item !== "string")) {
		throw new Error("invalid workflow TOML: `tasks` must be an array of strings");
	}
	spec.tasks = tasks as string[];

	return spec;
}
