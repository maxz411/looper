// The engine: one global reconcile. Whenever a node finishes, recompute which
// pending nodes now have all their blockers completed and start them. That is the
// entire scheduler — `ready()` then `start`.

import { mkdir, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

import { compact, type CompactRequest } from "./agent/compact.ts";
import { buildAgent } from "./agent/index.ts";
import { truncateChars } from "./agent/process.ts";
import type {
	Agent,
	AgentEvent,
	AgentOutcome,
	AgentRequest,
	Conversation,
	JsonValue,
	PlanRequest,
	ResponseRequest,
	SessionId,
	TokenUsage,
} from "./agent/types.ts";
import { contextPct, emptyOutcome } from "./agent/types.ts";
import { atomicWriteText } from "./multi-loop/persistence.ts";
import type {
	AgentInputRequestEvent,
} from "./multi-loop/contracts.ts";
import type { ResumeDispatch } from "./multi-loop/questions.ts";
import { decideEngagement, type Upstream } from "./engagement.ts";
import {
	AGENT_KINDS,
	Tree,
	variableRefName,
	variableTypeAccepts,
	type AgentKind,
	type Node,
	type NodeId,
	type ReviewPolicy,
	type SandboxMode,
	type Variable,
	type VariableType,
} from "./tree.ts";
import { Channel } from "./util/channel.ts";
import {
	WorktreeManager,
	type MergeReport,
	type Worktree,
} from "./worktree.ts";

type RunId = string;

const runIdFromNumber = (number: number): RunId => `run-${number}`;

interface NodePlan {
	text: string;
	relativePath: string;
}

/** Lifecycle of a single node within a run. */
export type NodeStatus = "pending" | "running" | "completed" | "failed";

/** Lifecycle of a computed workflow variable. */
export type VariableStatus = "pending" | "evaluating" | "ready" | "failed";

/** Last known value for a workflow variable. */
export interface VariableEvaluation {
	status: VariableStatus;
	value?: JsonValue;
	error?: string;
	inputFingerprint?: string;
}

export const pendingEvaluation = (): VariableEvaluation => ({ status: "pending" });
export const evaluatingEvaluation = (): VariableEvaluation => ({ status: "evaluating" });

const readyEvaluation = (value: JsonValue): VariableEvaluation => ({ status: "ready", value });
const failedEvaluation = (error: string): VariableEvaluation => ({ status: "failed", error });

/**
 * A fresh `name -> pending` map for a tree's declared variables. The single
 * home for "seed variable evaluations from scratch", shared by the runner and
 * the TUI's run view.
 */
export function pendingVariableMap(tree: Tree): Map<string, VariableEvaluation> {
	return new Map(tree.variables.map((variable) => [variable.name, pendingEvaluation()]));
}

function evaluationIsReadyFor(evaluation: VariableEvaluation, fingerprint: string): boolean {
	return evaluation.status === "ready" && evaluation.inputFingerprint === fingerprint;
}

/** Transient node phase metadata for richer visualization. */
export type NodePhase =
	| "planning"
	| "planned"
	| "plan-failed"
	| "preparing"
	| "merging"
	| "running"
	| "committing";

export function phaseLabel(phase: NodePhase): string {
	switch (phase) {
		case "planning":
			return "plan";
		case "planned":
			return "planned";
		case "plan-failed":
			return "plan failed";
		case "preparing":
			return "prep";
		case "merging":
			return "merge";
		case "running":
			return "run";
		case "committing":
			return "commit";
	}
}

/** Mutable run state, kept separate from the immutable `Tree` so a run can resume. */
export class RunState {
	status = new Map<NodeId, NodeStatus>();
	output = new Map<NodeId, string>();
	session = new Map<NodeId, SessionId>();
	branch = new Map<NodeId, string>();
	gotoVisits = new Map<NodeId, number>();
	variables = new Map<string, VariableEvaluation>();
	/** Transient runtime metrics; deliberately excluded from sidecar persistence. */
	usage = new Map<NodeId, TokenUsage>();

	static forTree(tree: Tree): RunState {
		const state = new RunState();
		for (const node of tree.nodes) {
			state.status.set(node.id, "pending");
		}
		resetVariableState(tree, state);
		return state;
	}

	statusOf(id: NodeId): NodeStatus {
		return this.status.get(id) ?? "pending";
	}

	anyRunning(): boolean {
		for (const status of this.status.values()) {
			if (status === "running") return true;
		}
		return false;
	}

	resetNodeForRerun(id: NodeId): void {
		this.status.set(id, "pending");
		this.output.delete(id);
		this.session.delete(id);
		this.branch.delete(id);
		this.usage.delete(id);
	}

	record(id: NodeId, result: NodeResult): void {
		const { outcome, branch } = result;
		this.status.set(id, outcome.failed ? "failed" : "completed");
		this.output.set(id, outcome.finalMessage);
		if (outcome.sessionId !== undefined) this.session.set(id, outcome.sessionId);
		if (outcome.usage !== undefined) this.usage.set(id, outcome.usage);
		if (branch !== undefined) this.branch.set(id, branch);
	}

	/** On resume, treat anything left `running` as `pending` so it restarts. */
	resetRunning(): void {
		for (const [id, status] of this.status) {
			if (status === "running") this.status.set(id, "pending");
		}
		for (const [name, evaluation] of this.variables) {
			if (evaluation.status === "evaluating") this.variables.set(name, pendingEvaluation());
		}
	}

	/** Stable sidecar wire form using snake_case keys. */
	toJson(): string {
		const variables: Record<string, unknown> = {};
		for (const [name, evaluation] of this.variables) {
			const wire: Record<string, unknown> = { status: evaluation.status };
			if (evaluation.value !== undefined) wire["value"] = evaluation.value;
			if (evaluation.error !== undefined) wire["error"] = evaluation.error;
			if (evaluation.inputFingerprint !== undefined) {
				wire["input_fingerprint"] = evaluation.inputFingerprint;
			}
			variables[name] = wire;
		}
		return JSON.stringify(
			{
				status: Object.fromEntries(this.status),
				output: Object.fromEntries(this.output),
				session: Object.fromEntries(this.session),
				branch: Object.fromEntries(this.branch),
				goto_visits: Object.fromEntries(this.gotoVisits),
				variables,
			},
			null,
			2,
		);
	}

	static fromJson(text: string): RunState {
		const raw = JSON.parse(text) as Record<string, unknown>;
		const state = new RunState();
		const table = (key: string): Record<string, unknown> =>
			(raw[key] as Record<string, unknown> | undefined) ?? {};
		for (const [id, status] of Object.entries(table("status"))) {
			state.status.set(id, status as NodeStatus);
		}
		for (const [id, output] of Object.entries(table("output"))) {
			state.output.set(id, String(output));
		}
		for (const [id, session] of Object.entries(table("session"))) {
			state.session.set(id, String(session));
		}
		for (const [id, branch] of Object.entries(table("branch"))) {
			state.branch.set(id, String(branch));
		}
		for (const [id, visits] of Object.entries(table("goto_visits"))) {
			state.gotoVisits.set(id, Number(visits));
		}
		for (const [name, wire] of Object.entries(table("variables"))) {
			const entry = wire as Record<string, unknown>;
			const evaluation: VariableEvaluation = {
				status: (entry["status"] as VariableStatus | undefined) ?? "pending",
			};
			if (entry["value"] !== undefined) evaluation.value = entry["value"] as JsonValue;
			if (entry["error"] !== undefined) evaluation.error = String(entry["error"]);
			if (entry["input_fingerprint"] !== undefined) {
				evaluation.inputFingerprint = String(entry["input_fingerprint"]);
			}
			state.variables.set(name, evaluation);
		}
		return state;
	}

	async save(path: string): Promise<void> {
		await atomicWriteText(path, this.toJson());
	}

	static async load(path: string): Promise<RunState> {
		const state = RunState.fromJson(await readFile(path, "utf8"));
		state.resetRunning();
		return state;
	}
}

/** The sidecar path for a tree file's run state. */
export function statePathFor(treePath: string): string {
	return treePath.replace(/\.[^./\\]*$/, "") + ".run.json";
}

/** Events streamed to the TUI / headless logger. */
export type RunEvent =
	| { kind: "plan-started"; id: NodeId }
	| { kind: "plan-finished"; id: NodeId }
	| { kind: "plan-failed"; id: NodeId }
	| { kind: "started"; id: NodeId }
	| { kind: "reset"; id: NodeId }
	| { kind: "phase"; id: NodeId; phase: NodePhase }
	| { kind: "worktree"; id: NodeId; branch: string }
	| { kind: "merge"; id: NodeId; report: MergeReport }
	| { kind: "transcript"; id: NodeId; event: AgentEvent }
	| { kind: "finished"; id: NodeId; status: NodeStatus }
	| { kind: "variable-started"; name: string }
	| { kind: "variable-finished"; name: string; result: VariableEvaluation }
	| { kind: "notice"; text: string }
	/** The run was interrupted and partial work was committed; awaiting restore/keep. */
	| { kind: "paused" }
	| { kind: "idle" };

export type RunEventSink = (event: RunEvent) => void;

/** Commands from the TUI into a live run. */
export type Command =
	| { kind: "retry"; id: NodeId }
	/** Start the selected node immediately, even when its blockers are not complete. */
	| { kind: "start-node"; id: NodeId }
	/** Operator guidance for a running node, applied as a follow-up turn. */
	| { kind: "steer"; id: NodeId; message: string }
	/** Replace the scheduler's graph with the current editor tree. */
	| { kind: "update-tree"; tree: Tree }
	/** Stop scheduling, commit partial work, and wait for restore/keep. */
	| { kind: "pause" }
	/** Merge completed run branches back into the base branch after the user keeps changes. */
	| { kind: "integrate" }
	| { kind: "quit" };

/**
 * Optional durable multi-loop edge. The engine remains the only scheduler;
 * these hooks mirror lifecycle facts and route an admitted answer back to the
 * exact task that is already waiting inside this engine.
 */
export interface EnginePlatform {
	begin(input: {
		runId: string;
		tree: Tree;
		state: RunState;
		admitResume: (command: ResumeDispatch) => Promise<void>;
	}): Promise<void>;
	nodeStarted(input: {
		runId: string;
		id: NodeId;
		agent: AgentKind;
		tree: Tree;
		state: RunState;
	}): void;
	nodeWaiting(input: {
		runId: string;
		id: NodeId;
		agent: AgentKind;
		tree: Tree;
		state: RunState;
		outcome: AgentOutcome;
	}): Promise<AgentInputRequestEvent>;
	nodeFinished(input: {
		runId: string;
		id: NodeId;
		tree: Tree;
		state: RunState;
	}): void;
	end(input: { runId: string; tree: Tree; state: RunState }): Promise<void>;
}

/** Plan every node sequentially, then run to completion without a TUI. */
export async function runHeadlessPlanned(
	tree: Tree,
	defaultAgent: AgentKind,
	state: RunState,
	sidecar: string | undefined,
): Promise<void> {
	const commands = new Channel<Command>();
	await runPlanned(tree, defaultAgent, state, printEvent, commands, true, sidecar);
}

function printEvent(event: RunEvent): void {
	switch (event.kind) {
		case "plan-started":
			console.log(`[${event.id}] planning`);
			break;
		case "plan-finished":
			console.log(`[${event.id}] plan written`);
			break;
		case "plan-failed":
			console.error(`[${event.id}] plan failed`);
			break;
		case "started":
			console.log(`[${event.id}] started`);
			break;
		case "reset":
			console.log(`[${event.id}] reset`);
			break;
		case "phase":
			console.log(`[${event.id}] ${phaseLabel(event.phase)}`);
			break;
		case "worktree":
			console.log(`[${event.id}] ⎇ ${event.branch}`);
			break;
		case "merge":
			if (event.report.clean) {
				console.log(`[${event.id}] merged ${event.report.branch} (clean)`);
			} else {
				console.log(
					`[${event.id}] merged ${event.report.branch} (${event.report.conflicts.length} conflicts, resolving)`,
				);
			}
			break;
		case "transcript": {
			const inner = event.event;
			switch (inner.kind) {
				case "assistant":
					console.log(`[${event.id}] ${inner.text}`);
					break;
				case "activity":
					console.log(`[${event.id}] · ${inner.text}`);
					break;
				case "error":
					console.error(`[${event.id}] error: ${inner.text}`);
					break;
				case "session-started":
					console.log(`[${event.id}] session ${inner.sessionId}`);
					break;
				case "system":
					console.log(`[${event.id}] ${inner.text}`);
					break;
				case "todos": {
					const done = inner.todos.filter((t) => t.completed).length;
					console.log(`[${event.id}] plan ${done}/${inner.todos.length} done`);
					break;
				}
				case "input-request":
					console.log(`[${event.id}] input required (${inner.request.questions.length})`);
					break;
			}
			break;
		}
		case "finished":
			console.log(`[${event.id}] ${event.status}`);
			break;
		case "variable-started":
			console.log(`[%${event.name}] evaluating`);
			break;
		case "variable-finished": {
			const result = event.result;
			switch (result.status) {
				case "ready":
					console.log(`[%${event.name}] = ${compactJson(result.value ?? null)}`);
					break;
				case "failed":
					console.error(`[%${event.name}] error: ${result.error ?? "variable evaluation failed"}`);
					break;
				case "pending":
					console.log(`[%${event.name}] pending`);
					break;
				case "evaluating":
					console.log(`[%${event.name}] evaluating`);
					break;
			}
			break;
		}
		case "notice":
			console.log(`-- ${event.text} --`);
			break;
		case "paused":
			console.log("-- paused --");
			break;
		case "idle":
			console.log("-- idle --");
			break;
	}
}

/** Pending nodes whose every blocker has completed. The whole scheduler. */
export function ready(tree: Tree, state: RunState): NodeId[] {
	return tree.nodes
		.filter(
			(node) =>
				state.statusOf(node.id) === "pending" &&
				tree.effectiveBlockers(node).every((b) => state.statusOf(b) === "completed"),
		)
		.map((node) => node.id);
}

type ScheduleOutcome = "started" | "waiting" | "idle";

type EngineMsg =
	| { kind: "done"; id: NodeId; token: number; result: NodeResult }
	| {
			kind: "waiting";
			id: NodeId;
			token: number;
			agent: AgentKind;
			outcome: AgentOutcome;
			resolve: () => void;
			reject: (error: unknown) => void;
	  }
	| {
			kind: "resume";
			command: ResumeDispatch;
			resolve: () => void;
			reject: (error: unknown) => void;
	  }
	| { kind: "command"; command: Command };

interface TaskHandle {
	token: number;
	controller: AbortController;
	answers: Channel<ResumeDispatch>;
	waiting: boolean;
}

/**
 * The running engine: the fixed run context plus the mutable run state. Every
 * scheduling decision is a method here, so the one global reconcile reads as a
 * single object instead of a web of hand-threaded arguments.
 */
export class Engine {
	tree: Tree;
	readonly defaultAgent: AgentKind;
	readonly manager: WorktreeManager | undefined;
	readonly plans: Map<NodeId, NodePlan>;
	readonly events: RunEventSink;
	readonly sidecar: string | undefined;
	readonly platform: EnginePlatform | undefined;
	readonly runId: string;
	state: RunState;
	agents = new Map<AgentKind, Agent>();
	private handles = new Map<NodeId, TaskHandle>();
	/** Per-running-node queues carrying operator steering messages to the task. */
	private steerTxs = new Map<NodeId, Channel<string>>();
	private integrated = false;
	private inbox = new Channel<EngineMsg>();
	private nextToken = 1;
	private driven = false;

	constructor(
		tree: Tree,
		defaultAgent: AgentKind,
		manager: WorktreeManager | undefined,
		plans: Map<NodeId, NodePlan>,
		events: RunEventSink,
		state: RunState,
		sidecar: string | undefined,
		platform?: EnginePlatform,
		runId = "run-unknown",
	) {
		syncVariableState(tree, state);
		this.tree = tree;
		this.defaultAgent = defaultAgent;
		this.manager = manager;
		this.plans = plans;
		this.events = events;
		this.state = state;
		this.sidecar = sidecar;
		this.platform = platform;
		this.runId = runId;
	}

	/** Admit one exact durable answer through the engine's central inbox. */
	admitResume(command: ResumeDispatch): Promise<void> {
		return new Promise((resolve, reject) => {
			if (!this.inbox.send({ kind: "resume", command, resolve, reject })) {
				reject(new Error("loop engine is no longer accepting answers"));
			}
		});
	}

	private async save(): Promise<void> {
		if (this.sidecar !== undefined) {
			try {
				await this.state.save(this.sidecar);
			} catch (error) {
				this.events({
					kind: "notice",
					text: `run state persistence failed: ${message(error)}`,
				});
			}
		}
	}

	private agentFor(kind: AgentKind): Agent {
		let agent = this.agents.get(kind);
		if (agent === undefined) {
			agent = buildAgent(kind, this.tree.agentConfigs);
			this.agents.set(kind, agent);
		}
		return agent;
	}

	private abortHandle(id: NodeId): void {
		const handle = this.handles.get(id);
		if (handle !== undefined) {
			handle.controller.abort();
			handle.answers.close();
			this.handles.delete(id);
		}
	}

	private abortAllHandles(): void {
		for (const handle of this.handles.values()) {
			handle.controller.abort();
			handle.answers.close();
		}
		this.handles.clear();
	}

	/**
	 * Drive the tree to completion. With `exitWhenIdle` the loop returns once
	 * nothing is running (headless); otherwise it stays alive for retries until
	 * `quit` arrives (the TUI).
	 */
	async drive(commands: Channel<Command>, exitWhenIdle: boolean): Promise<void> {
		if (this.driven) throw new Error("Engine.drive called more than once");
		this.driven = true;

		// Pump the command channel into the engine inbox so done-messages and
		// commands are consumed by one centralized loop.
		void (async () => {
			for (;;) {
				const command = await commands.receive();
				if (command === undefined) return;
				this.inbox.send({ kind: "command", command });
			}
		})();

		const outcome = await this.reconcile(false);
		if (this.reportSchedulerStop(outcome) && exitWhenIdle) return;

		for (;;) {
			const msg = await this.inbox.receive();
			if (msg === undefined) return;
			if (msg.kind === "waiting") {
				const handle = this.handles.get(msg.id);
				if (handle?.token !== msg.token) {
					msg.reject(new Error(`node ${msg.id} is no longer the active task`));
					continue;
				}
				const platform = this.platform;
				if (platform === undefined) {
					msg.reject(new Error("this run has no durable question workspace"));
					continue;
				}
				try {
					const event = await platform.nodeWaiting({
						runId: this.runId,
						id: msg.id,
						agent: msg.agent,
						tree: this.tree,
						state: this.state,
						outcome: msg.outcome,
					});
					handle.waiting = true;
					this.events({ kind: "transcript", id: msg.id, event });
					msg.resolve();
				} catch (error) {
					msg.reject(error);
				}
				continue;
			}
			if (msg.kind === "resume") {
				const command = msg.command;
				const handle = this.handles.get(command.nodeId);
				if (command.runId !== this.runId) {
					msg.reject(new Error(`answer belongs to run ${command.runId}, not ${this.runId}`));
					continue;
				}
				if (handle === undefined || !handle.waiting) {
					msg.reject(new Error(`node ${command.nodeId} is not waiting for input`));
					continue;
				}
				if (!handle.answers.send(command)) {
					msg.reject(new Error(`node ${command.nodeId} no longer accepts input`));
					continue;
				}
				handle.waiting = false;
				this.events({
					kind: "transcript",
					id: command.nodeId,
					event: { kind: "system", text: "answer received; resuming" },
				});
				msg.resolve();
				continue;
			}
			if (msg.kind === "done") {
				// A stale token means the node was reset/aborted after this task
				// started; its result no longer applies.
				if (this.handles.get(msg.id)?.token !== msg.token) continue;
				this.handles.delete(msg.id);
				this.steerTxs.delete(msg.id);
				const failed = msg.result.outcome.failed;
				this.state.record(msg.id, msg.result);
				this.platform?.nodeFinished({
					runId: this.runId,
					id: msg.id,
					tree: this.tree,
					state: this.state,
				});
				await this.save();
				this.events({ kind: "finished", id: msg.id, status: failed ? "failed" : "completed" });
				const outcome = await this.reconcile(true);
				if (!this.state.anyRunning() && this.reportSchedulerStop(outcome) && exitWhenIdle) {
					return;
				}
				continue;
			}

			const command = msg.command;
			switch (command.kind) {
				case "quit":
					this.abortAllHandles();
					return;
				case "pause":
					await this.pause();
					break;
				case "integrate":
					await this.integrate(true);
					break;
				case "retry": {
					const status = this.state.statusOf(command.id);
					if (status === "failed" || status === "completed") {
						this.state.resetNodeForRerun(command.id);
						this.state.gotoVisits.delete(command.id);
						resetVariableState(this.tree, this.state);
						this.integrated = false;
						// Retry never honors exitWhenIdle: it only originates
						// from the TUI, which keeps the loop alive.
						const outcome = await this.reconcile(false);
						if (!this.state.anyRunning()) this.reportSchedulerStop(outcome);
					}
					break;
				}
				case "start-node":
					await this.startNodeNow(command.id);
					break;
				case "steer":
					this.steer(command.id, command.message);
					break;
				case "update-tree":
					await this.updateTree(command.tree);
					break;
			}
		}
	}

	/**
	 * Adopt a validated editor tree while a run is alive. Existing node state is
	 * preserved by id; new nodes start pending, and removed nodes are dropped from
	 * runtime maps after any in-flight task is aborted.
	 */
	private async updateTree(tree: Tree): Promise<void> {
		try {
			tree.validate();
		} catch (error) {
			this.events({
				kind: "notice",
				text: `live tree update rejected: invalid graph: ${message(error)}`,
			});
			return;
		}

		const nextIds = new Set(tree.nodes.map((node) => node.id));
		for (const node of this.tree.nodes) {
			if (!nextIds.has(node.id)) {
				this.abortHandle(node.id);
				this.steerTxs.delete(node.id);
			}
		}

		for (const kind of AGENT_KINDS) {
			if (JSON.stringify(this.tree.agentConfigs[kind]) !== JSON.stringify(tree.agentConfigs[kind])) {
				// Running tasks retain their already-created agent. Future tasks must
				// observe live model, effort, fallback, and Fast-mode changes.
				this.agents.delete(kind);
			}
		}

		syncStateToTree(tree, this.state);
		this.tree = tree;
		this.integrated = false;
		await this.save();
		this.events({ kind: "notice", text: "live tree updated" });

		const outcome = await this.reconcile(true);
		if (!this.state.anyRunning()) this.reportSchedulerStop(outcome);
	}

	/**
	 * Reconsider the whole graph after every completion or graph edit. Derived
	 * variables refresh before control nodes branch; initial and retry passes
	 * only refresh when a control node is waiting on a pending variable.
	 */
	private async reconcile(refreshVariables: boolean): Promise<ScheduleOutcome> {
		if (refreshVariables) {
			await this.evaluateVariables();
		}
		let outcome = this.scheduleReadyNodes();
		if (!refreshVariables && outcome === "waiting") {
			await this.evaluateVariables();
			outcome = this.scheduleReadyNodes();
		}
		if (!this.state.anyRunning()) await this.integrate(false);
		await this.save();
		return outcome;
	}

	/**
	 * Forward operator guidance to a running node's task, queued for its next
	 * turn. A node that is no longer running (channel gone) is a no-op with a notice.
	 */
	private steer(id: NodeId, steerMessage: string): void {
		const tx = this.steerTxs.get(id);
		if (tx !== undefined && tx.send(steerMessage)) {
			this.events({
				kind: "transcript",
				id,
				event: { kind: "system", text: `steer queued: ${steerMessage}` },
			});
		} else {
			this.events({ kind: "notice", text: `node \`${id}\` is not running; steering ignored` });
		}
	}

	/**
	 * Announce why the scheduler stopped. Returns whether it is idle/blocked (so
	 * a headless run may exit); `started` keeps the run going.
	 */
	private reportSchedulerStop(outcome: ScheduleOutcome): boolean {
		switch (outcome) {
			case "started":
				return false;
			case "idle":
				this.events({ kind: "idle" });
				return true;
			case "waiting":
				this.events({
					kind: "notice",
					text: "scheduler waiting for variable values after recompute",
				});
				this.events({ kind: "idle" });
				return true;
		}
	}

	/**
	 * Find every ready node and start it: advance control nodes until the graph
	 * stops changing, then start all ready prompt nodes. The whole scheduler.
	 */
	private scheduleReadyNodes(): ScheduleOutcome {
		for (;;) {
			if (this.runReadyControlNodes()) {
				continue;
			}
			if (this.startReadyPromptNodes() > 0) {
				return "started";
			}
			return ready(this.tree, this.state).length === 0 ? "idle" : "waiting";
		}
	}

	/**
	 * Advance the first ready control node, returning whether one advanced so the
	 * caller recomputes readiness from scratch.
	 */
	private runReadyControlNodes(): boolean {
		for (const id of ready(this.tree, this.state)) {
			if (this.state.statusOf(id) !== "pending") continue;
			const step = this.advanceControlNode(id);
			if (step === undefined) continue;
			if (step === "advanced") return true;
		}
		return false;
	}

	/** Advance one control node without applying blocker readiness. */
	private advanceControlNode(id: NodeId): ControlStep | undefined {
		const node = this.tree.get(id);
		if (node === undefined || node.blockType === "prompt") return undefined;
		const abort = (resetId: NodeId) => this.abortHandle(resetId);
		switch (node.blockType) {
			case "goto":
				runGoto(this.tree, this.state, id, this.events, abort);
				return "advanced";
			case "if":
				return runIf(this.tree, this.state, id, this.events, abort);
			case "switch":
				return runSwitch(this.tree, this.state, id, this.events, abort);
		}
	}

	/** Start every ready prompt node concurrently. Returns how many started. */
	private startReadyPromptNodes(): number {
		let started = 0;
		for (const id of ready(this.tree, this.state)) {
			if (this.state.statusOf(id) !== "pending") continue;
			if (this.tree.get(id)?.blockType !== "prompt") continue;
			this.start(id);
			started += 1;
		}
		return started;
	}

	/**
	 * Start one operator-selected node from its current graph position. Prompt
	 * nodes bypass blocker readiness; control nodes evaluate against the current
	 * snapshot and advance once. Completion returns to the normal scheduler.
	 */
	private async startNodeNow(id: NodeId): Promise<void> {
		const node = this.tree.get(id);
		if (node === undefined) {
			this.events({ kind: "notice", text: `cannot start unknown node \`${id}\`` });
			return;
		}
		if (this.state.statusOf(id) === "running") {
			this.events({ kind: "notice", text: `node \`${id}\` is already running` });
			return;
		}

		this.state.resetNodeForRerun(id);
		this.state.gotoVisits.delete(id);
		resetVariableState(this.tree, this.state);
		this.integrated = false;
		this.events({ kind: "reset", id });

		if (node.blockType === "prompt") {
			this.events({ kind: "notice", text: `starting node \`${id}\` from current position` });
			this.start(id);
			await this.save();
			return;
		}

		if (node.blockType === "if" || node.blockType === "switch") {
			await this.evaluateVariables();
		}
		const step = this.advanceControlNode(id);
		if (step === "waiting") {
			this.events({ kind: "notice", text: `node \`${id}\` is waiting for variable values` });
		}
		const outcome = await this.reconcile(false);
		if (!this.state.anyRunning()) this.reportSchedulerStop(outcome);
	}

	/** Mark a node running, decide its engagement from completed blockers, and spawn it. */
	private start(id: NodeId): void {
		const tree = this.tree;
		const node = tree.get(id);
		if (node === undefined) return;
		const kind = node.agent ?? this.defaultAgent;
		const agent = this.agentFor(kind);

		// The prompt head (node prompt + tree outline) is fixed; the upstream
		// injection is kept raw here and compacted later in the task, where the
		// agent and the resolved cwd are available.
		const upstreamIds = tree.effectiveBlockers(node);
		const head = composeHead(node, tree.promptOutline(), this.plans.get(node.id));
		let conversation: Conversation;
		let injectBlocks: InjectionBlock[];
		{
			const upstream = buildUpstream(tree, this.state, upstreamIds, tree.contextWindow);
			const engagement = decideEngagement(node.engagement, upstream, agent.supportsResume());
			if (engagement.kind === "new") {
				conversation = { kind: "new" };
				injectBlocks =
					engagement.inject !== undefined && engagement.inject.trim() !== ""
						? buildInjectionBlocks(tree, this.state, upstreamIds)
						: [];
			} else {
				conversation = { kind: "resume", sessionId: engagement.sessionId };
				injectBlocks = [];
			}
		}

		// Worktrees are based off the completed blockers' branches.
		const baseBranches: string[] = [];
		for (const blocker of upstreamIds) {
			const branch = this.state.branch.get(blocker);
			if (branch !== undefined) baseBranches.push(branch);
		}

		this.state.status.set(id, "running");
		this.events({ kind: "started", id });
		this.platform?.nodeStarted({
			runId: this.runId,
			id,
			agent: kind,
			tree: this.tree,
			state: this.state,
		});

		const task: TaskInput = {
			id,
			review: node.review,
			sandbox: tree.sandbox,
			fallbackCwd: tree.cwd,
			conversation,
			head,
			injectBlocks,
			injectBudget: tree.injectBudget,
			baseBranches,
		};

		// A fresh steering queue for this run of the node; the sender stays here
		// so commands can reach the task, the receiver moves into it.
		const steerRx = new Channel<string>();
		this.steerTxs.set(id, steerRx);

		const token = this.nextToken++;
		const controller = new AbortController();
		const answers = new Channel<ResumeDispatch>();
		this.handles.set(id, { token, controller, answers, waiting: false });
		const persistWaiting = (outcome: AgentOutcome) =>
			new Promise<void>((resolve, reject) => {
				this.inbox.send({ kind: "waiting", id, token, agent: kind, outcome, resolve, reject });
			});
		void runNode(
			agent,
			this.manager,
			task,
			steerRx,
			answers,
			this.platform === undefined ? undefined : persistWaiting,
			this.events,
			controller.signal,
		).then(
			(result) => {
				this.inbox.send({ kind: "done", id, token, result });
			},
		);
	}

	/** Merge completed sink branches once the workflow reaches a terminal state. */
	async integrate(partial: boolean): Promise<void> {
		const manager = this.manager;
		if (manager === undefined) return;
		if (this.integrated) return;
		if (!partial) {
			const allDone = this.tree.nodes.every((n) => this.state.statusOf(n.id) === "completed");
			if (this.tree.nodes.length > 0 && !allDone) {
				return; // leave branches alone if the run did not fully succeed
			}
		} else {
			try {
				const committed = await manager.commitDirtyWorktrees();
				for (const [id, branch] of committed) {
					this.state.branch.set(id, branch);
				}
				await this.save();
			} catch {
				// Best effort: a later integration attempt can retry dirty worktrees.
			}
			if (this.state.branch.size === 0) {
				this.events({ kind: "notice", text: "nothing to integrate" });
				return;
			}
		}
		this.integrated = true;

		const branches = partial
			? branchMergeOrder(this.tree, this.state.branch)
			: sinkBranchMergeOrder(this.tree, this.state.branch);
		for (const [nodeId, branch] of branches) {
			try {
				const report = await manager.mergeToBase(branch);
				this.events({
					kind: "notice",
					text: report.clean
						? `integrated ${branch} (${nodeId}) into ${manager.baseBranch()}`
						: `${branch} (${nodeId}): ${report.conflicts.length} conflicts merging to base`,
				});
			} catch (error) {
				this.events({ kind: "notice", text: `integrate failed: ${message(error)}` });
			}
		}
		try {
			await manager.removeRunWorktrees();
		} catch {
			// Best effort: failed cleanup should not invalidate a completed integration.
		}
	}

	/** Interrupt the run: stop in-flight nodes and commit any dirty worktrees. */
	private async pause(): Promise<void> {
		this.abortAllHandles();
		this.steerTxs.clear();
		this.state.resetRunning();
		if (this.manager !== undefined) {
			try {
				const committed = await this.manager.commitDirtyWorktrees();
				for (const [id, branch] of committed) {
					this.state.branch.set(id, branch);
				}
			} catch (error) {
				this.events({ kind: "notice", text: `partial commit failed: ${message(error)}` });
			}
		}
		await this.save();
		this.events({ kind: "paused" });
	}

	/**
	 * Re-derive every workflow variable from the latest completion snapshot, skipping any
	 * whose inputs are unchanged (fingerprint match).
	 */
	async evaluateVariables(): Promise<void> {
		syncVariableState(this.tree, this.state);

		const tree = this.tree;
		const kind = this.defaultAgent;
		for (const variable of tree.variables) {
			const inputs = variableInputs(tree, this.state, variable);
			const current = this.state.variables.get(variable.name);
			if (current !== undefined && evaluationIsReadyFor(current, inputs.fingerprint)) {
				this.events({ kind: "variable-finished", name: variable.name, result: current });
				continue;
			}

			this.state.variables.set(variable.name, evaluatingEvaluation());
			this.events({ kind: "variable-started", name: variable.name });

			const agent = this.agentFor(kind);
			const result = await evaluateVariable(agent, tree, variable, inputs);

			this.state.variables.set(variable.name, result);
			this.events({ kind: "variable-finished", name: variable.name, result });
		}
	}
}

type AbortNodeTask = (id: NodeId) => void;

function runGoto(
	tree: Tree,
	state: RunState,
	id: NodeId,
	events: RunEventSink,
	abortTask: AbortNodeTask,
): void {
	const node = tree.get(id);
	if (node === undefined) return;
	const target = node.gotoTarget;
	if (target === undefined) {
		failControl(state, id, events, `goto node \`${id}\` is missing goto_target`);
		return;
	}
	jumpToTarget(tree, state, id, target, `goto ${id}`, events, abortTask);
}

type ControlStep = "waiting" | "advanced";

function runIf(
	tree: Tree,
	state: RunState,
	id: NodeId,
	events: RunEventSink,
	abortTask: AbortNodeTask,
): ControlStep {
	const node = tree.get(id);
	if (node === undefined) return "advanced";
	const condition = node.condition;
	if (condition === undefined) {
		failControl(state, id, events, `if node \`${id}\` is missing condition`);
		return "advanced";
	}
	const read = readControlVariable(state, id, "condition", condition);
	if (read.kind === "error") {
		failControl(state, id, events, read.error);
		return "advanced";
	}
	if (read.kind === "waiting") return "waiting";
	const value = read.value;
	if (typeof value !== "boolean") {
		failControl(
			state,
			id,
			events,
			`if node \`${id}\` condition \`${condition.trim()}\` expected boolean but got ${compactJson(value)}`,
		);
		return "advanced";
	}

	const target = value ? node.thenTarget : node.elseTarget;
	const branch = value ? "true" : "false";
	if (target !== undefined) {
		jumpToTarget(
			tree,
			state,
			id,
			target,
			`if ${id} ${condition.trim()} = ${branch}`,
			events,
			abortTask,
		);
	} else {
		completeControl(state, id, events, `if ${id} ${condition.trim()} = ${branch}; continuing`);
	}
	return "advanced";
}

function runSwitch(
	tree: Tree,
	state: RunState,
	id: NodeId,
	events: RunEventSink,
	abortTask: AbortNodeTask,
): ControlStep {
	const node = tree.get(id);
	if (node === undefined) return "advanced";
	const switchRef = node.switchRef;
	if (switchRef === undefined) {
		failControl(state, id, events, `switch node \`${id}\` is missing switch`);
		return "advanced";
	}
	const read = readControlVariable(state, id, "switch", switchRef);
	if (read.kind === "error") {
		failControl(state, id, events, read.error);
		return "advanced";
	}
	if (read.kind === "waiting") return "waiting";
	const value = read.value;
	const matched = node.switchCases.find((c) => jsonEquals(c.value, value));
	const target = matched?.target ?? node.defaultTarget;
	const valueText = compactJson(value);
	if (target !== undefined) {
		jumpToTarget(
			tree,
			state,
			id,
			target,
			`switch ${id} ${switchRef.trim()} = ${valueText}`,
			events,
			abortTask,
		);
	} else {
		completeControl(
			state,
			id,
			events,
			`switch ${id} ${switchRef.trim()} = ${valueText}; no case matched, continuing`,
		);
	}
	return "advanced";
}

type ControlRead =
	| { kind: "value"; value: JsonValue }
	| { kind: "waiting" }
	| { kind: "error"; error: string };

function readControlVariable(
	state: RunState,
	id: NodeId,
	field: string,
	reference: string,
): ControlRead {
	const name = variableRefName(reference);
	if (name === undefined) {
		return {
			kind: "error",
			error: `node \`${id}\` ${field} \`${reference.trim()}\` is invalid; expected \`%var_name\``,
		};
	}
	const result = state.variables.get(name);
	if (result === undefined) {
		return {
			kind: "error",
			error: `node \`${id}\` ${field} variable \`%${name}\` is missing from run state; expected a declared workflow variable`,
		};
	}
	switch (result.status) {
		case "ready":
			if (result.value === undefined) {
				return {
					kind: "error",
					error: `variable \`%${name}\` is ready but has no value for node \`${id}\``,
				};
			}
			return { kind: "value", value: result.value };
		case "failed":
			return {
				kind: "error",
				error: `node \`${id}\` ${field} variable \`%${name}\` failed: ${result.error ?? "variable evaluation failed without an error"}`,
			};
		case "pending":
		case "evaluating":
			return { kind: "waiting" };
	}
}

function jumpToTarget(
	tree: Tree,
	state: RunState,
	id: NodeId,
	target: NodeId,
	description: string,
	events: RunEventSink,
	abortTask: AbortNodeTask,
): void {
	if (tree.get(target) === undefined) {
		failControl(state, id, events, `control node \`${id}\` targets missing node \`${target}\``);
		return;
	}

	const visits = (state.gotoVisits.get(id) ?? 0) + 1;
	if (visits > tree.maxGotoIterations) {
		failControl(
			state,
			id,
			events,
			`control node \`${id}\` exceeded max_goto_iterations=${tree.maxGotoIterations} while targeting \`${target}\``,
		);
		return;
	}
	state.gotoVisits.set(id, visits);

	const resetIds = new Set<NodeId>(tree.descendantsOf(target));
	resetIds.add(target);
	resetIds.add(id);
	const ordered = tree.nodes.filter((node) => resetIds.has(node.id)).map((node) => node.id);

	const text = `${description} -> ${target} (${visits}/${tree.maxGotoIterations})`;
	events({ kind: "notice", text });
	events({ kind: "transcript", id, event: { kind: "system", text } });

	for (const resetId of ordered) {
		abortTask(resetId);
		state.resetNodeForRerun(resetId);
		events({ kind: "reset", id: resetId });
	}
	resetVariableState(tree, state);
}

function completeControl(state: RunState, id: NodeId, events: RunEventSink, text: string): void {
	state.status.set(id, "completed");
	state.output.set(id, text);
	events({ kind: "transcript", id, event: { kind: "system", text } });
	events({ kind: "finished", id, status: "completed" });
}

function failControl(state: RunState, id: NodeId, events: RunEventSink, error: string): void {
	state.status.set(id, "failed");
	events({ kind: "transcript", id, event: { kind: "error", text: error } });
	events({ kind: "finished", id, status: "failed" });
}

export function resetVariableState(tree: Tree, state: RunState): void {
	state.variables = pendingVariableMap(tree);
}

function syncVariableState(tree: Tree, state: RunState): void {
	for (const name of [...state.variables.keys()]) {
		if (!tree.variables.some((v) => v.name === name)) state.variables.delete(name);
	}
	for (const variable of tree.variables) {
		if (!state.variables.has(variable.name)) {
			state.variables.set(variable.name, pendingEvaluation());
		}
	}
}

function syncStateToTree(tree: Tree, state: RunState): void {
	const ids = new Set(tree.nodes.map((node) => node.id));
	for (const map of [
		state.status,
		state.output,
		state.session,
		state.branch,
		state.gotoVisits,
		state.usage,
	] as Array<Map<NodeId, unknown>>) {
		for (const id of [...map.keys()]) {
			if (!ids.has(id)) map.delete(id);
		}
	}
	for (const node of tree.nodes) {
		if (!state.status.has(node.id)) state.status.set(node.id, "pending");
	}
	syncVariableState(tree, state);
}

async function createRunDirectory(
	cwd: string,
	events: RunEventSink,
): Promise<RunDirectory | undefined> {
	try {
		const runDir = await RunDirectory.create(cwd);
		events({ kind: "notice", text: `run id ${runDir.id}` });
		return runDir;
	} catch (error) {
		events({ kind: "notice", text: `run setup failed: ${message(error)}` });
		events({ kind: "idle" });
		return undefined;
	}
}

/**
 * Drive `tree` to completion. With `exitWhenIdle` the loop returns once nothing
 * is running (headless); otherwise it stays alive for retries until `quit`.
 */
export async function run(
	tree: Tree,
	defaultAgent: AgentKind,
	state: RunState,
	events: RunEventSink,
	commands: Channel<Command>,
	exitWhenIdle: boolean,
	sidecar: string | undefined,
	platform?: EnginePlatform,
): Promise<void> {
	const runDir = await createRunDirectory(tree.cwd, events);
	if (runDir === undefined) return;
	const manager = await buildManager(tree, runDir.id, events);
	const engine = new Engine(
		tree,
		defaultAgent,
		manager,
		new Map(),
		events,
		state,
		sidecar,
		platform,
		runDir.id,
	);
	if (platform !== undefined) {
		await platform.begin({
			runId: runDir.id,
			tree,
			state,
			admitResume: (command) => engine.admitResume(command),
		});
	}
	try {
		await engine.drive(commands, exitWhenIdle);
	} finally {
		await platform?.end({ runId: runDir.id, tree: engine.tree, state: engine.state });
	}
}

/**
 * Write per-node compatibility plans first, then run the tree with each plan
 * attached to that node's prompt.
 */
export async function runPlanned(
	tree: Tree,
	defaultAgent: AgentKind,
	state: RunState,
	events: RunEventSink,
	commands: Channel<Command>,
	exitWhenIdle: boolean,
	sidecar: string | undefined,
	platform?: EnginePlatform,
): Promise<void> {
	const runDir = await createRunDirectory(tree.cwd, events);
	if (runDir === undefined) return;
	const manager = await buildManager(tree, runDir.id, events);
	let liveTree = tree;
	const planningController = new AbortController();

	// Race the sequential planning pass against commands: quit/pause interrupt
	// planning while update-tree is deferred.
	const PLANNING_DONE = Symbol("planning-done");
	const planning = writeRunPlans(
		tree,
		runDir,
		defaultAgent,
		events,
		planningController.signal,
	).then(
		(plans) => ({ ok: true as const, plans }),
		(error: unknown) => ({ ok: false as const, error }),
	);
	let planResult: Awaited<typeof planning> | undefined;
	for (;;) {
		const winner = await Promise.race([
			planning.then(() => PLANNING_DONE),
			commands.receive(),
		]);
		if (winner === PLANNING_DONE) {
			planResult = await planning;
			break;
		}
		const command = winner as Command | undefined;
		if (command === undefined) {
			// Command channel closed; wait for planning to finish.
			planResult = await planning;
			break;
		}
		switch (command.kind) {
			case "quit":
				planningController.abort();
				await planning;
				events({ kind: "notice", text: "planning interrupted" });
				resetPlanningVisuals(tree, events);
				events({ kind: "idle" });
				return;
			case "pause":
				planningController.abort();
				await planning;
				events({ kind: "notice", text: "planning interrupted" });
				resetPlanningVisuals(tree, events);
				events({ kind: "paused" });
				return;
			case "integrate":
				events({ kind: "notice", text: "nothing to integrate" });
				break;
			case "retry":
			case "start-node":
			case "steer":
				events({ kind: "notice", text: `ignored command for node \`${command.id}\` while planning` });
				break;
			case "update-tree":
				try {
					command.tree.validate();
					syncStateToTree(command.tree, state);
					liveTree = command.tree;
					events({ kind: "notice", text: "live tree update will apply after planning" });
				} catch (error) {
					events({
						kind: "notice",
						text: `live tree update rejected: invalid graph: ${message(error)}`,
					});
				}
				break;
		}
	}

	if (!planResult.ok) {
		events({ kind: "notice", text: `planning failed: ${message(planResult.error)}` });
		events({ kind: "idle" });
		return;
	}

	resetPlanningVisuals(tree, events);

	const engine = new Engine(
		liveTree,
		defaultAgent,
		manager,
		planResult.plans,
		events,
		state,
		sidecar,
		platform,
		runDir.id,
	);
	if (platform !== undefined) {
		await platform.begin({
			runId: runDir.id,
			tree: liveTree,
			state,
			admitResume: (command) => engine.admitResume(command),
		});
	}
	try {
		await engine.drive(commands, exitWhenIdle);
	} finally {
		await platform?.end({ runId: runDir.id, tree: engine.tree, state: engine.state });
	}
}

/**
 * Clear every node's transient run visuals: after planning finishes (before the
 * run starts) and when planning is interrupted.
 */
function resetPlanningVisuals(tree: Tree, events: RunEventSink): void {
	for (const node of tree.nodes) {
		events({ kind: "reset", id: node.id });
	}
}

const PLAN_WRITE_ATTEMPTS = 3;

async function writeRunPlans(
	tree: Tree,
	runDir: RunDirectory,
	defaultAgent: AgentKind,
	events: RunEventSink,
	signal: AbortSignal,
): Promise<Map<NodeId, NodePlan>> {
	events({ kind: "notice", text: `writing plans in ${runDir.relative}` });

	const order = planningOrder(tree);
	const outline = tree.promptOutline();
	const agents = new Map<AgentKind, Agent>();
	const plans = new Map<NodeId, NodePlan>();

	for (const id of order) {
		if (signal.aborted) throw new Error("planning interrupted");
		const node = tree.get(id);
		if (node === undefined) {
			throw new Error(`planning order referenced missing node \`${id}\``);
		}
		const kind = node.agent ?? defaultAgent;
		let agent = agents.get(kind);
		if (agent === undefined) {
			agent = buildAgent(kind, tree.agentConfigs);
			agents.set(kind, agent);
		}
		const planFile = runDir.planFile(id);

		const parentPlans = renderParentPlans(tree, node, plans);
		events({ kind: "plan-started", id });
		events({
			kind: "transcript",
			id,
			event: { kind: "activity", text: `Writing plan ${planFile.relative}` },
		});

		try {
			const plan = await writeNodePlan(
				agent,
				tree,
				node,
				planFile,
				outline,
				parentPlans,
				events,
				signal,
			);
			plans.set(id, { text: plan, relativePath: planFile.relative });
			events({
				kind: "transcript",
				id,
				event: { kind: "system", text: `wrote ${planFile.relative}` },
			});
			events({ kind: "plan-finished", id });
		} catch (error) {
			if (signal.aborted) throw error;
			events({
				kind: "transcript",
				id,
				event: { kind: "error", text: `plan failed: ${message(error)}` },
			});
			events({ kind: "plan-failed", id });
			throw new Error(`node \`${id}\` failed to write ${planFile.relative}: ${message(error)}`);
		}
	}

	return plans;
}

async function writeNodePlan(
	agent: Agent,
	tree: Tree,
	node: Node,
	planFile: PlanFile,
	outline: string,
	parentPlans: string,
	events: RunEventSink,
	signal: AbortSignal,
): Promise<string> {
	const relativePath = planFile.relative;
	let conversation: Conversation = { kind: "new" };

	for (let attempt = 0; attempt < PLAN_WRITE_ATTEMPTS; attempt++) {
		if (signal.aborted) throw new Error("planning interrupted");
		const prompt =
			attempt === 0
				? composePlanPrompt(node, relativePath, outline, parentPlans)
				: composePlanRetryPrompt(node, relativePath, outline, parentPlans);
		const req: AgentRequest = {
			cwd: tree.cwd,
			sandbox: tree.sandbox,
			conversation,
			prompt,
			signal,
		};
		const outcome = await engage(agent, node.id, req, events);
		if (outcome.failed) {
			throw new Error(`${agent.name} exited unsuccessfully`);
		}
		const plan = await readWrittenPlan(planFile.path);
		if (plan !== undefined) return plan;

		events({
			kind: "transcript",
			id: node.id,
			event: {
				kind: "error",
				text: `${relativePath} was not written; asking the same agent thread to write it`,
			},
		});
		conversation = resumeOrNew(agent, outcome.sessionId);
	}

	throw new Error(
		`${agent.name} did not create a non-empty ${relativePath} after ${PLAN_WRITE_ATTEMPTS} attempts`,
	);
}

function composePlanPrompt(
	node: Node,
	relativePath: string,
	outline: string,
	parentPlans: string,
): string {
	return (
		`Write the compatibility plan for looper node \`${node.id}\`.\n` +
		`Save it as Markdown at exactly \`${relativePath}\`. Overwrite that file if it exists.\n` +
		`Do not implement the task yet. Do not modify any file except \`${relativePath}\`.\n\n` +
		`${planContextBlock(node, outline, parentPlans)}\n\n` +
		"The plan should make this node's future work compatible with the rest of the tree. Include the intended approach, expected file/API boundaries, dependencies on parent plans, handoff notes for child nodes, and risks or open questions."
	);
}

function composePlanRetryPrompt(
	node: Node,
	relativePath: string,
	outline: string,
	parentPlans: string,
): string {
	return (
		`Your previous response did not create a non-empty \`${relativePath}\`.\n` +
		`Please write this exact file now: \`${relativePath}\`.\n` +
		`Do not modify any other files. It must be a Markdown compatibility plan for node \`${node.id}\`.\n\n` +
		planContextBlock(node, outline, parentPlans)
	);
}

/** The node/tree/parent-plans context shared by the first-attempt and retry prompts. */
function planContextBlock(node: Node, outline: string, parentPlans: string): string {
	return `Current node:\n${nodePlanSummary(node)}\n\nWorkflow tree:\n${outline}\n\nParent plans:\n${parentPlans}`;
}

function nodePlanSummary(node: Node): string {
	return `id: ${node.id}\ntype: ${node.blockType}\ntitle: ${node.title ?? ""}\nprompt:\n${node.prompt.replace(/\s+$/, "")}`;
}

function renderParentPlans(tree: Tree, node: Node, plans: Map<NodeId, NodePlan>): string {
	const blockers = tree.effectiveBlockers(node);
	if (blockers.length === 0) return "none";

	const rendered: string[] = [];
	for (const blocker of blockers) {
		const plan = plans.get(blocker);
		if (plan === undefined) {
			rendered.push(
				`<parent_plan node="${blocker}">\nmissing: parent plan has not been written yet\n</parent_plan>`,
			);
			continue;
		}
		rendered.push(
			`<parent_plan node="${blocker}" path="${plan.relativePath}">\n${plan.text.replace(/\s+$/, "")}\n</parent_plan>`,
		);
	}
	return rendered.join("\n\n");
}

async function readWrittenPlan(path: string): Promise<string | undefined> {
	try {
		const text = await readFile(path, "utf8");
		return text.trim() !== "" ? text : undefined;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw new Error(`failed to read ${path}: ${message(error)}`);
	}
}

/**
 * The per-run directory under `.looper`. Planned runs store compatibility
 * plans here; plain runs still claim a directory so local run ids stay
 * incremental across process restarts.
 */
export class RunDirectory {
	private constructor(
		readonly id: RunId,
		readonly path: string,
		readonly relative: string,
	) {}

	static async create(cwd: string): Promise<RunDirectory> {
		const root = join(cwd, ".looper");
		try {
			await mkdir(root, { recursive: true });
		} catch (error) {
			throw new Error(`failed to create looper state directory ${root}: ${message(error)}`);
		}

		let number = await nextRunNumber(root);
		for (;;) {
			const id = runIdFromNumber(number);
			const relative = `.looper/${id}`;
			const path = join(root, id);
			try {
				await mkdir(path);
				return new RunDirectory(id, path, relative);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "EEXIST") {
					number += 1;
					continue;
				}
				throw new Error(`failed to create run directory ${path}: ${message(error)}`);
			}
		}
	}

	planFile(id: NodeId): PlanFile {
		const filename = planFilename(id);
		return {
			path: join(this.path, filename),
			relative: `${this.relative}/${filename}`,
		};
	}
}

