// The data model: a flat graph of prompt nodes wired together by `blockers`.
//
// This module is pure (no IO besides parsing/serializing TOML text) so it reads
// top to bottom. A node runs once every node in its `blockers` list has finished;
// that single field expresses sequences, parallel fan-out, and joins.

import { parse as parseToml, stringify as stringifyToml } from "smol-toml";

import type { JsonValue } from "./agent/types.ts";
import {
	defaultEngagement,
	engagementEquals,
	engagementFromWire,
	engagementToWire,
	type EngagementStrategy,
} from "./engagement.ts";

/**
 * A short, public node id (`"1"`, `"2"`, ... `"10"`). Users reference these as
 * blockers and inside prompts, so they are kept as small as possible.
 */
export type NodeId = string;

/**
 * A blocker can be a concrete node id, or the `"all"` sentinel. `all` means:
 * run after every node not downstream from this node has completed.
 */
export type Blocker = string;

export const ALL_BLOCKER: Blocker = "all";

export function blockerNode(blocker: Blocker): NodeId | undefined {
	return blocker === ALL_BLOCKER ? undefined : blocker;
}

export function blockerIsAll(blocker: Blocker): boolean {
	return blocker === ALL_BLOCKER;
}

/** Sandbox policy passed straight through to the agent CLI (`--sandbox` value). */
export type SandboxMode = "workspace-write" | "read-only" | "danger-full-access";

export const DEFAULT_SANDBOX: SandboxMode = "workspace-write";

const SANDBOX_MODES: readonly SandboxMode[] = ["workspace-write", "read-only", "danger-full-access"];

/** Which backend CLI drives a node. */
export type AgentKind = "codex" | "cursor" | "claude";

export const DEFAULT_AGENT: AgentKind = "codex";

const AGENT_KINDS: readonly AgentKind[] = ["codex", "cursor", "claude"];

/** Cycle order used by the editor's per-node agent override; wraps claude -> codex. */
export function nextAgentKind(kind: AgentKind): AgentKind {
	switch (kind) {
		case "codex":
			return "cursor";
		case "cursor":
			return "claude";
		case "claude":
			return "codex";
	}
}

export interface CodexConfig {
	model?: string;
	effort?: string;
}

export interface CursorConfig {
	model?: string;
}

export interface ClaudeConfig {
	model?: string;
	effort?: string;
	fallbackModels: string[];
}

export interface AgentConfigs {
	codex: CodexConfig;
	cursor: CursorConfig;
	claude: ClaudeConfig;
}

export const defaultAgentConfigs = (): AgentConfigs => ({
	codex: {},
	cursor: {},
	claude: { fallbackModels: [] },
});

/** After a node runs, optionally review its output and re-run on a `revise` verdict. */
export interface ReviewPolicy {
	maxRetries: number;
	instructions?: string;
}

export const DEFAULT_MAX_RETRIES = 2;

export const defaultReviewPolicy = (): ReviewPolicy => ({ maxRetries: DEFAULT_MAX_RETRIES });

/** Declared output type for a workflow variable. */
export type VariableType = "text" | "integer" | "number" | "boolean" | "json";

const VARIABLE_TYPES: readonly VariableType[] = ["text", "integer", "number", "boolean", "json"];

export function nextVariableType(kind: VariableType): VariableType {
	const index = VARIABLE_TYPES.indexOf(kind);
	return VARIABLE_TYPES[(index + 1) % VARIABLE_TYPES.length] as VariableType;
}

/**
 * Whether a JSON value satisfies this declared type. The single source of
 * truth for variable typing, used by both validation and run-time checks.
 */
export function variableTypeAccepts(kind: VariableType, value: JsonValue): boolean {
	switch (kind) {
		case "text":
			return typeof value === "string";
		case "integer":
			return typeof value === "number" && Number.isInteger(value);
		case "number":
			return typeof value === "number";
		case "boolean":
			return typeof value === "boolean";
		case "json":
			return true;
	}
}

/**
 * A tree-level value computed after a run settles. `prompt` describes how the
 * agent should derive the value from the completed workflow and repository.
 */
export interface Variable {
	name: string;
	kind: VariableType;
	prompt: string;
}

/**
 * What kind of block a node represents. Prompt blocks engage an agent; control
 * blocks mutate scheduler state without calling an agent.
 */
export type BlockType = "prompt" | "goto" | "if" | "switch";

const BLOCK_TYPES: readonly BlockType[] = ["prompt", "goto", "if", "switch"];

/** One exact-value branch for a switch control block. */
export interface SwitchCase {
	value: JsonValue;
	target: NodeId;
}

/** A single block plus the nodes that must finish before it runs. */
export interface Node {
	id: NodeId;
	blockType: BlockType;
	blockers: Blocker[];
	gotoTarget?: NodeId;
	condition?: string;
	thenTarget?: NodeId;
	elseTarget?: NodeId;
	switchRef?: string;
	switchCases: SwitchCase[];
	defaultTarget?: NodeId;
	title?: string;
	prompt: string;
	engagement: EngagementStrategy;
	agent?: AgentKind;
	review?: ReviewPolicy;
}

/** A prompt node with the given id and blockers; every other field defaults. */
export function newNode(id: NodeId, blockers: Blocker[] = []): Node {
	return {
		id,
		blockType: "prompt",
		blockers,
		switchCases: [],
		prompt: "",
		engagement: defaultEngagement(),
	};
}

function newGoto(id: NodeId, blockers: Blocker[], target: NodeId): Node {
	return { ...newNode(id, blockers), blockType: "goto", gotoTarget: target };
}

function newIf(id: NodeId, blockers: Blocker[], condition: string, target: NodeId): Node {
	return { ...newNode(id, blockers), blockType: "if", condition, thenTarget: target };
}

