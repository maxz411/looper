// Durable lifecycle bridge for an Engine opened from the multi-loop dashboard.
// It mirrors engine facts; scheduling remains entirely inside Engine.reconcile.

import { randomUUID } from "node:crypto";

import type { AgentOutcome } from "../agent/types.ts";
import type { EnginePlatform, RunState } from "../run.ts";
import type { NodeId, Tree } from "../tree.ts";
import {
	isUnresolvedQuestion,
	type AgentInputRequestEvent,
	type LoopId,
	type LoopProgress,
	type LoopRuntimePhase,
} from "./contracts.ts";
import { LoopQuestionService, LoopResumeRouter, type ResumeDispatch } from "./questions.ts";
import { LoopAgentRuntime } from "./runtime.ts";
import { newLoopState, type LoopStateStore } from "./state.ts";
import { treeRevision } from "./workspace.ts";

interface EngineSnapshot {
	treeRevision: string;
	nodes: readonly { id: NodeId; status: "pending" | "running" | "completed" | "failed" }[];
}

/** One reusable bridge for one registered loop; only one run may own it at a time. */
export class MultiLoopEnginePlatform implements EnginePlatform {
	private readonly runtime: LoopAgentRuntime;
	private readonly waiting = new Set<NodeId>();
	private operation: Promise<void> = Promise.resolve();
	private unregister: (() => void) | undefined;
	private heartbeat: ReturnType<typeof setInterval> | undefined;
	private runId: string | undefined;
	private ownerId: string | undefined;
	private latest: EngineSnapshot | undefined;
	private admitResume: ((command: ResumeDispatch) => Promise<void>) | undefined;

	constructor(
		readonly loopId: LoopId,
		private readonly states: LoopStateStore,
		private readonly questions: LoopQuestionService,
		private readonly router: LoopResumeRouter,
		private readonly invalidate: () => void,
	) {
		this.runtime = new LoopAgentRuntime(states, questions);
	}

	async begin(input: {
		runId: string;
		tree: Tree;
		state: RunState;
		admitResume: (command: ResumeDispatch) => Promise<void>;
	}): Promise<void> {
		await this.operation;
		this.unregister?.();
		if (this.heartbeat !== undefined) clearInterval(this.heartbeat);
		this.waiting.clear();
		this.runId = input.runId;
		this.ownerId = randomUUID().toLowerCase();
		this.admitResume = input.admitResume;
		this.latest = capture(input.tree, input.state);
		const now = new Date().toISOString();
		const progress = progressFor(this.latest, this.waiting, new Set());
		await this.states.mutate(
			this.loopId,
			(current) => {
				const unresolved = current.messages.filter(isUnresolvedQuestion);
				if (unresolved.length > 0) {
					throw new Error(
						`loop ${this.loopId} has ${unresolved.length} unresolved question${unresolved.length === 1 ? "" : "s"}`,
					);
				}
				return {
					...current,
					runtime: {
						phase: "idle",
						progress,
						runId: input.runId,
						treeRevision: this.latest?.treeRevision,
						startedAt: now,
						updatedAt: now,
					},
				};
			},
			{
				create: () =>
					newLoopState(this.loopId, {
						phase: "idle",
						progress,
						runId: input.runId,
						treeRevision: this.latest?.treeRevision,
						startedAt: now,
						updatedAt: now,
					}),
			},
		);
		const ownerId = this.ownerId;
		this.unregister = this.router.register({
			loopId: this.loopId,
			runId: input.runId,
			ownerId,
			dispatch: async (command) => {
				if (!this.waiting.has(command.nodeId)) {
					throw new Error(`node ${command.nodeId} is not waiting in loop ${this.loopId}`);
				}
				const admit = this.admitResume;
				if (admit === undefined) throw new Error(`loop ${this.loopId} runtime is unavailable`);
				await admit(command);
				this.waiting.delete(command.nodeId);
				await this.resync();
			},
		});
		this.heartbeat = setInterval(() => void this.resync(), 10_000);
		this.heartbeat.unref?.();
		this.invalidate();
	}

	nodeStarted(input: {
		runId: string;
		id: NodeId;
		tree: Tree;
		state: RunState;
	}): void {
		if (input.runId !== this.runId) return;
		this.waiting.delete(input.id);
		this.latest = capture(input.tree, input.state);
		void this.enqueueSync();
	}