async function nextRunNumber(root: string): Promise<number> {
	let entries;
	try {
		entries = await readdir(root, { withFileTypes: true });
	} catch (error) {
		throw new Error(`failed to read looper state directory ${root}: ${message(error)}`);
	}
	let maxSeen = 0;
	for (const entry of entries) {
		if (!entry.isDirectory()) continue;
		const match = /^run-(\d+)$/.exec(entry.name);
		if (match !== null) {
			maxSeen = Math.max(maxSeen, Number(match[1]));
		}
	}
	return maxSeen + 1;
}

/**
 * Where a node's compatibility plan lives: the absolute path it is saved to and
 * the `.looper/<run_id>/<id>_plan.md` form shown to the agent in prompts.
 */
interface PlanFile {
	path: string;
	relative: string;
}

export function planFilename(id: NodeId): string {
	if (id.trim() === "") {
		throw new Error("node id is empty and cannot be used as a plan filename");
	}
	if (id === "." || id === ".." || id.includes("/") || id.includes("\\")) {
		throw new Error(`node id \`${id}\` cannot be used as a plan filename`);
	}
	return `${id}_plan.md`;
}

export function planningOrder(tree: Tree): NodeId[] {
	const completed = new Set<NodeId>();
	const order: NodeId[] = [];

	while (order.length < tree.nodes.length) {
		let advanced = false;
		for (const node of tree.nodes) {
			if (completed.has(node.id)) continue;
			const isReady = tree.effectiveBlockers(node).every((blocker) => completed.has(blocker));
			if (isReady) {
				completed.add(node.id);
				order.push(node.id);
				advanced = true;
			}
		}

		if (!advanced) {
			const blocked = tree.nodes
				.filter((node) => !completed.has(node.id))
				.map((node) => node.id)
				.join(", ");
			throw new Error(`could not derive a sequential planning order; blocked nodes: ${blocked}`);
		}
	}

	return order;
}