function newSwitch(id: NodeId, blockers: Blocker[], switchRef: string): Node {
	return { ...newNode(id, blockers), blockType: "switch", switchRef };
}

/** A short label for cards/lists: the title if present, else a prompt preview. */
export function nodeLabel(node: Node): string {
	if (node.title !== undefined && node.title.trim() !== "") {
		return node.title;
	}
	if (node.blockType !== "prompt") {
		return controlLabel(node);
	}
	const preview = [...node.prompt.trim()].slice(0, 40).join("");
	return preview === "" ? "(empty)" : preview;
}

export function controlLabel(node: Node): string {
	switch (node.blockType) {
		case "prompt":
			return "prompt";
		case "goto":
			return node.gotoTarget !== undefined ? `goto ${node.gotoTarget}` : "goto ?";
		case "if": {
			const condition = node.condition ?? "?";
			const then = node.thenTarget ?? "continue";
			const otherwise = node.elseTarget !== undefined ? ` else ${node.elseTarget}` : "";
			return `if ${condition} then ${then}${otherwise}`;
		}
		case "switch":
			return `switch ${node.switchRef ?? "?"}`;
	}
}

export const DEFAULT_CWD = ".";
export const DEFAULT_CONTEXT_WINDOW = 200_000;
export const DEFAULT_INJECT_BUDGET = 8_000;
export const DEFAULT_MAX_GOTO_ITERATIONS = 10;

/** Result of `Tree.layout()`: each node's (column, row). */
export interface GraphLayout {
	positions: Map<NodeId, [number, number]>;
	cols: number;
}

/** The whole graph plus the global run settings. */
export class Tree {
	title: string | undefined = undefined;
	cwd: string = DEFAULT_CWD;
	sandbox: SandboxMode = DEFAULT_SANDBOX;
	contextWindow: number = DEFAULT_CONTEXT_WINDOW;
	/**
	 * Max characters of upstream output injected into a node before it is
	 * compacted by the agent. Keeps joins from blowing the context window.
	 */
	injectBudget: number = DEFAULT_INJECT_BUDGET;
	/**
	 * Guardrail for unconditional goto blocks. A goto that fires more than this
	 * in one run fails loudly instead of spinning forever.
	 */
	maxGotoIterations: number = DEFAULT_MAX_GOTO_ITERATIONS;
	agent: AgentKind = DEFAULT_AGENT;
	agentConfigs: AgentConfigs = defaultAgentConfigs();
	/**
	 * Run each node in its own git worktree (when the cwd is a clean repo and the
	 * sandbox allows writes). Off => all nodes share `cwd`.
	 */
	worktrees = true;
	variables: Variable[] = [];
	nodes: Node[] = [];

	clone(): Tree {
		const tree = new Tree();
		tree.title = this.title;
		tree.cwd = this.cwd;
		tree.sandbox = this.sandbox;
		tree.contextWindow = this.contextWindow;
		tree.injectBudget = this.injectBudget;
		tree.maxGotoIterations = this.maxGotoIterations;
		tree.agent = this.agent;
		tree.agentConfigs = structuredClone(this.agentConfigs);
		tree.worktrees = this.worktrees;
		tree.variables = structuredClone(this.variables);
		tree.nodes = structuredClone(this.nodes);
		return tree;
	}

	// --- lookups -----------------------------------------------------------

	get(id: NodeId): Node | undefined {
		return this.nodes.find((n) => n.id === id);
	}

	/** Smallest unused positive integer rendered as a string. */
	nextId(): NodeId {
		for (let n = 1; ; n++) {
			const candidate = String(n);
			if (this.get(candidate) === undefined) return candidate;
		}
	}

	/** Resolve a user-typed key to a node id: exact id first, then exact title. */
	resolve(key: string): NodeId | undefined {
		const trimmed = key.trim();
		if (this.get(trimmed) !== undefined) return trimmed;
		return this.nodes.find((n) => n.title === trimmed)?.id;
	}

	// --- validation --------------------------------------------------------

	/** True when the `blockers` relation forms a DAG. Guards every structural edit. */
	isAcyclic(): boolean {
		const VISITING = 1;
		const DONE = 2;
		const marks = new Map<NodeId, number>();

		const visit = (id: NodeId): boolean => {
			const mark = marks.get(id);
			if (mark === DONE) return true;
			if (mark === VISITING) return false;
			marks.set(id, VISITING);
			const node = this.get(id);
			if (node !== undefined) {
				for (const blocker of node.blockers) {
					const blockerId = blockerNode(blocker);
					if (blockerId !== undefined && !visit(blockerId)) return false;
				}
			}
			marks.set(id, DONE);
			return true;
		};

		return this.nodes.every((n) => visit(n.id));
	}

	/** Every blocker references an existing node. */
	blockersExist(): boolean {
		return this.nodes.every((n) =>
			n.blockers.every((b) => {
				const id = blockerNode(b);
				return id === undefined || this.get(id) !== undefined;
			}),
		);
	}

	validate(): void {
		if (!this.blockersExist()) {
			throw new Error("a node references a blocker that does not exist");
		}
		this.validateVariables();
		this.validateControlBlocks();
		if (!this.isAcyclic()) {
			throw new Error("the blocker graph contains a cycle");
		}
	}

	/** Variables are referenced as `%name`, so keep names simple and unique. */
	validateVariables(): void {
		const names = new Set<string>();
		for (const variable of this.variables) {
			if (!isVariableName(variable.name)) {
				throw new Error(
					`invalid variable name \`${variable.name}\`: use letters, numbers, and \`_\`, starting with a letter or \`_\``,
				);
			}
			if (names.has(variable.name)) {
				throw new Error(`duplicate variable \`${variable.name}\``);
			}
			names.add(variable.name);
		}
	}

