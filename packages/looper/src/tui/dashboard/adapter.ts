// Adapter boundary between the dashboard shell and the multi-loop model.
//
// The dashboard deliberately does not know how loops are discovered, parsed,
// persisted, refreshed, or resumed. Integration supplies those operations via
// the published workspace source plus this read-only "open in the existing
// editor" projection.

import { readFile } from "node:fs/promises";

import type {
	LoopId,
	LoopWorkspaceSnapshot,
	LoopWorkspaceSource,
} from "../../multi-loop/contracts.ts";
import { MultiLoopEnginePlatform } from "../../multi-loop/engine.ts";
import type {
	RetryQuestionInput,
	SubmitQuestionInput,
	SubmitQuestionResult,
} from "../../multi-loop/questions.ts";
import { LoopQuestionService, LoopResumeRouter } from "../../multi-loop/questions.ts";
import { LoopWorkspace, type LoopWorkspaceOptions } from "../../multi-loop/workspace.ts";
import { Tree, type AgentKind } from "../../tree.ts";
import type { EnginePlatform } from "../../run.ts";

export interface DashboardLoopTarget {
	tree: Tree;
	path: string | undefined;
	defaultAgent: AgentKind;
	/** Opening a card selects a view; it never starts or resumes a run. */
	screen?: "editor" | "runner";
	/** Present only for loops owned by the durable dashboard workspace. */
	platform?: EnginePlatform;
}

export interface LoopDashboardAdapter extends LoopWorkspaceSource {
	openLoop(loopId: LoopId): Promise<DashboardLoopTarget>;
	/** Persist an answer and admit it to the exact live runtime when available. */
	submitAnswer?(input: SubmitQuestionInput): Promise<SubmitQuestionResult>;
	/** Retry only the durable answer already attached to a failed dispatch. */
	retryAnswer?(input: RetryQuestionInput): Promise<SubmitQuestionResult>;
	dispose?(): void;
}

/**
 * Production adapter. The model owns discovery, persistence, status recovery,
 * question CAS, and resume routing; the dashboard receives immutable snapshots.
 */
export class WorkspaceLoopDashboardAdapter implements LoopDashboardAdapter {
	readonly workspace: LoopWorkspace;
	readonly resumeRouter: LoopResumeRouter;
	readonly questions: LoopQuestionService;
	private readonly platforms = new Map<LoopId, MultiLoopEnginePlatform>();

	constructor(root: string, options: LoopWorkspaceOptions = {}) {
		this.workspace = new LoopWorkspace(root, options);
		this.resumeRouter = new LoopResumeRouter();
		this.questions = new LoopQuestionService(this.workspace.states, this.resumeRouter, options);
	}

	getSnapshot = (): LoopWorkspaceSnapshot => this.workspace.getSnapshot();

	refresh = (reason?: Parameters<LoopWorkspace["refresh"]>[0]): Promise<void> =>
		this.workspace.refresh(reason);

	subscribe = (listener: () => void): (() => void) => this.workspace.subscribe(listener);

	async openLoop(loopId: LoopId): Promise<DashboardLoopTarget> {
		const summary = this.workspace.getSnapshot().loops.find((loop) => loop.id === loopId);
		if (summary === undefined) throw new Error(`loop ${loopId} is no longer registered`);
		let text: string;
		try {
			text = await readFile(summary.treePath, "utf8");
		} catch (error) {
			throw new Error(`cannot read ${summary.treePath}: ${errorText(error)}`);
		}
		const tree = Tree.fromToml(text);
		// The workspace resolves a relative tree cwd against the registry root.
		// Use that same absolute cwd in the existing editor/runner.
		tree.cwd = summary.cwd;
		let platform = this.platforms.get(loopId);
		if (platform === undefined) {
			platform = new MultiLoopEnginePlatform(
				loopId,
				this.workspace.states,
				this.questions,
				this.resumeRouter,
				() => void this.workspace.refresh("runtime-event"),
			);
			this.platforms.set(loopId, platform);
		}
		return { tree, path: summary.treePath, defaultAgent: tree.agent, platform };
	}

	async submitAnswer(input: SubmitQuestionInput): Promise<SubmitQuestionResult> {
		try {
			return await this.questions.submitAnswer(input);
		} finally {
			await this.platforms.get(input.loopId)?.resync();
			await this.workspace.refresh("answer");
		}
	}

	async retryAnswer(input: RetryQuestionInput): Promise<SubmitQuestionResult> {
		try {
			return await this.questions.retryAnswer(input);
		} finally {
			await this.platforms.get(input.loopId)?.resync();
			await this.workspace.refresh("answer");
		}
	}
}

export function workspaceLoopDashboardAdapter(
	root: string,
	options: LoopWorkspaceOptions = {},
): WorkspaceLoopDashboardAdapter {
	return new WorkspaceLoopDashboardAdapter(root, options);
}

/**
 * Small non-persistent adapter retained for isolated shells and fixtures. The
 * production no-command route uses WorkspaceLoopDashboardAdapter above.
 */
export function emptyLoopDashboardAdapter(root: string): LoopDashboardAdapter {
	let snapshot = emptySnapshot(root, true, 0);
	const listeners = new Set<() => void>();
	return {
		getSnapshot: () => snapshot,
		subscribe: (listener) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		refresh: async () => {
			if (!snapshot.loading) return;
			snapshot = emptySnapshot(root, false, snapshot.revision + 1);
			for (const listener of listeners) listener();
		},
		openLoop: async (loopId) => {
			throw new Error(`loop ${loopId} is not available in this workspace snapshot`);
		},
	};
}

function emptySnapshot(root: string, loading: boolean, revision: number): LoopWorkspaceSnapshot {
	return Object.freeze({
		revision,
		root,
		loading,
		loops: Object.freeze([]),
		messages: Object.freeze([]),
		issues: Object.freeze([]),
		refreshedAt: new Date().toISOString(),
	});
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