export function sinkBranchMergeOrder(
	tree: Tree,
	branches: Map<NodeId, string>,
): Array<[NodeId, string]> {
	return tree.nodes
		.filter(
			(node) =>
				branches.has(node.id) &&
				!tree.nodes.some((other) => other.blockers.some((blocker) => blocker === node.id)),
		)
		.map((node) => [node.id, branches.get(node.id) as string]);
}

export function branchMergeOrder(
	tree: Tree,
	branches: Map<NodeId, string>,
): Array<[NodeId, string]> {
	const ids = new Set(branches.keys());
	const indegree = new Map<NodeId, number>([...ids].map((id) => [id, 0]));
	const dependents = new Map<NodeId, NodeId[]>();

	for (const node of tree.nodes) {
		if (!ids.has(node.id)) continue;
		for (const blocker of tree.effectiveBlockers(node)) {
			if (ids.has(blocker)) {
				indegree.set(node.id, (indegree.get(node.id) ?? 0) + 1);
				const deps = dependents.get(blocker) ?? [];
				deps.push(node.id);
				dependents.set(blocker, deps);
			}
		}
	}

	const readyIds = [...indegree.entries()]
		.filter(([, degree]) => degree === 0)
		.map(([id]) => id)
		.sort((a, b) => nodeIndex(tree, a) - nodeIndex(tree, b));

	const ordered: Array<[NodeId, string]> = [];
	while (readyIds.length > 0) {
		const id = readyIds.shift() as NodeId;
		const branch = branches.get(id);
		if (branch !== undefined) ordered.push([id, branch]);
		for (const dep of dependents.get(id) ?? []) {
			const degree = (indegree.get(dep) ?? 0) - 1;
			indegree.set(dep, degree);
			if (degree === 0) readyIds.push(dep);
		}
	}
	return ordered;
}