	private validateControlBlocks(): void {
		const variableTypes = new Map<string, VariableType>(
			this.variables.map((variable) => [variable.name, variable.kind]),
		);

		for (const node of this.nodes) {
			// No node may carry fields owned by a different block type; checked once
			// here so each arm below only validates its own type's fields.
			if (hasForeignControlFields(node)) {
				throw new Error(
					`${node.blockType} node \`${node.id}\` has fields belonging to another block type; remove them or change \`type\``,
				);
			}
			switch (node.blockType) {
				case "prompt":
					break;
				case "goto": {
					const target = node.gotoTarget;
					if (target === undefined) {
						throw new Error(`goto node \`${node.id}\` is missing goto_target`);
					}
					this.validateJumpTarget(node, "goto_target", target);
					break;
				}
				case "if": {
					const condition = node.condition?.trim() !== "" ? node.condition : undefined;
					if (condition === undefined) {
						throw new Error(`if node \`${node.id}\` is missing condition`);
					}
					this.validateVariableReference(node.id, "condition", condition, variableTypes, "boolean");
					if (node.thenTarget === undefined && node.elseTarget === undefined) {
						throw new Error(`if node \`${node.id}\` must set then_target or else_target`);
					}
					if (node.thenTarget !== undefined) {
						this.validateJumpTarget(node, "then_target", node.thenTarget);
					}
					if (node.elseTarget !== undefined) {
						this.validateJumpTarget(node, "else_target", node.elseTarget);
					}
					break;
				}
				case "switch": {
					const switchRef = node.switchRef?.trim() !== "" ? node.switchRef : undefined;
					if (switchRef === undefined) {
						throw new Error(`switch node \`${node.id}\` is missing switch`);
					}
					const variableKind = this.validateVariableReference(
						node.id,
						"switch",
						switchRef,
						variableTypes,
						undefined,
					);
					if (node.switchCases.length === 0 && node.defaultTarget === undefined) {
						throw new Error(`switch node \`${node.id}\` must set switch_cases or default_target`);
					}
					const seenCases = new Set<string>();
					for (const switchCase of node.switchCases) {
						if (!variableTypeAccepts(variableKind, switchCase.value)) {
							throw new Error(
								`switch node \`${node.id}\` case \`${valueLabel(switchCase.value)}\` does not match ${variableKind} variable \`${switchRef}\``,
							);
						}
						const key = JSON.stringify(switchCase.value);
						if (seenCases.has(key)) {
							throw new Error(
								`switch node \`${node.id}\` has duplicate case \`${valueLabel(switchCase.value)}\``,
							);
						}
						seenCases.add(key);
						this.validateJumpTarget(node, "switch_cases.target", switchCase.target);
					}
					if (node.defaultTarget !== undefined) {
						this.validateJumpTarget(node, "default_target", node.defaultTarget);
					}
					break;
				}
			}
		}
	}

	private validateVariableReference(
		nodeId: NodeId,
		field: string,
		reference: string,
		variableTypes: Map<string, VariableType>,
		required: VariableType | undefined,
	): VariableType {
		const name = variableRefName(reference);
		if (name === undefined) {
			throw new Error(
				`node \`${nodeId}\` ${field} \`${reference.trim()}\` is invalid; expected \`%var_name\``,
			);
		}
		const kind = variableTypes.get(name);
		if (kind === undefined) {
			throw new Error(`node \`${nodeId}\` ${field} references unknown variable \`%${name}\``);
		}
		if (required !== undefined && kind !== required) {
			throw new Error(
				`node \`${nodeId}\` ${field} references ${kind} variable \`%${name}\`; expected ${required}`,
			);
		}
		return kind;
	}

	private validateJumpTarget(node: Node, field: string, target: NodeId): void {
		if (target === node.id) {
			throw new Error(`${node.blockType} node \`${node.id}\` ${field} cannot target itself`);
		}
		if (this.get(target) === undefined) {
			throw new Error(
				`${node.blockType} node \`${node.id}\` ${field} targets missing node \`${target}\``,
			);
		}
		const ancestors = this.ancestorsOf(node.id);
		if (!ancestors.includes(target)) {
			throw new Error(
				`${node.blockType} node \`${node.id}\` ${field} targets \`${target}\`, but control targets must be upstream blockers`,
			);
		}
	}

	// --- edit ops (all pure; the editor calls these) -----------------------

	/** Add a fresh root node (no blockers). Returns the new id. */
	addRoot(): NodeId {
		const id = this.nextId();
		this.nodes.push(newNode(id));
		return id;
	}

	/** Add a downstream node blocked by `selected`. Returns the new id. */
	addChild(selected: NodeId): NodeId {
		const id = this.nextId();
		this.nodes.push(newNode(id, [selected]));
		return id;
	}

	/**
	 * Insert a new node `N` between `selected` and its current blockers:
	 * `N` inherits `selected`'s blockers and `selected` becomes blocked only by `N`.
	 */
	addParent(selected: NodeId): NodeId | undefined {
		const node = this.get(selected);
		if (node === undefined) return undefined;
		const inherited = [...node.blockers];
		const id = this.nextId();
		this.nodes.push(newNode(id, inherited));
		node.blockers = [id];
		return id;
	}

	/** Add a node that shares `selected`'s blockers (a sibling). Returns the new id. */
	addSibling(selected: NodeId): NodeId {
		const blockers = [...(this.get(selected)?.blockers ?? [])];
		const id = this.nextId();
		this.nodes.push(newNode(id, blockers));
		return id;
	}

