import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, relative, resolve, sep } from "node:path";

import {
	compareQuestions,
	deriveLoopStatus,
	isUnresolvedQuestion,
	type LoopIssue,
	type LoopProgress,
	type LoopQuestionMessage,
	type LoopRefreshReason,
	type LoopRegistryEntry,
	type LoopRuntimePhase,
	type LoopRuntimeState,
	type LoopStateDocument,
	type LoopSummary,
	type LoopWorkspaceSnapshot,
	type LoopWorkspaceSource,
	type RegistryIssue,
} from "./contracts.ts";
import { LoopRegistryStore } from "./registry.ts";
import {
	LoopStateStore,
	emptyProgress,
	leaseDisposition,
	newLoopState,
} from "./state.ts";
import { statePathFor } from "../run.ts";
import { Tree } from "../tree.ts";

export interface LoopWorkspaceOptions {
	now?: () => Date;
	persistLegacyRegistry?: boolean;
	persistLegacyState?: boolean;
}

interface LoopLoadResult {
	summary: LoopSummary;
	messages: LoopQuestionMessage[];
	/** Only fully parsed tree/state data may replace the recovery cache. */
	cacheable?: boolean;
}

/**
 * Model-level snapshot source. Refresh observes files and never calls the
 * scheduler; generation guards prevent an older scan replacing a newer one.
 */
export class LoopWorkspace implements LoopWorkspaceSource {
	readonly root: string;
	readonly registry: LoopRegistryStore;
	readonly states: LoopStateStore;
	private readonly now: () => Date;
	private readonly persistLegacyRegistry: boolean;
	private readonly persistLegacyState: boolean;
	private listeners = new Set<() => void>();
	private generation = 0;
	private snapshot: LoopWorkspaceSnapshot;
	private lastGoodLoops = new Map<string, LoopLoadResult>();

	constructor(root: string, options: LoopWorkspaceOptions = {}) {
		this.root = resolve(root);
		this.now = options.now ?? (() => new Date());
		this.persistLegacyRegistry = options.persistLegacyRegistry ?? true;
		this.persistLegacyState = options.persistLegacyState ?? true;
		this.registry = new LoopRegistryStore(this.root, { now: this.now });
		this.states = new LoopStateStore(this.root);
		this.snapshot = deepFreeze({
			revision: 0,
			root: this.root,
			loading: true,
			loops: [],
			messages: [],
			issues: [],
			refreshedAt: this.now().toISOString(),
		});
	}

	getSnapshot(): LoopWorkspaceSnapshot {
		return this.snapshot;
	}