function nodeIndex(tree: Tree, id: NodeId): number {
	const index = tree.nodes.findIndex((node) => node.id === id);
	return index < 0 ? Number.MAX_SAFE_INTEGER : index;
}

/** Build a worktree manager when the tree opts in and the cwd supports it. */
async function buildManager(
	tree: Tree,
	runId: RunId,
	events: RunEventSink,
): Promise<WorktreeManager | undefined> {
	if (!tree.worktrees || tree.sandbox === "read-only") {
		return undefined;
	}
	try {
		const init = await WorktreeManager.tryNewWithRunId(tree.cwd, runId);
		if (init.kind === "ready") return init.manager;
		events({ kind: "notice", text: `worktrees off: ${init.reason}` });
		return undefined;
	} catch (error) {
		events({ kind: "notice", text: `worktrees off: ${message(error)}` });
		return undefined;
	}
}

async function evaluateVariable(
	agent: Agent,
	tree: Tree,
	variable: Variable,
	inputs: VariableInputs,
): Promise<VariableEvaluation> {
	const { prompt, fingerprint } = inputs;
	try {
		let value: JsonValue;
		if (agent.supportsPlan()) {
			const req: PlanRequest = {
				cwd: tree.cwd,
				sandbox: "read-only",
				prompt,
				schema: variableSchema(variable.kind),
			};
			let planned: JsonValue;
			try {
				planned = await agent.plan(req);
			} catch (error) {
				throw new Error(`variable planner failed: ${message(error)}`);
			}
			value = extractVariableValue(planned);
		} else {
			const req: ResponseRequest = { cwd: tree.cwd, prompt };
			let text: string;
			try {
				text = await agent.respond(req);
			} catch (error) {
				throw new Error(`variable response failed: ${message(error)}`);
			}
			value = parseVariableResponse(text);
		}
		const validated = validateVariableValue(variable.kind, value);
		return { ...readyEvaluation(validated), inputFingerprint: fingerprint };
	} catch (error) {
		return { ...failedEvaluation(message(error)), inputFingerprint: fingerprint };
	}
}