	/** Add a goto block directly after `selected`, targeting `selected`. */
	addGotoChild(selected: NodeId): NodeId | undefined {
		if (this.get(selected) === undefined) return undefined;
		const id = this.nextId();
		this.nodes.push(newGoto(id, [selected], selected));
		return id;
	}

	/** Add an if block directly after `selected`; its true branch loops to `selected`. */
	addIfChild(selected: NodeId): NodeId | undefined {
		if (this.get(selected) === undefined) return undefined;
		const id = this.nextId();
		this.nodes.push(newIf(id, [selected], "%", selected));
		return id;
	}

	/**
	 * Add a switch block after `selected`. Cases are explicit TOML data, so the
	 * new block starts invalid until at least one case or default is configured.
	 */
	addSwitchChild(selected: NodeId): NodeId | undefined {
		if (this.get(selected) === undefined) return undefined;
		const id = this.nextId();
		this.nodes.push(newSwitch(id, [selected], "%"));
		return id;
	}

	/**
	 * Add `blocker` to `node`. Throws if it would create a cycle or reference a
	 * missing/self node.
	 */
	addBlocker(node: NodeId, blocker: Blocker): void {
		const blockerId = blockerNode(blocker);
		if (blockerId !== undefined) {
			if (node === blockerId) throw new Error("a node cannot block itself");
			if (this.get(blockerId) === undefined) throw new Error(`no node \`${blockerId}\``);
		}
		const target = this.get(node);
		if (target === undefined) throw new Error(`no node \`${node}\``);
		if (target.blockers.includes(blocker)) return;
		target.blockers.push(blocker);
		if (!this.isAcyclic()) {
			target.blockers = target.blockers.filter((b) => b !== blocker);
			throw new Error("adding that blocker would create a cycle");
		}
	}

	removeBlocker(node: NodeId, blocker: Blocker): void {
		const target = this.get(node);
		if (target !== undefined) {
			target.blockers = target.blockers.filter((b) => b !== blocker);
		}
	}

	/** Move a node one visual row up inside its current layout column. */
	moveNodeUp(node: NodeId): boolean {
		const swapWith = this.visualRowNeighbor(node, -1);
		if (swapWith === undefined) return false;
		return this.swapNodeOrder(node, swapWith);
	}

	/** Move a node one visual row down inside its current layout column. */
	moveNodeDown(node: NodeId): boolean {
		const swapWith = this.visualRowNeighbor(node, 1);
		if (swapWith === undefined) return false;
		return this.swapNodeOrder(node, swapWith);
	}

	/**
	 * Outdent a node by replacing its single concrete blocker with that
	 * blocker's blockers. This mirrors outline editors: a child becomes a
	 * sibling of its parent.
	 */
	moveNodeLeft(node: NodeId): boolean {
		const current = this.get(node);
		if (current === undefined) throw new Error(`no node \`${node}\``);
		if (current.blockers.length === 0) return false;
		const [only] = current.blockers;
		const parent = current.blockers.length === 1 && only !== undefined ? blockerNode(only) : undefined;
		if (parent === undefined) {
			throw new Error("can only move left from one concrete blocker");
		}
		const parentNode = this.get(parent);
		if (parentNode === undefined) {
			throw new Error(`node \`${node}\` is blocked by missing node \`${parent}\``);
		}

		const before = current.blockers;
		current.blockers = [...parentNode.blockers];
		try {
			this.validateRewire();
		} catch (error) {
			current.blockers = before;
			throw error;
		}
		return true;
	}

	/**
	 * Indent a node under the previous visible node in the same column.
	 * This makes the grabbed node depend on that previous sibling.
	 */
	moveNodeRight(node: NodeId): boolean {
		const parent = this.visualRowNeighbor(node, -1);
		if (parent === undefined) return false;

		const current = this.get(node);
		if (current === undefined) throw new Error(`no node \`${node}\``);
		const before = current.blockers;
		current.blockers = [parent];
		try {
			this.validateRewire();
		} catch (error) {
			current.blockers = before;
			throw error;
		}
		return true;
	}

	private visualRowNeighbor(node: NodeId, delta: number): NodeId | undefined {
		const layout = this.layout();
		const position = layout.positions.get(node);
		if (position === undefined) return undefined;
		const [col, row] = position;
		const targetRow = row + delta;
		if (targetRow < 0) return undefined;
		for (const candidate of this.nodes) {
			const candidatePos = layout.positions.get(candidate.id);
			if (candidatePos !== undefined && candidatePos[0] === col && candidatePos[1] === targetRow) {
				return candidate.id;
			}
		}
		return undefined;
	}

	private swapNodeOrder(a: NodeId, b: NodeId): boolean {
		const aIndex = this.nodes.findIndex((node) => node.id === a);
		const bIndex = this.nodes.findIndex((node) => node.id === b);
		if (aIndex < 0 || bIndex < 0) return false;
		const aNode = this.nodes[aIndex] as Node;
		const bNode = this.nodes[bIndex] as Node;
		this.nodes[aIndex] = bNode;
		this.nodes[bIndex] = aNode;
		return true;
	}

	private validateRewire(): void {
		if (!this.blockersExist()) {
			throw new Error("a node references a blocker that does not exist");
		}
		if (!this.isAcyclic()) {
			throw new Error("the blocker graph contains a cycle");
		}
		this.validateRewireControlTargets();
	}