	async nodeWaiting(input: {
		runId: string;
		id: NodeId;
		agent: import("../tree.ts").AgentKind;
		tree: Tree;
		state: RunState;
		outcome: AgentOutcome;
	}): Promise<AgentInputRequestEvent> {
		if (input.runId !== this.runId) throw new Error(`stale run ${input.runId}`);
		await this.operation;
		this.latest = capture(input.tree, input.state);
		const processed = await this.runtime.processTurn({
			loopId: this.loopId,
			runId: input.runId,
			nodeId: input.id,
			agent: input.agent,
			result: input.outcome,
		});
		if (processed.recorded === undefined) {
			throw new Error(`node ${input.id} did not produce a complete input request`);
		}
		this.waiting.add(input.id);
		this.invalidate();
		return processed.recorded.event;
	}

	nodeFinished(input: { runId: string; id: NodeId; tree: Tree; state: RunState }): void {
		if (input.runId !== this.runId) return;
		this.waiting.delete(input.id);
		this.latest = capture(input.tree, input.state);
		void this.enqueueSync();
	}

	async resync(): Promise<void> {
		await this.enqueueSync();
	}

	async end(input: { runId: string; tree: Tree; state: RunState }): Promise<void> {
		if (input.runId !== this.runId) return;
		if (this.heartbeat !== undefined) clearInterval(this.heartbeat);
		this.heartbeat = undefined;
		this.unregister?.();
		this.unregister = undefined;
		this.admitResume = undefined;
		this.latest = capture(input.tree, input.state);
		await this.operation;
		await this.enqueue(async () => {
			const now = new Date().toISOString();
			await this.states.mutate(this.loopId, (current) => {
				if (current.runtime.runId !== input.runId) return undefined;
				const phase: LoopRuntimePhase =
					current.runtime.progress.running > 0 ? "interrupted" : current.runtime.phase;
				return {
					...current,
					runtime: {
						...current.runtime,
						phase,
						lease: undefined,
						updatedAt: now,
					},
				};
			});
		});
		this.runId = undefined;
		this.ownerId = undefined;
		this.latest = undefined;
		this.invalidate();
	}

	private enqueueSync(): Promise<void> {
		const snapshot = this.latest;
		const runId = this.runId;
		const ownerId = this.ownerId;
		const waiting = new Set(this.waiting);
		if (snapshot === undefined || runId === undefined || ownerId === undefined) {
			return Promise.resolve();
		}
		return this.enqueue(async () => {
			const now = new Date().toISOString();
			await this.states.mutate(this.loopId, (current) => {
				if (current.runtime.runId !== runId) throw new Error(`loop ${this.loopId} changed runs`);
				const dispatching = new Set(
					current.messages
						.filter((message) => message.state === "dispatching")
						.map((message) => message.nodeId),
				);
				const progress = progressFor(snapshot, waiting, dispatching);
				const phase = phaseFor(progress);
				const lease =
					phase === "running"
						? {
								ownerId,
								acquiredAt:
									current.runtime.lease?.ownerId === ownerId
										? current.runtime.lease.acquiredAt
										: now,
								heartbeatAt: now,
							}
						: undefined;
				return {
					...current,
					runtime: {
						...current.runtime,
						phase,
						progress,
						treeRevision: snapshot.treeRevision,
						lease,
						updatedAt: now,
						...(phase === "completed" || phase === "failed" ? { finishedAt: now } : {}),
					},
				};
			});
			this.invalidate();
		});
	}

	private enqueue(task: () => Promise<void>): Promise<void> {
		const next = this.operation.then(task, task);
		this.operation = next.catch(() => {});
		return next;
	}
}

function capture(tree: Tree, state: RunState): EngineSnapshot {
	return {
		treeRevision: treeRevision(tree),
		nodes: tree.nodes.map((node) => ({ id: node.id, status: state.statusOf(node.id) })),
	};
}

function progressFor(
	snapshot: EngineSnapshot,
	waiting: ReadonlySet<NodeId>,
	dispatching: ReadonlySet<NodeId>,
): LoopProgress {
	const progress: LoopProgress = {
		total: snapshot.nodes.length,
		pending: 0,
		running: 0,
		waiting: 0,
		completed: 0,
		failed: 0,
	};
	for (const node of snapshot.nodes) {
		if (dispatching.has(node.id)) progress.running += 1;
		else if (waiting.has(node.id)) progress.waiting += 1;
		else progress[node.status] += 1;
	}
	return progress;
}

function phaseFor(progress: LoopProgress): LoopRuntimePhase {
	if (progress.running > 0) return "running";
	if (progress.waiting > 0) return "waiting";
	if (progress.failed > 0) return "failed";
	if (progress.total > 0 && progress.completed === progress.total) return "completed";
	return "idle";
}