function variableSchema(kind: VariableType): JsonValue {
	return {
		$schema: "https://json-schema.org/draft/2020-12/schema",
		type: "object",
		additionalProperties: false,
		required: ["value"],
		properties: {
			value: valueSchema(kind),
		},
	};
}

function valueSchema(kind: VariableType): JsonValue {
	switch (kind) {
		case "text":
			return { type: "string" };
		case "integer":
			return { type: "integer" };
		case "number":
			return { type: "number" };
		case "boolean":
			return { type: "boolean" };
		case "json":
			return { type: ["object", "array", "string", "number", "integer", "boolean", "null"] };
	}
}

interface VariableInputs {
	prompt: string;
	fingerprint: string;
}

function variableInputs(tree: Tree, state: RunState, variable: Variable): VariableInputs {
	const prompt = composeVariablePrompt(tree, state, variable);
	return { prompt, fingerprint: fingerprintText(prompt) };
}

function composeVariablePrompt(tree: Tree, state: RunState, variable: Variable): string {
	const sections = [
		`You are evaluating one derived workflow variable for Looper.\n\nVariable: \`%${variable.name}\`\nType: ${variable.kind}\n\nVariable instructions:\n${variable.prompt.trim()}`,
		"Recomputation lifecycle:\n" +
			"- A prompt node has just finished, or this is the initial variable pass before a control node can choose a branch.\n" +
			"- Other independent prompt nodes may still be running. The snapshot below is the source of truth; only completed nodes have final output.\n" +
			`- Looper asks one agent per variable, then stores your JSON value as \`%${variable.name}\`.\n` +
			"- After every variable is ready, `if` and `switch` control nodes read these values to choose newly runnable nodes.\n" +
			"- Return the current value for this variable only. Do not edit files, start implementation work, or describe your reasoning.",
		'Return ONLY a JSON object with exactly one key: "value". The value must match the requested type. Do not modify files.',
	];

	const outline = tree.promptOutline();
	if (outline.trim() !== "") {
		sections.push(`Workflow tree:\n${outline}`);
	}

	const outputs = buildVariableContext(tree, state);
	if (outputs.trim() !== "") {
		sections.push(`Current run snapshot:\n${outputs}`);
	}

	return sections.join("\n\n");
}