	private validateRewireControlTargets(): void {
		for (const node of this.nodes) {
			switch (node.blockType) {
				case "prompt":
					break;
				case "goto":
					if (node.gotoTarget !== undefined) {
						this.validateJumpTarget(node, "goto_target", node.gotoTarget);
					}
					break;
				case "if":
					if (node.thenTarget !== undefined) {
						this.validateJumpTarget(node, "then_target", node.thenTarget);
					}
					if (node.elseTarget !== undefined) {
						this.validateJumpTarget(node, "else_target", node.elseTarget);
					}
					break;
				case "switch":
					for (const switchCase of node.switchCases) {
						this.validateJumpTarget(node, "switch_cases.target", switchCase.target);
					}
					if (node.defaultTarget !== undefined) {
						this.validateJumpTarget(node, "default_target", node.defaultTarget);
					}
					break;
			}
		}
	}

	addVariable(): number {
		const name = this.nextVariableName();
		this.variables.push({ name, kind: "text", prompt: "" });
		return this.variables.length - 1;
	}

	deleteVariable(index: number): Variable | undefined {
		if (index >= this.variables.length) return undefined;
		return this.variables.splice(index, 1)[0];
	}

	cycleVariableType(index: number): VariableType | undefined {
		const variable = this.variables[index];
		if (variable === undefined) return undefined;
		variable.kind = nextVariableType(variable.kind);
		return variable.kind;
	}

	private nextVariableName(): string {
		for (let n = 1; ; n++) {
			const candidate = `var_${n}`;
			if (this.variables.every((variable) => variable.name !== candidate)) {
				return candidate;
			}
		}
	}

	/** Delete a batch of nodes and drop them from every remaining node's blockers. */
	deleteNodes(targets: NodeId[]): void {
		const targetSet = new Set(targets);
		this.nodes = this.nodes.filter((n) => !targetSet.has(n.id));
		for (const node of this.nodes) {
			node.blockers = node.blockers.filter((b) => {
				const id = blockerNode(b);
				return id === undefined || !targetSet.has(id);
			});
		}
	}

	/** Nodes that directly or indirectly depend on `root`. */
	descendantsOf(root: NodeId): NodeId[] {
		const seen = new Set<NodeId>();
		const descendants: NodeId[] = [];
		const frontier: NodeId[] = [root];

		while (frontier.length > 0) {
			const parent = frontier.pop() as NodeId;
			for (const node of this.nodes) {
				if (node.id !== root && node.blockers.includes(parent) && !seen.has(node.id)) {
					seen.add(node.id);
					frontier.push(node.id);
					descendants.push(node.id);
				}
			}
		}

		return descendants;
	}

	/**
	 * A runnable tree containing `root` and every downstream node. The selected
	 * root loses its blockers, and other nodes keep only blockers that remain in
	 * the derived tree.
	 */
	rootedAt(root: NodeId): Tree | undefined {
		if (this.get(root) === undefined) return undefined;

		const keep = new Set<NodeId>(this.descendantsOf(root));
		keep.add(root);

		const tree = this.clone();
		tree.nodes = tree.nodes.filter((node) => keep.has(node.id));
		for (const node of tree.nodes) {
			if (node.id === root) {
				node.blockers = [];
			} else {
				node.blockers = node.blockers.filter((blocker) => {
					const id = blockerNode(blocker);
					return id === undefined || keep.has(id);
				});
			}
		}
		return tree;
	}

	/** Concrete upstream nodes that `node` directly or indirectly waits for. */
	ancestorsOf(node: NodeId): NodeId[] {
		const seen = new Set<NodeId>();
		const ancestors: NodeId[] = [];
		const frontier: NodeId[] = [node];

		while (frontier.length > 0) {
			const child = frontier.pop() as NodeId;
			const childNode = this.get(child);
			if (childNode === undefined) continue;
			for (const parent of this.effectiveBlockers(childNode)) {
				if (!seen.has(parent)) {
					seen.add(parent);
					frontier.push(parent);
					ancestors.push(parent);
				}
			}
		}

		return ancestors;
	}

	/**
	 * Concrete upstream node ids for execution/context. `all` expands to every
	 * node except this node and nodes downstream from it, so checkpoint nodes can
	 * run at the end without waiting for their own children.
	 */
	effectiveBlockers(node: Node): NodeId[] {
		const ids: NodeId[] = [];
		for (const blocker of node.blockers) {
			const id = blockerNode(blocker);
			if (id !== undefined) ids.push(id);
		}

		if (node.blockers.some(blockerIsAll)) {
			const excluded = new Set<NodeId>(this.descendantsOf(node.id));
			excluded.add(node.id);
			for (const candidate of this.nodes) {
				if (!excluded.has(candidate.id) && !ids.includes(candidate.id)) {
					ids.push(candidate.id);
				}
			}
		}

		return ids;
	}

	/**
	 * Execution context injected into every node prompt so agents can see the
	 * whole graph, not just their local task.
	 */
	promptOutline(): string {
		let outline = "";
		const title = this.title?.trim();
		if (title !== undefined && title !== "") {
			outline += `tree title: ${this.title}\n\n`;
		}

		this.nodes.forEach((node, index) => {
			if (index > 0) outline += "\n";

			const blockers = node.blockers.length === 0 ? "none" : node.blockers.join(", ");

			outline += `<node id="${node.id}">\n`;
			outline += `type: ${node.blockType}\n`;
			outline += `title: ${node.title ?? ""}\n`;
			outline += `blockers: ${blockers}\n`;
			if (node.gotoTarget !== undefined) outline += `goto_target: ${node.gotoTarget}\n`;
			if (node.condition !== undefined) outline += `condition: ${node.condition}\n`;
			if (node.thenTarget !== undefined) outline += `then_target: ${node.thenTarget}\n`;
			if (node.elseTarget !== undefined) outline += `else_target: ${node.elseTarget}\n`;
			if (node.switchRef !== undefined) outline += `switch: ${node.switchRef}\n`;
			for (const switchCase of node.switchCases) {
				outline += `case ${valueLabel(switchCase.value)} -> ${switchCase.target}\n`;
			}
			if (node.defaultTarget !== undefined) outline += `default_target: ${node.defaultTarget}\n`;
			outline += "prompt:\n";
			outline += node.prompt.replace(/\s+$/, "");
			outline += "\n</node>\n";
		});

		return outline.replace(/\s+$/, "");
	}