	subscribe(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	async refresh(_reason: LoopRefreshReason = "manual"): Promise<void> {
		const generation = ++this.generation;
		let discovery = await this.registry.discover();
		const issues: RegistryIssue[] = discovery.issue === undefined ? [] : [discovery.issue];

		if (
			this.persistLegacyRegistry &&
			discovery.issue === undefined &&
			discovery.revision === 0 &&
			discovery.entries.length > 0
		) {
			try {
				await this.registry.register(discovery.entries[0]?.treePath ?? "");
				discovery = await this.registry.discover();
			} catch (error) {
				issues.push({ path: this.registry.path, message: errorMessage(error) });
			}
		}

		const loopResults = await Promise.all(
			discovery.entries.map((entry) => this.loadLoop(entry, generation)),
		);
		if (generation !== this.generation) return;
		for (const [index, result] of loopResults.entries()) {
			const entry = discovery.entries[index];
			if (entry !== undefined && result.cacheable) this.lastGoodLoops.set(entry.id, result);
		}
		this.snapshot = deepFreeze({
			revision: this.snapshot.revision + 1,
			root: this.root,
			loading: false,
			loops: loopResults.map((result) => result.summary),
			messages: loopResults.flatMap((result) => result.messages).sort(compareQuestions),
			issues,
			refreshedAt: this.now().toISOString(),
		});
		for (const listener of [...this.listeners]) {
			try {
				listener();
			} catch {
				// One consumer cannot prevent invalidation of the others.
			}
		}
	}

	private async loadLoop(
		entry: LoopRegistryEntry,
		generation: number,
	): Promise<LoopLoadResult> {
		const loadedAt = this.now().toISOString();
		let text: string;
		try {
			text = await readFile(entry.treePath, "utf8");
		} catch (error) {
			const issue: LoopIssue = {
				code: "missing-tree",
				message: `cannot read ${entry.treePath}: ${errorMessage(error)}`,
				recoverable: true,
			};
			return this.errorLoop(entry, loadedAt, issue, generation);
		}

		let tree: Tree;
		try {
			tree = Tree.fromToml(text);
		} catch (error) {
			const issue: LoopIssue = {
				code: "invalid-tree",
				message: errorMessage(error),
				recoverable: true,
			};
			return this.errorLoop(entry, loadedAt, issue, generation);
		}

		const revision = treeRevision(tree);
		let state: LoopStateDocument | undefined;
		try {
			state = await this.states.read(entry.id);
			if (state === undefined) {
				const cached = this.lastGoodLoops.get(entry.id);
				if (cached !== undefined) {
					const issue: LoopIssue = {
						code: "persistence",
						message: "the durable loop state file disappeared",
						recoverable: true,
					};
					return this.withLastGood(
						entry,
						{
							summary: summaryFor(
								this.root,
								entry,
								tree,
								loadedAt,
								emptyProgress(tree.nodes.length),
								issue,
							),
							messages: [],
						},
						issue,
					);
				}
				const migrated = await legacyRuntime(entry.treePath, tree, revision, loadedAt);
				state = newLoopState(entry.id, migrated.runtime);
				if (this.persistLegacyState) state = await this.states.create(state);
			}
		} catch (error) {
			const issue: LoopIssue = {
				code: "invalid-state",
				message: errorMessage(error),
				recoverable: true,
			};
			return this.withLastGood(entry, {
				summary: summaryFor(this.root, entry, tree, loadedAt, emptyProgress(tree.nodes.length), issue),
				messages: [],
			}, issue);
		}

		if (
			canRebaseDraftState(state) &&
			(state.runtime.treeRevision !== revision || state.runtime.progress.total !== tree.nodes.length)
		) {
			try {
				state = await this.states.mutate(
					entry.id,
					(current) => {
						if (generation !== this.generation) return undefined;
						if (!canRebaseDraftState(current)) return undefined;
						return {
							...current,
							runtime: {
								...current.runtime,
								treeRevision: revision,
								progress: emptyProgress(tree.nodes.length),
								updatedAt: loadedAt,
							},
						};
					},
					{ expectedRevision: state.revision },
				);
			} catch {
				// A concurrent runtime transition wins; the mismatch below is then
				// reported conservatively from the latest readable state.
				state = (await this.states.read(entry.id)) ?? state;
			}
		}
		let runtime = state.runtime;
		let issue = runtime.lastError;
		if (runtime.treeRevision !== undefined && runtime.treeRevision !== revision) {
			issue = {
				code: "invalid-state",
				message: "loop state belongs to a different tree revision",
				recoverable: true,
			};
		} else if (runtime.progress.total !== tree.nodes.length) {
			issue = {
				code: "invalid-state",
				message: "loop progress does not match the current tree",
				recoverable: true,
			};
		}
		const nodeIds = new Set(tree.nodes.map((node) => node.id));
		const ownerIsMissing = (message: LoopQuestionMessage, owner: LoopRuntimeState) =>
			!nodeIds.has(message.nodeId) || owner.runId !== message.runId;
		const staleMessages = state.messages.filter(
			(message) => isUnresolvedQuestion(message) && ownerIsMissing(message, runtime),
		);
		if (staleMessages.length > 0) {
			try {
				state = await this.persistStaleMessages(
					entry.id,
					new Set(staleMessages.map((message) => message.id)),
					"question owner run or node no longer exists",
					generation,
				);
				runtime = state.runtime;
			} catch (error) {
				issue = {
					code: "persistence",
					message: errorMessage(error),
					recoverable: true,
				};
			}
			const stillStale = state.messages.some(
				(message) => isUnresolvedQuestion(message) && ownerIsMissing(message, runtime),
			);
			if (stillStale && issue === undefined) {
				issue = {
					code: "invalid-state",
					message: "loop has a stale question whose run or node no longer exists",
					recoverable: true,
				};
			}
		}
		const lease = leaseDisposition(runtime.lease, this.now());
		const effectivePhase: LoopRuntimePhase =
			runtime.phase === "running" && lease !== "live" ? "interrupted" : runtime.phase;
		if (runtime.phase === "running" && lease !== "live") {
			issue = {
				code: "stale-runtime",
				message: "the active loop runtime lease expired",
				recoverable: true,
			};
		}
		const status = deriveLoopStatus({
			tree: "ready",
			runtime: effectivePhase,
			progress: runtime.progress,
			messages: state.messages,
			lease,
			...(issue === undefined ? {} : { issue }),
		});
		const unresolved = state.messages.filter(isUnresolvedQuestion);
		const result = {
			summary: {
				id: entry.id,
				name: displayName(tree, entry.treePath),
				treePath: entry.treePath,
				cwd: absoluteTreeCwd(this.root, entry.treePath, tree.cwd),
				status,
				progress: runtime.progress,
				unresolvedQuestions: unresolved.length,
				updatedAt: runtime.updatedAt,
				...(issue === undefined ? {} : { issue }),
			},
			messages: unresolved,
			cacheable: true,
		};
		return result;
	}

	private async errorLoop(
		entry: LoopRegistryEntry,
		updatedAt: string,
		issue: LoopIssue,
		generation: number,
	): Promise<LoopLoadResult> {
		let messages: LoopQuestionMessage[] = [];
		let progress = emptyProgress();
		const cached = this.lastGoodLoops.get(entry.id);
		try {
			let state = await this.states.read(entry.id);
			if (state !== undefined) {
				if (issue.code === "missing-tree") {
					const ids = new Set(
						state.messages.filter(isUnresolvedQuestion).map((message) => message.id),
					);
					if (ids.size > 0) {
						state = await this.persistStaleMessages(
							entry.id,
							ids,
							"question owner tree no longer exists",
							generation,
						);
					}
				}
				messages = state.messages.filter(isUnresolvedQuestion);
				progress = state.runtime.progress;
				updatedAt = state.runtime.updatedAt;
			}
		} catch {
			if (cached !== undefined) {
				messages = cached.messages;
				progress = cached.summary.progress;
				updatedAt = cached.summary.updatedAt;
			}
		}
		return {
			summary: {
				id: entry.id,
				name: cached?.summary.name ?? filenameName(entry.treePath),
				treePath: entry.treePath,
				cwd: cached?.summary.cwd ?? this.root,
				status: "error",
				progress,
				unresolvedQuestions: messages.length,
				updatedAt,
				issue,
			},
			messages,
		};
	}

	private withLastGood(
		entry: LoopRegistryEntry,
		fallback: LoopLoadResult,
		issue: LoopIssue,
	): LoopLoadResult {
		const cached = this.lastGoodLoops.get(entry.id);
		if (cached === undefined) return fallback;
		return {
			summary: { ...cached.summary, status: "error", issue },
			messages: cached.messages,
		};
	}

	private async persistStaleMessages(
		loopId: string,
		messageIds: ReadonlySet<string>,
		reason: string,
		generation: number,
	): Promise<LoopStateDocument> {
		return this.states.mutate(loopId, (current) => {
			if (generation !== this.generation) return undefined;
			let changed = false;
			const timestamp = this.now().toISOString();
			const messages = current.messages.map((message) => {
				if (
					!messageIds.has(message.id) ||
					message.state === "answered" ||
					message.state === "stale"
				) {
					return message;
				}
				changed = true;
				return {
					...message,
					state: "stale" as const,
					revision: message.revision + 1,
					updatedAt: timestamp,
					error: reason,
				};
			});
			return changed
				? { ...current, runtime: { ...current.runtime, updatedAt: timestamp }, messages }
				: undefined;
		});
	}
}

export interface LegacyRuntimeProjection {
	runtime: LoopRuntimeState;
	hadSidecar: boolean;
}

/** Tolerant, read-only projection of the existing adjacent run sidecar. */
export async function legacyRuntime(
	treePath: string,
	tree: Tree,
	treeRevisionValue: string,
	updatedAt: string,
): Promise<LegacyRuntimeProjection> {
	let text: string;
	try {
		text = await readFile(statePathFor(treePath), "utf8");
	} catch (error) {
		if (errorCode(error) === "ENOENT") {
			return {
				hadSidecar: false,
				runtime: {
					phase: "idle",
					progress: emptyProgress(tree.nodes.length),
					treeRevision: treeRevisionValue,
					updatedAt,
				},
			};
		}
		throw error;
	}
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch (error) {
		throw new Error(`invalid legacy run sidecar JSON: ${errorMessage(error)}`);
	}
	if (!isRecord(value)) throw new Error("invalid legacy run sidecar: expected an object");
	const rawStatus = value["status"];
	if (rawStatus !== undefined && !isRecord(rawStatus)) {
		throw new Error("invalid legacy run sidecar: status must be an object");
	}
	const status = isRecord(rawStatus) ? rawStatus : {};
	const progress: LoopProgress = {
		total: tree.nodes.length,
		pending: 0,
		running: 0,
		waiting: 0,
		completed: 0,
		failed: 0,
	};
	for (const node of tree.nodes) {
		const value = status[node.id];
		switch (value) {
			case "completed":
				progress.completed += 1;
				break;
			case "failed":
				progress.failed += 1;
				break;
			case "running":
				progress.running += 1;
				break;
			case "waiting":
				progress.waiting += 1;
				break;
			default:
				progress.pending += 1;
				break;
		}
	}
	let phase: LoopRuntimePhase = "idle";
	if (progress.failed > 0) phase = "failed";
	else if (progress.running > 0 || progress.waiting > 0) phase = "interrupted";
	else if (progress.total > 0 && progress.completed === progress.total) phase = "completed";
	return {
		hadSidecar: true,
		runtime: {
			phase,
			progress,
			treeRevision: treeRevisionValue,
			updatedAt,
			...(phase === "completed" || phase === "failed" ? { finishedAt: updatedAt } : {}),
		},
	};
}

export function treeRevision(tree: Tree): string {
	return createHash("sha256").update(tree.toToml()).digest("hex");
}

function canRebaseDraftState(state: LoopStateDocument): boolean {
	const progress = state.runtime.progress;
	return (
		state.runtime.phase === "idle" &&
		state.messages.length === 0 &&
		progress.pending === progress.total &&
		progress.running === 0 &&
		progress.waiting === 0 &&
		progress.completed === 0 &&
		progress.failed === 0
	);
}

function summaryFor(
	root: string,
	entry: LoopRegistryEntry,
	tree: Tree,
	updatedAt: string,
	progress: LoopProgress,
	issue: LoopIssue,
): LoopSummary {
	return {
		id: entry.id,
		name: displayName(tree, entry.treePath),
		treePath: entry.treePath,
		cwd: absoluteTreeCwd(root, entry.treePath, tree.cwd),
		status: "error",
		progress,
		unresolvedQuestions: 0,
		updatedAt,
		issue,
	};
}

function displayName(tree: Tree, path: string): string {
	return tree.title?.trim() || filenameName(path);
}

function filenameName(path: string): string {
	const name = basename(path);
	const extension = extname(name);
	return extension === "" ? name : name.slice(0, -extension.length);
}

function absoluteTreeCwd(root: string, treePath: string, cwd: string): string {
	if (isAbsolute(cwd)) return resolve(cwd);
	// Existing CLI behavior applies -C as the workspace root; tree-relative cwd
	// remains useful for externally registered trees.
	const fromRoot = relative(root, treePath);
	const beneathRoot =
		fromRoot !== ".." && !fromRoot.startsWith(`..${sep}`) && !isAbsolute(fromRoot);
	return resolve(beneathRoot ? root : dirname(treePath), cwd);
}

/** Snapshots contain only plain data, so recursively freezing is small and exact. */
function deepFreeze<T>(value: T): T {
	if (typeof value !== "object" || value === null || Object.isFrozen(value)) return value;
	for (const child of Object.values(value)) deepFreeze(child);
	return Object.freeze(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorCode(error: unknown): string | undefined {
	return typeof error === "object" && error !== null && "code" in error
		? String((error as { code?: unknown }).code)
		: undefined;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