export function fingerprintText(text: string): string {
	const FNV_OFFSET = 0xcbf29ce484222325n;
	const FNV_PRIME = 0x100000001b3n;
	const MASK = 0xffffffffffffffffn;

	let hash = FNV_OFFSET;
	for (const byte of new TextEncoder().encode(text)) {
		hash ^= BigInt(byte);
		hash = (hash * FNV_PRIME) & MASK;
	}
	return hash.toString(16).padStart(16, "0");
}

function buildVariableContext(tree: Tree, state: RunState): string {
	const blocks: string[] = [];
	for (const node of tree.nodes) {
		const status = state.statusOf(node.id);
		const title =
			node.title !== undefined && node.title.trim() !== "" ? ` title="${node.title}"` : "";
		const output = state.output.get(node.id) ?? "";
		blocks.push(
			`<node id="${node.id}" status="${status}"${title}>\n${output.replace(/\s+$/, "")}\n</node>`,
		);
	}
	return blocks.join("\n\n");
}

function extractVariableValue(value: JsonValue): JsonValue {
	if (typeof value === "object" && value !== null && !Array.isArray(value) && "value" in value) {
		return value["value"] as JsonValue;
	}
	throw new Error("variable response is missing required `value` field");
}

export function parseVariableResponse(text: string): JsonValue {
	const json = extractJsonObject(text);
	if (json === undefined) {
		throw new Error("variable response did not contain a JSON object");
	}
	let value: JsonValue;
	try {
		value = JSON.parse(json) as JsonValue;
	} catch (error) {
		throw new Error(`invalid variable JSON: ${message(error)}`);
	}
	return extractVariableValue(value);
}