	// --- layout (left-to-right layered DAG) --------------------------------

	/**
	 * Column/row coordinates so each node sits to the right of its rightmost
	 * blocker. Rows are packed greedily per column in insertion order.
	 */
	layout(): GraphLayout {
		const columns = new Map<NodeId, number>();
		for (const node of this.nodes) {
			this.columnOf(node.id, columns, []);
		}

		const perColumnRows = new Map<number, number>();
		const positions = new Map<NodeId, [number, number]>();
		for (const node of this.nodes) {
			const col = columns.get(node.id) ?? 0;
			const row = perColumnRows.get(col) ?? 0;
			positions.set(node.id, [col, row]);
			perColumnRows.set(col, row + 1);
		}

		let cols = 0;
		for (const [col] of positions.values()) {
			cols = Math.max(cols, col + 1);
		}
		return { positions, cols };
	}

	private columnOf(id: NodeId, memo: Map<NodeId, number>, stack: NodeId[]): number {
		const memoized = memo.get(id);
		if (memoized !== undefined) return memoized;
		if (stack.includes(id)) {
			return 0; // defensive: only possible if the DAG guard was bypassed
		}
		stack.push(id);
		const node = this.get(id);
		let col = 0;
		if (node !== undefined && node.blockers.length > 0) {
			let max = 0;
			for (const blocker of this.effectiveBlockers(node)) {
				max = Math.max(max, this.columnOf(blocker, memo, stack));
			}
			col = max + 1;
		}
		stack.pop();
		memo.set(id, col);
		return col;
	}

	// --- persistence -------------------------------------------------------

	/**
	 * Load a tree from TOML, resolving title-based blocker references to ids and
	 * validating the graph.
	 */
	static fromToml(text: string): Tree {
		let raw: Record<string, unknown>;
		try {
			raw = parseToml(text);
		} catch (error) {
			throw new Error(`invalid tree TOML: ${error instanceof Error ? error.message : error}`);
		}
		const tree = treeFromWire(raw);
		tree.normalizeReferences();
		tree.validate();
		return tree;
	}

	toToml(): string {
		return stringifyToml(treeToWire(this)) + "\n";
	}

	/**
	 * Node references may be written as ids or exact titles; rewrite titles to
	 * ids. Every referenced key is resolved up front through `resolve` (the
	 * single home for the id-or-title rule), then each field is rewritten in one
	 * mutable pass.
	 */
	private normalizeReferences(): void {
		const resolved = new Map<string, NodeId>();
		const record = (reference: NodeId | undefined) => {
			if (reference === undefined) return;
			const id = this.resolve(reference);
			if (id !== undefined) resolved.set(reference.trim(), id);
		};
		for (const node of this.nodes) {
			for (const blocker of node.blockers) record(blockerNode(blocker));
			record(node.gotoTarget);
			record(node.thenTarget);
			record(node.elseTarget);
			record(node.defaultTarget);
			for (const switchCase of node.switchCases) record(switchCase.target);
		}

		const resolve = (reference: NodeId): NodeId => resolved.get(reference.trim()) ?? reference;

		for (const node of this.nodes) {
			node.blockers = node.blockers.map((blocker) =>
				blockerIsAll(blocker) ? blocker : resolve(blocker),
			);
			if (node.gotoTarget !== undefined) node.gotoTarget = resolve(node.gotoTarget);
			if (node.thenTarget !== undefined) node.thenTarget = resolve(node.thenTarget);
			if (node.elseTarget !== undefined) node.elseTarget = resolve(node.elseTarget);
			if (node.defaultTarget !== undefined) node.defaultTarget = resolve(node.defaultTarget);
			for (const switchCase of node.switchCases) {
				switchCase.target = resolve(switchCase.target);
			}
		}
	}
}

// --- wire (TOML) form ------------------------------------------------------

type WireTable = Record<string, unknown>;

function asTable(value: unknown, what: string): WireTable {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new Error(`invalid tree TOML: ${what} must be a table`);
	}
	return value as WireTable;
}

function optionalString(table: WireTable, key: string): string | undefined {
	const value = table[key];
	if (value === undefined) return undefined;
	if (typeof value !== "string") throw new Error(`invalid tree TOML: \`${key}\` must be a string`);
	return value;
}

function optionalNumber(table: WireTable, key: string): number | undefined {
	const value = table[key];
	if (value === undefined) return undefined;
	if (typeof value !== "number" || !Number.isFinite(value)) {
		throw new Error(`invalid tree TOML: \`${key}\` must be a number`);
	}
	return value;
}

function optionalBool(table: WireTable, key: string): boolean | undefined {
	const value = table[key];
	if (value === undefined) return undefined;
	if (typeof value !== "boolean") throw new Error(`invalid tree TOML: \`${key}\` must be a boolean`);
	return value;
}