export function validateVariableValue(kind: VariableType, value: JsonValue): JsonValue {
	if (variableTypeAccepts(kind, value)) {
		return value;
	}
	throw new Error(`expected ${kind} variable value, got ${jsonTypeName(value)}`);
}

function jsonTypeName(value: JsonValue): string {
	if (value === null) return "null";
	if (typeof value === "boolean") return "boolean";
	if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
	if (typeof value === "string") return "text";
	if (Array.isArray(value)) return "array";
	return "object";
}

function compactJson(value: JsonValue): string {
	if (typeof value === "string") return value;
	return JSON.stringify(value) ?? String(value);
}

function jsonEquals(a: JsonValue, b: JsonValue): boolean {
	return JSON.stringify(a) === JSON.stringify(b);
}

function message(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** Owned per-node inputs handed to the spawned task. */
interface TaskInput {
	id: NodeId;
	review: ReviewPolicy | undefined;
	sandbox: SandboxMode;
	fallbackCwd: string;
	conversation: Conversation;
	/** The composed prompt minus any upstream context. */
	head: string;
	/** Raw upstream output to compact and inject (only for fresh conversations). */
	injectBlocks: InjectionBlock[];
	/** Character budget for the injected context before agent compaction. */
	injectBudget: number;
	baseBranches: string[];
}

interface InjectionBlock {
	id: NodeId;
	title: string | undefined;
	output: string;
}

/** What a finished node reports back to the engine. */
interface NodeResult {
	outcome: AgentOutcome;
	branch: string | undefined;
}

/**
 * Run one node: prepare a worktree, merge blockers (agent resolves conflicts),
 * engage, review/revise, then commit. Phases stream as events for the TUI.
 */
async function runNode(
	agent: Agent,
	manager: WorktreeManager | undefined,
	task: TaskInput,
	steerRx: Channel<string>,
	answers: Channel<ResumeDispatch>,
	persistWaiting: ((outcome: AgentOutcome) => Promise<void>) | undefined,
	events: RunEventSink,
	signal: AbortSignal,
): Promise<NodeResult> {
	const id = task.id;

	// 1. Prepare the worktree (or fall back to the shared cwd).
	if (manager !== undefined) {
		events({ kind: "phase", id, phase: "preparing" });
	}
	const worktree = await prepareWorktree(manager, task, events);
	const cwd = worktree?.path ?? task.fallbackCwd;

	// 2. Merge sibling blocker branches into the worktree (join), resolving conflicts.
	if (manager !== undefined && worktree !== undefined && task.baseBranches.length > 1) {
		await mergeBlockers(agent, manager, worktree, task, cwd, events, signal);
	}

	// 3. Compose the prompt (compacting upstream context) and run it.
	const prompt = await buildEngagePrompt(agent, task, cwd, signal);
	events({ kind: "phase", id, phase: "running" });
	const req: AgentRequest = {
		cwd,
		sandbox: task.sandbox,
		conversation: task.conversation,
		prompt,
		signal,
	};
	let outcome = await engage(agent, id, req, events);

	// 3b. Apply any operator steering queued during the turn as follow-up turns,
	// before review sees the result.
	if (outcome.inputRequest === undefined) {
		outcome = await applySteers(agent, id, steerRx, task, cwd, outcome, events, signal);
	}
	outcome = await continueAfterQuestions(
		agent,
		task,
		cwd,
		outcome,
		steerRx,
		answers,
		persistWaiting,
		events,
		signal,
	);

	// 4. Review and revise in a bounded loop.
	const review = task.review;
	if (review !== undefined) {
		let attempts = 0;
		while (!outcome.failed && !signal.aborted) {
			const verdict = await reviewOnce(agent, task, cwd, outcome, events, signal);
			if (verdict.kind === "pass") break;
			if (attempts >= review.maxRetries) break;
			attempts += 1;
			const revision = revisionRequest(agent, task, prompt, cwd, outcome, verdict.notes, signal);
			outcome = await engage(agent, id, revision, events);
		}
	}

	// 5. Commit the node's work onto its branch.
	let branch: string | undefined;
	if (manager !== undefined && worktree !== undefined && !outcome.failed) {
		events({ kind: "phase", id, phase: "committing" });
		try {
			await manager.commitAll(worktree, `looper node ${id}`);
		} catch {
			// Best effort: the agent outcome remains useful even if the commit fails.
		}
		try {
			await manager.remove(worktree);
		} catch {
			// Best effort: stale worktrees can be cleaned up by the run manager later.
		}
		branch = worktree.branch;
	}

	return { outcome, branch };
}

/** Create the node's worktree, surfacing failures as a node error. */
async function prepareWorktree(
	manager: WorktreeManager | undefined,
	task: TaskInput,
	events: RunEventSink,
): Promise<Worktree | undefined> {
	if (manager === undefined) return undefined;
	try {
		const worktree = await manager.prepare(task.id, task.baseBranches);
		events({ kind: "worktree", id: task.id, branch: worktree.branch });
		return worktree;
	} catch (error) {
		events({
			kind: "transcript",
			id: task.id,
			event: { kind: "error", text: `worktree: ${message(error)}` },
		});
		return undefined;
	}
}

/**
 * Merge every additional blocker branch into the join's worktree; on conflict,
 * an agent resolves it before continuing.
 */
async function mergeBlockers(
	agent: Agent,
	manager: WorktreeManager,
	worktree: Worktree,
	task: TaskInput,
	cwd: string,
	events: RunEventSink,
	signal: AbortSignal,
): Promise<void> {
	events({ kind: "phase", id: task.id, phase: "merging" });
	for (const branch of task.baseBranches.slice(1)) {
		let report: MergeReport;
		try {
			report = await manager.merge(worktree, branch);
		} catch (error) {
			events({
				kind: "transcript",
				id: task.id,
				event: { kind: "error", text: `merge ${branch}: ${message(error)}` },
			});
			continue;
		}
		events({ kind: "merge", id: task.id, report });
		if (!report.clean) {
			const req: AgentRequest = {
				cwd,
				sandbox: task.sandbox,
				conversation: { kind: "new" },
				prompt: mergePrompt(report.conflicts),
				signal,
			};
			await engage(agent, task.id, req, events);
			try {
				await manager.completeMerge(worktree);
			} catch {
				// Best effort: the conflict report has already been surfaced to the caller.
			}
		}
	}
}

function mergePrompt(conflicts: string[]): string {
	const files = conflicts.length === 0 ? "the conflicting files" : conflicts.join(", ");
	return (
		`You are in a git worktree in the middle of a merge with conflicts in: ${files}. ` +
		"Resolve every conflict so the combined result is correct and compiles, integrating both " +
		"sides rather than discarding either. Then run `git add -A`. Do not run `git commit`."
	);
}

/** One engagement with transcript forwarding. Errors become a failed outcome. */
async function engage(
	agent: Agent,
	id: NodeId,
	req: AgentRequest,
	events: RunEventSink,
): Promise<AgentOutcome> {
	try {
		return await agent.engage(req, (event) => {
			events({ kind: "transcript", id, event });
		});
	} catch (error) {
		// Operator cancellation is expected control flow, not a transcript error.
		if (req.signal?.aborted) {
			return { ...emptyOutcome(), failed: true };
		}
		const text = message(error);
		events({ kind: "transcript", id, event: { kind: "error", text } });
		// Keep the cause on the outcome so downstream messages and the node's
		// recorded output explain the failure instead of being blank.
		return { ...emptyOutcome(), failed: true, finalMessage: text };
	}
}

/**
 * Keep the node task and its worktree alive while durable input is outstanding.
 * Admission comes back through Engine.admitResume; the continuation resumes the
 * same agent session when possible and otherwise gets the original task plus
 * the prior question context and saved answer.
 */
async function continueAfterQuestions(
	agent: Agent,
	task: TaskInput,
	cwd: string,
	initial: AgentOutcome,
	steerRx: Channel<string>,
	answers: Channel<ResumeDispatch>,
	persistWaiting: ((outcome: AgentOutcome) => Promise<void>) | undefined,
	events: RunEventSink,
	signal: AbortSignal,
): Promise<AgentOutcome> {
	let outcome = initial;
	while (!outcome.failed && outcome.inputRequest !== undefined && persistWaiting !== undefined) {
		try {
			await persistWaiting(outcome);
		} catch (error) {
			const text = `input request could not be persisted: ${message(error)}`;
			events({ kind: "transcript", id: task.id, event: { kind: "error", text } });
			return { ...outcome, failed: true, finalMessage: text, inputRequest: undefined };
		}
		const answer = await answers.receive();
		if (answer === undefined || signal.aborted) {
			return { ...outcome, failed: true, inputRequest: undefined };
		}
		const session = outcome.sessionId ?? answer.sessionId;
		const conversation = resumeOrNew(agent, session);
		const prompt =
			conversation.kind === "resume"
				? answer.prompt
				: [
						task.head,
						outcome.finalMessage.trim() === ""
							? "The previous agent turn paused for user input."
							: `Previous agent context:\n${outcome.finalMessage.trimEnd()}`,
						answer.prompt,
					].join("\n\n");
		outcome = await engage(
			agent,
			task.id,
			{ cwd, sandbox: task.sandbox, conversation, prompt, signal },
			events,
		);
		if (outcome.inputRequest === undefined) {
			outcome = await applySteers(
				agent,
				task.id,
				steerRx,
				task,
				cwd,
				outcome,
				events,
				signal,
			);
		}
	}
	return outcome;
}

type Verdict = { kind: "pass" } | { kind: "revise"; notes: string };

/** Ask the agent to review its own work and return a structured verdict. */
async function reviewOnce(
	agent: Agent,
	task: TaskInput,
	cwd: string,
	outcome: AgentOutcome,
	events: RunEventSink,
	signal: AbortSignal,
): Promise<Verdict> {
	events({ kind: "transcript", id: task.id, event: { kind: "activity", text: "Reviewing" } });

	const instructions = task.review?.instructions ?? "";
	let prompt =
		"Review the work just completed for correctness and completeness. " +
		'Respond with ONLY a JSON object: {"verdict": "pass" or "revise", "notes": "..."}.';
	if (instructions.trim() !== "") {
		prompt += "\nReview criteria:\n" + instructions;
	}

	// Prefer continuing the node's own conversation so the reviewer sees the work.
	const conversation = resumeOrNew(agent, outcome.sessionId);
	const finalPrompt =
		conversation.kind === "new" ? `${prompt}\n\nWork to review:\n${outcome.finalMessage}` : prompt;

	const req: AgentRequest = {
		cwd,
		sandbox: task.sandbox,
		conversation,
		prompt: finalPrompt,
		signal,
	};
	const reviewOutcome = await engage(agent, task.id, req, events);
	return parseVerdict(reviewOutcome.finalMessage);
}

export function parseVerdict(text: string): Verdict {
	const json = extractJsonObject(text);
	if (json === undefined) return { kind: "pass" };
	let value: unknown;
	try {
		value = JSON.parse(json);
	} catch {
		return { kind: "pass" };
	}
	if (typeof value !== "object" || value === null) return { kind: "pass" };
	const record = value as Record<string, unknown>;
	const verdict = typeof record["verdict"] === "string" ? record["verdict"] : "pass";
	if (verdict.toLowerCase() === "revise") {
		const notes = typeof record["notes"] === "string" ? record["notes"] : "";
		return { kind: "revise", notes };
	}
	return { kind: "pass" };
}

export function extractJsonObject(text: string): string | undefined {
	const start = text.indexOf("{");
	const end = text.lastIndexOf("}");
	if (start < 0 || end < 0 || end <= start) return undefined;
	return text.slice(start, end + 1);
}

/**
 * Drain operator steering queued for this node and apply each message as a
 * follow-up turn (resuming the conversation when possible). Steers that arrive
 * after this returns are handled on the node's next turn or dropped at finish.
 */
async function applySteers(
	agent: Agent,
	id: NodeId,
	steerRx: Channel<string>,
	task: TaskInput,
	cwd: string,
	outcome: AgentOutcome,
	events: RunEventSink,
	signal: AbortSignal,
): Promise<AgentOutcome> {
	for (;;) {
		const steerMessage = steerRx.tryReceive();
		if (steerMessage === undefined) break;
		if (outcome.failed) break;
		events({
			kind: "transcript",
			id,
			event: { kind: "activity", text: `Steering: ${steerMessage}` },
		});
		const conversation = resumeOrNew(agent, outcome.sessionId);
		const prompt =
			conversation.kind === "resume"
				? `Steering update from the operator:\n${steerMessage}`
				: `${task.head}\n\nSteering update from the operator:\n${steerMessage}`;
		const req: AgentRequest = {
			cwd,
			sandbox: task.sandbox,
			conversation,
			prompt,
			signal,
		};
		outcome = await engage(agent, id, req, events);
	}
	return outcome;
}

/**
 * Resume the agent's prior session when it can resume and one exists, otherwise
 * start fresh. The single home for the resume-vs-new decision.
 */
function resumeOrNew(agent: Agent, session: SessionId | undefined): Conversation {
	if (session !== undefined && agent.supportsResume()) {
		return { kind: "resume", sessionId: session };
	}
	return { kind: "new" };
}

function revisionRequest(
	agent: Agent,
	task: TaskInput,
	base: string,
	cwd: string,
	outcome: AgentOutcome,
	notes: string,
	signal: AbortSignal,
): AgentRequest {
	const conversation = resumeOrNew(agent, outcome.sessionId);
	const prompt =
		conversation.kind === "resume"
			? `Revise your previous work. Reviewer notes:\n${notes}`
			: `${base}\n\nRevise per these reviewer notes:\n${notes}`;
	return { cwd, sandbox: task.sandbox, conversation, prompt, signal };
}

/**
 * Compose the node's engage prompt, compacting any upstream injection to the
 * configured budget. On a compaction error the raw injection is used.
 */
async function buildEngagePrompt(
	agent: Agent,
	task: TaskInput,
	cwd: string,
	signal: AbortSignal,
): Promise<string> {
	if (task.injectBlocks.length === 0) {
		return task.head;
	}
	let context: string;
	try {
		context = await prepareInjection(agent, task.injectBlocks, task.injectBudget, cwd, signal);
	} catch {
		context = renderInjection(task.injectBlocks);
	}
	return appendContext(task.head, context);
}

export async function prepareInjection(
	agent: Agent,
	blocks: InjectionBlock[],
	budget: number,
	cwd: string,
	signal?: AbortSignal,
): Promise<string> {
	const full = renderInjection(blocks);
	if ([...full].length <= budget) {
		return full;
	}
	return summarizeInjectionBlocks(agent, blocks, budget, cwd, signal);
}

async function summarizeInjectionBlocks(
	agent: Agent,
	blocks: InjectionBlock[],
	budget: number,
	cwd: string,
	signal?: AbortSignal,
): Promise<string> {
	if (blocks.length === 0 || budget === 0) {
		return "";
	}

	const blockCount = blocks.length;
	let totalOverhead = 0;
	for (const block of blocks) {
		totalOverhead += [...renderInjectionBlock(block, "")].length;
	}
	totalOverhead += 2 * Math.max(0, blockCount - 1); // "\n\n" separators

	if (totalOverhead >= budget) {
		const request: CompactRequest = {
			cwd,
			text: renderInjection(blocks),
			maxChars: budget,
			signal,
		};
		return compact(agent, request);
	}

	const bodyBudget = Math.floor((budget - totalOverhead) / blockCount);
	const summarized: InjectionBlock[] = [];
	for (const block of blocks) {
		let output: string;
		try {
			output = await compact(agent, {
				cwd,
				text: block.output,
				maxChars: bodyBudget,
				signal,
			});
		} catch {
			output = truncateChars(block.output, bodyBudget);
		}
		summarized.push({ id: block.id, title: block.title, output });
	}

	const rendered = renderInjection(summarized);
	return [...rendered].length <= budget ? rendered : truncateChars(rendered, budget);
}

/** Build the upstream context for a node from its completed blockers. */
function buildUpstream(
	tree: Tree,
	state: RunState,
	blockers: NodeId[],
	window: number,
): Upstream | undefined {
	const primary = blockers[0];
	if (primary === undefined) return undefined;
	const blocks = buildInjectionBlocks(tree, state, blockers);
	const injection = renderInjection(blocks);
	const usage = state.usage.get(primary);
	return {
		lineageSession: state.session.get(primary),
		injection,
		blockerCount: blockers.length,
		contextPct: usage !== undefined ? contextPct(usage, window) : undefined,
	};
}

function buildInjectionBlocks(tree: Tree, state: RunState, blockers: NodeId[]): InjectionBlock[] {
	const blocks: InjectionBlock[] = [];
	for (const blocker of blockers) {
		const output = state.output.get(blocker);
		if (output === undefined || output.trim() === "") continue;
		const title = tree.get(blocker)?.title;
		blocks.push({ id: blocker, title, output });
	}
	return blocks;
}

/** Concatenate each blocker's output, labeled by id (and title), for injection. */
function renderInjection(blocks: InjectionBlock[]): string {
	return blocks.map((block) => renderInjectionBlock(block, block.output)).join("\n\n");
}

function renderInjectionBlock(block: InjectionBlock, output: string): string {
	const title = block.title !== undefined ? ` title="${block.title}"` : "";
	return `<node id="${block.id}"${title}>\n${output}\n</node>`;
}

/**
 * The prompt minus any upstream context: the node's own prompt, its identity,
 * and the workflow outline.
 */
export function composeHead(node: Node, promptOutline: string, plan: NodePlan | undefined): string {
	const sections: string[] = [];
	if (node.prompt.trim() !== "") {
		sections.push(node.prompt);
	}

	if (plan !== undefined && plan.text.trim() !== "") {
		sections.push(
			`Compatibility plan from ${plan.relativePath}:\n${plan.text.replace(/\s+$/, "")}`,
		);
	}

	sections.push(`Current node:\nid: ${node.id}\ntitle: ${node.title ?? ""}`);

	if (promptOutline.trim() !== "") {
		sections.push(`Workflow tree:\n${promptOutline}`);
	}

	return sections.join("\n\n");
}

/** Append an upstream context section to a composed head. */
export function appendContext(head: string, context: string): string {
	if (context.trim() === "") {
		return head;
	}
	return `${head}\n\nContext from upstream nodes:\n${context}`;
}