function stringArray(table: WireTable, key: string): string[] | undefined {
	const value = table[key];
	if (value === undefined) return undefined;
	if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
		throw new Error(`invalid tree TOML: \`${key}\` must be an array of strings`);
	}
	return value as string[];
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
			`invalid tree TOML: \`${key}\` must be one of ${allowed.map((v) => `\`${v}\``).join(", ")}`,
		);
	}
	return value as T;
}

/** smol-toml may hand back Date objects for TOML datetimes; reject them as JSON. */
function toJsonValue(value: unknown, what: string): JsonValue {
	if (value === null || typeof value === "boolean" || typeof value === "string") return value;
	if (typeof value === "number") {
		if (!Number.isFinite(value)) throw new Error(`invalid tree TOML: ${what} must be finite`);
		return value;
	}
	if (typeof value === "bigint") return Number(value);
	if (Array.isArray(value)) return value.map((item) => toJsonValue(item, what));
	if (typeof value === "object" && value !== undefined && value.constructor === Object) {
		const out: { [key: string]: JsonValue } = {};
		for (const [key, item] of Object.entries(value as WireTable)) {
			out[key] = toJsonValue(item, what);
		}
		return out;
	}
	throw new Error(`invalid tree TOML: ${what} has an unsupported value type`);
}

function nodeFromWire(raw: unknown, index: number): Node {
	const table = asTable(raw, `nodes[${index}]`);
	const id = optionalString(table, "id");
	if (id === undefined || id === "") {
		throw new Error(`invalid tree TOML: nodes[${index}] is missing \`id\``);
	}
	const node = newNode(id);
	node.blockType = enumValue(table, "type", BLOCK_TYPES) ?? "prompt";
	node.blockers = stringArray(table, "blockers") ?? [];
	node.gotoTarget = optionalString(table, "goto_target");
	node.condition = optionalString(table, "condition");
	node.thenTarget = optionalString(table, "then_target");
	node.elseTarget = optionalString(table, "else_target");
	node.switchRef = optionalString(table, "switch");
	node.defaultTarget = optionalString(table, "default_target");
	node.title = optionalString(table, "title");
	node.prompt = optionalString(table, "prompt") ?? "";
	if (table["engagement"] !== undefined) {
		node.engagement = engagementFromWire(table["engagement"]);
	}
	node.agent = enumValue(table, "agent", AGENT_KINDS);

	const switchCases = table["switch_cases"];
	if (switchCases !== undefined) {
		if (!Array.isArray(switchCases)) {
			throw new Error(`invalid tree TOML: node \`${id}\` switch_cases must be an array`);
		}
		node.switchCases = switchCases.map((raw, caseIndex) => {
			const caseTable = asTable(raw, `node \`${id}\` switch_cases[${caseIndex}]`);
			const target = optionalString(caseTable, "target");
			if (target === undefined) {
				throw new Error(`invalid tree TOML: node \`${id}\` switch_cases[${caseIndex}] is missing target`);
			}
			return {
				value: toJsonValue(caseTable["value"], `node \`${id}\` switch case value`),
				target,
			};
		});
	}

	const review = table["review"];
	if (review !== undefined) {
		const reviewTable = asTable(review, `node \`${id}\` review`);
		node.review = {
			maxRetries: optionalNumber(reviewTable, "max_retries") ?? DEFAULT_MAX_RETRIES,
			instructions: optionalString(reviewTable, "instructions"),
		};
	}

	return node;
}

function treeFromWire(raw: WireTable): Tree {
	const tree = new Tree();
	tree.title = optionalString(raw, "title");
	tree.cwd = optionalString(raw, "cwd") ?? DEFAULT_CWD;
	tree.sandbox = enumValue(raw, "sandbox", SANDBOX_MODES) ?? DEFAULT_SANDBOX;
	tree.contextWindow = optionalNumber(raw, "context_window") ?? DEFAULT_CONTEXT_WINDOW;
	tree.injectBudget = optionalNumber(raw, "inject_budget") ?? DEFAULT_INJECT_BUDGET;
	tree.maxGotoIterations = optionalNumber(raw, "max_goto_iterations") ?? DEFAULT_MAX_GOTO_ITERATIONS;
	tree.agent = enumValue(raw, "agent", AGENT_KINDS) ?? DEFAULT_AGENT;
	tree.worktrees = optionalBool(raw, "worktrees") ?? true;

	const agents = raw["agents"];
	if (agents !== undefined) {
		const agentsTable = asTable(agents, "agents");
		const configs = defaultAgentConfigs();
		if (agentsTable["codex"] !== undefined) {
			const codex = asTable(agentsTable["codex"], "agents.codex");
			configs.codex.model = optionalString(codex, "model");
			configs.codex.effort = optionalString(codex, "effort");
		}
		if (agentsTable["cursor"] !== undefined) {
			const cursor = asTable(agentsTable["cursor"], "agents.cursor");
			configs.cursor.model = optionalString(cursor, "model");
		}
		if (agentsTable["claude"] !== undefined) {
			const claude = asTable(agentsTable["claude"], "agents.claude");
			configs.claude.model = optionalString(claude, "model");
			configs.claude.effort = optionalString(claude, "effort");
			configs.claude.fallbackModels = stringArray(claude, "fallback_models") ?? [];
		}
		tree.agentConfigs = configs;
	}

	const variables = raw["variables"];
	if (variables !== undefined) {
		if (!Array.isArray(variables)) throw new Error("invalid tree TOML: variables must be an array");
		tree.variables = variables.map((raw, index) => {
			const table = asTable(raw, `variables[${index}]`);
			const name = optionalString(table, "name");
			const kind = enumValue(table, "type", VARIABLE_TYPES);
			if (name === undefined || kind === undefined) {
				throw new Error(`invalid tree TOML: variables[${index}] needs \`name\` and \`type\``);
			}
			return { name, kind, prompt: optionalString(table, "prompt") ?? "" };
		});
	}

	const nodes = raw["nodes"];
	if (nodes !== undefined) {
		if (!Array.isArray(nodes)) throw new Error("invalid tree TOML: nodes must be an array");
		tree.nodes = nodes.map((raw, index) => nodeFromWire(raw, index));
	}

	return tree;
}

function codexConfigIsEmpty(config: CodexConfig): boolean {
	return config.model === undefined && config.effort === undefined;
}

function cursorConfigIsEmpty(config: CursorConfig): boolean {
	return config.model === undefined;
}

function claudeConfigIsEmpty(config: ClaudeConfig): boolean {
	return config.model === undefined && config.effort === undefined && config.fallbackModels.length === 0;
}

function agentConfigsAreEmpty(configs: AgentConfigs): boolean {
	return (
		codexConfigIsEmpty(configs.codex) &&
		cursorConfigIsEmpty(configs.cursor) &&
		claudeConfigIsEmpty(configs.claude)
	);
}

function nodeToWire(node: Node): WireTable {
	// Scalar and inline keys first; smol-toml emits object-valued keys as
	// sub-tables, which must come after the node's own scalar keys.
	const wire: WireTable = { id: node.id };
	if (node.blockType !== "prompt") wire["type"] = node.blockType;
	if (node.blockers.length > 0) wire["blockers"] = node.blockers;
	if (node.gotoTarget !== undefined) wire["goto_target"] = node.gotoTarget;
	if (node.condition !== undefined) wire["condition"] = node.condition;
	if (node.thenTarget !== undefined) wire["then_target"] = node.thenTarget;
	if (node.elseTarget !== undefined) wire["else_target"] = node.elseTarget;
	if (node.switchRef !== undefined) wire["switch"] = node.switchRef;
	if (node.defaultTarget !== undefined) wire["default_target"] = node.defaultTarget;
	if (node.title !== undefined) wire["title"] = node.title;
	if (node.prompt !== "") wire["prompt"] = node.prompt;
	if (node.agent !== undefined) wire["agent"] = node.agent;
	wire["engagement"] = engagementToWire(node.engagement);
	if (node.switchCases.length > 0) {
		wire["switch_cases"] = node.switchCases.map((switchCase) => ({
			value: switchCase.value,
			target: switchCase.target,
		}));
	}
	if (node.review !== undefined) {
		const review: WireTable = { max_retries: node.review.maxRetries };
		if (node.review.instructions !== undefined) review["instructions"] = node.review.instructions;
		wire["review"] = review;
	}
	return wire;
}

function treeToWire(tree: Tree): WireTable {
	const wire: WireTable = {};
	if (tree.title !== undefined) wire["title"] = tree.title;
	wire["cwd"] = tree.cwd;
	wire["sandbox"] = tree.sandbox;
	wire["context_window"] = tree.contextWindow;
	wire["inject_budget"] = tree.injectBudget;
	wire["max_goto_iterations"] = tree.maxGotoIterations;
	wire["agent"] = tree.agent;
	wire["worktrees"] = tree.worktrees;

	if (!agentConfigsAreEmpty(tree.agentConfigs)) {
		const agents: WireTable = {};
		if (!codexConfigIsEmpty(tree.agentConfigs.codex)) {
			const codex: WireTable = {};
			if (tree.agentConfigs.codex.model !== undefined) codex["model"] = tree.agentConfigs.codex.model;
			if (tree.agentConfigs.codex.effort !== undefined) codex["effort"] = tree.agentConfigs.codex.effort;
			agents["codex"] = codex;
		}
		if (!cursorConfigIsEmpty(tree.agentConfigs.cursor)) {
			agents["cursor"] = { model: tree.agentConfigs.cursor.model };
		}
		if (!claudeConfigIsEmpty(tree.agentConfigs.claude)) {
			const claude: WireTable = {};
			if (tree.agentConfigs.claude.model !== undefined) claude["model"] = tree.agentConfigs.claude.model;
			if (tree.agentConfigs.claude.effort !== undefined) claude["effort"] = tree.agentConfigs.claude.effort;
			if (tree.agentConfigs.claude.fallbackModels.length > 0) {
				claude["fallback_models"] = tree.agentConfigs.claude.fallbackModels;
			}
			agents["claude"] = claude;
		}
		wire["agents"] = agents;
	}

	if (tree.variables.length > 0) {
		wire["variables"] = tree.variables.map((variable) => ({
			name: variable.name,
			type: variable.kind,
			prompt: variable.prompt,
		}));
	}

	wire["nodes"] = tree.nodes.map(nodeToWire);
	return wire;
}

// --- helpers ----------------------------------------------------------------

function hasGotoFields(node: Node): boolean {
	return node.gotoTarget !== undefined;
}

function hasIfFields(node: Node): boolean {
	return node.condition !== undefined || node.thenTarget !== undefined || node.elseTarget !== undefined;
}

function hasSwitchFields(node: Node): boolean {
	return node.switchRef !== undefined || node.switchCases.length > 0 || node.defaultTarget !== undefined;
}

/**
 * Whether `node` carries control fields owned by a block type other than its own
 * (e.g. a `goto_target` on an `if` node). Each block type owns exactly its group.
 */
function hasForeignControlFields(node: Node): boolean {
	const owned: Array<[BlockType, boolean]> = [
		["goto", hasGotoFields(node)],
		["if", hasIfFields(node)],
		["switch", hasSwitchFields(node)],
	];
	return owned.some(([owner, present]) => present && owner !== node.blockType);
}

export function valueLabel(value: JsonValue): string {
	if (typeof value === "string") return JSON.stringify(value);
	return JSON.stringify(value) ?? String(value);
}

export function variableRefName(reference: string): string | undefined {
	const trimmed = reference.trim();
	if (!trimmed.startsWith("%")) return undefined;
	const name = trimmed.slice(1);
	return isVariableName(name) ? name : undefined;
}

export function isVariableName(name: string): boolean {
	return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name);
}

export { engagementEquals };
