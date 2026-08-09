// Shared multi-loop platform contracts.
//
// This module is intentionally pure: persistence, filesystem discovery, agent
// processes, and Ink rendering belong at the edges. Backend and TUI work may
// depend on these types and transitions without depending on each other.

import type { TokenUsage } from "../agent/types.ts";
import type { AgentKind, NodeId } from "../tree.ts";

export const MULTI_LOOP_SCHEMA_VERSION = 1 as const;

export type LoopId = string;
export type LoopRunId = string;
export type LoopMessageId = string;
export type IsoTimestamp = string;

export const LOOP_STATUSES = Object.freeze([
	"draft",
	"running",
	"done",
	"needs-user-input",
	"error",
] as const);

/** The five states exposed by the registry to every presentation layer. */
export type LoopStatus = (typeof LOOP_STATUSES)[number];

/** Durable engine phase. `LoopStatus` is derived from this and the other facts. */
export type LoopRuntimePhase =
	| "idle"
	| "running"
	| "waiting"
	| "completed"
	| "failed"
	| "interrupted";

/** Counts always describe the complete current tree and must sum to `total`. */
export interface LoopProgress {
	total: number;
	pending: number;
	running: number;
	waiting: number;
	completed: number;
	failed: number;
}

export interface LoopLease {
	ownerId: string;
	acquiredAt: IsoTimestamp;
	heartbeatAt: IsoTimestamp;
}

export interface LoopIssue {
	code:
		| "missing-tree"
		| "invalid-tree"
		| "invalid-state"
		| "stale-runtime"
		| "resume-failed"
		| "persistence";
	message: string;
	recoverable: boolean;
}

/** Portable record persisted in `.looper/registry.json`. */
export interface LoopRegistryRecord {
	id: LoopId;
	/** Relative to the registry root when possible, absolute otherwise. */
	treePath: string;
	registeredAt: IsoTimestamp;
	updatedAt: IsoTimestamp;
}

export interface LoopRegistryDocument {
	schemaVersion: typeof MULTI_LOOP_SCHEMA_VERSION;
	revision: number;
	loops: readonly LoopRegistryRecord[];
}

/** Resolved registry identity used in snapshots; `treePath` is always absolute. */
export type LoopRegistryEntry = LoopRegistryRecord;

/** Per-loop state persisted independently beneath `.looper/loops/`. */
export interface LoopStateDocument {
	schemaVersion: typeof MULTI_LOOP_SCHEMA_VERSION;
	loopId: LoopId;
	revision: number;
	runtime: LoopRuntimeState;
	messages: readonly LoopMessage[];
}

export interface LoopRuntimeState {
	phase: LoopRuntimePhase;
	progress: LoopProgress;
	updatedAt: IsoTimestamp;
	runId?: LoopRunId;
	/** SHA-256 of the normalized tree TOML to which this state applies. */
	treeRevision?: string;
	lease?: LoopLease;
	startedAt?: IsoTimestamp;
	finishedAt?: IsoTimestamp;
	lastError?: LoopIssue;
}

/** Compact projection consumed by cards and message context. */
export interface LoopSummary {
	id: LoopId;
	name: string;
	treePath: string;
	cwd: string;
	status: LoopStatus;
	progress: LoopProgress;
	unresolvedQuestions: number;
	updatedAt: IsoTimestamp;
	issue?: LoopIssue;
}

export interface RegistryIssue {
	path: string;
	message: string;
}

/** Immutable point-in-time value returned by the backend/UI adapter boundary. */
export interface LoopWorkspaceSnapshot {
	revision: number;
	root: string;
	loading: boolean;
	loops: readonly LoopSummary[];
	messages: readonly LoopQuestionMessage[];
	issues: readonly RegistryIssue[];
	refreshedAt: IsoTimestamp;
}

/**
 * Subscription callbacks are invalidations only. Consumers must call
 * `getSnapshot()` again and must not retain mutable references from a snapshot.
 */
export interface LoopWorkspaceSource {
	getSnapshot(): LoopWorkspaceSnapshot;
	refresh(reason?: LoopRefreshReason): Promise<void>;
	subscribe(listener: () => void): () => void;
}

export type LoopRefreshReason =
	| "initial"
	| "manual"
	| "filesystem"
	| "runtime-event"
	| "answer";

// --- Questions and answers -------------------------------------------------

export type QuestionSource = "native" | "text-fallback";

export interface QuestionOption {
	id: string;
	label: string;
	description?: string;
}

export interface AgentQuestion {
	/** Stable within one request; adapters derive `q1`, `q2`, ... if absent. */
	id: string;
	prompt: string;
	options: readonly QuestionOption[];
	multiple: boolean;
	allowFreeform: boolean;
	context?: string;
}

/** Adapter candidate before a missing request id is derived by the runtime normalizer. */
export interface AgentQuestionCandidate {
	/** Native tool-call id when available; the runtime supplies one otherwise. */
	requestId?: string;
	questions: readonly AgentQuestion[];
	source: QuestionSource;
	context?: string;
}

/** Agent-agnostic request emitted after normalization (one to three questions). */
export interface AgentQuestionRequest extends AgentQuestionCandidate {
	requestId: string;
}

/** Event to add to the canonical `AgentEvent` union during backend implementation. */
export interface AgentInputRequestEvent {
	kind: "input-request";
	request: AgentQuestionRequest;
}

export interface AgentTurnResultBase {
	sessionId?: string;
	finalMessage: string;
	usage?: TokenUsage;
}

/** A request must terminate the current turn as waiting, never as completed. */
export type AgentTurnOutcome =
	| (AgentTurnResultBase & { kind: "completed" })
	| (AgentTurnResultBase & { kind: "failed"; error?: string })
	| (AgentTurnResultBase & { kind: "waiting-for-input"; request: AgentQuestionRequest });

export type QuestionState = "open" | "dispatching" | "answered" | "resume-failed" | "stale";

export interface QuestionAnswer {
	/** Caller-generated idempotency key. */
	submissionId: string;
	responses: readonly QuestionResponse[];
	submittedAt: IsoTimestamp;
}

export interface QuestionResponse {
	questionId: string;
	text: string;
	optionIds: readonly string[];
}

export interface ResumeAttempt {
	id: string;
	startedAt: IsoTimestamp;
	finishedAt?: IsoTimestamp;
	error?: string;
}

export interface LoopQuestionMessage {
	kind: "question";
	id: LoopMessageId;
	loopId: LoopId;
	runId: LoopRunId;
	nodeId: NodeId;
	agent: AgentKind;
	sessionId?: string;
	request: AgentQuestionRequest;
	state: QuestionState;
	revision: number;
	createdAt: IsoTimestamp;
	updatedAt: IsoTimestamp;
	answer?: QuestionAnswer;
	resumeAttempt?: ResumeAttempt;
	error?: string;
}

export type LoopMessage = LoopQuestionMessage;

/** Retained in the queue/audit trail until answered or explicitly pruned. */
export function isUnresolvedQuestion(message: LoopQuestionMessage): boolean {
	return message.state !== "answered";
}

/** Can accept a new answer; failed dispatches retry their stored answer instead. */
export function canAnswerQuestion(message: LoopQuestionMessage): boolean {
	return message.state === "open";
}

/** Return an actionable validation error, or undefined when an answer is complete. */
export function questionAnswerError(
	request: AgentQuestionRequest,
	answer: QuestionAnswer,
): string | undefined {
	if (answer.submissionId.trim() === "") return "submission id is empty";
	if (request.requestId.trim() === "") return "request id is empty";
	if (request.questions.length === 0 || request.questions.length > 3) {
		return "question request must contain one to three questions";
	}
	const questions = new Map(request.questions.map((question) => [question.id, question]));
	if (
		questions.size !== request.questions.length ||
		[...questions.keys()].some((id) => id.trim() === "")
	) {
		return "question ids must be nonempty and unique";
	}
	for (const question of questions.values()) {
		if (question.prompt.trim() === "") return `question \`${question.id}\` prompt is empty`;
		const optionIds = question.options.map((option) => option.id);
		if (
			optionIds.some((id) => id.trim() === "") ||
			new Set(optionIds).size !== optionIds.length ||
			question.options.some((option) => option.label.trim() === "")
		) {
			return `question \`${question.id}\` options need nonempty, unique ids and labels`;
		}
		if (question.options.length === 0 && !question.allowFreeform) {
			return `question \`${question.id}\` has no valid answer mode`;
		}
	}
	const responses = new Map(answer.responses.map((response) => [response.questionId, response]));
	if (responses.size !== answer.responses.length) return "answer contains duplicate question ids";
	if (responses.size !== questions.size) return "answer must contain exactly one response per question";

	for (const [questionId, response] of responses) {
		const question = questions.get(questionId);
		if (question === undefined) return `answer references unknown question \`${questionId}\``;
		const allowedOptions = new Set(question.options.map((option) => option.id));
		const selected = new Set(response.optionIds);
		if (selected.size !== response.optionIds.length) {
			return `question \`${questionId}\` contains duplicate option ids`;
		}
		for (const optionId of selected) {
			if (!allowedOptions.has(optionId)) {
				return `question \`${questionId}\` references unknown option \`${optionId}\``;
			}
		}
		if (!question.multiple && selected.size > 1) {
			return `question \`${questionId}\` accepts at most one option`;
		}
		if (!question.allowFreeform && response.text.trim() !== "") {
			return `question \`${questionId}\` does not accept free-form text`;
		}
		if (selected.size === 0 && response.text.trim() === "") {
			return `question \`${questionId}\` requires an answer`;
		}
	}
	return undefined;
}

/** Stable global queue order: oldest first, then loop id and message id. */
export function compareQuestions(a: LoopQuestionMessage, b: LoopQuestionMessage): number {
	return (
		compareTimestamp(a.createdAt, b.createdAt) ||
		compareText(a.loopId, b.loopId) ||
		compareText(a.id, b.id)
	);
}

function compareTimestamp(a: IsoTimestamp, b: IsoTimestamp): number {
	const left = Date.parse(a);
	const right = Date.parse(b);
	if (Number.isFinite(left) && Number.isFinite(right) && left !== right) return left - right;
	return compareText(a, b);
}

// --- Status ---------------------------------------------------------------

export interface LoopStatusFacts {
	tree: "ready" | "missing" | "invalid";
	runtime: LoopRuntimePhase;
	progress: LoopProgress;
	messages: readonly LoopQuestionMessage[];
	/** A current owner is required only while actively running/dispatching. */
	lease: "none" | "live" | "stale";
	issue?: LoopIssue;
}

/**
 * Single source of truth for status precedence:
 * error > needs-user-input > running > done > draft.
 */
export function deriveLoopStatus(facts: LoopStatusFacts): LoopStatus {
	const unresolved = facts.messages.filter(isUnresolvedQuestion);
	const openQuestions = unresolved.filter((message) => message.state === "open");
	const dispatchingQuestions = unresolved.filter((message) => message.state === "dispatching");
	const hasOpenQuestion = openQuestions.length > 0;
	const hasDispatchingQuestion = dispatchingQuestions.length > 0;
	const hasQuestionError = unresolved.some(
		(message) => message.state === "resume-failed" || message.state === "stale",
	);
	const activePhase = facts.runtime === "running";

	if (
		facts.tree !== "ready" ||
		facts.issue !== undefined ||
		!progressIsValid(facts.progress) ||
		facts.runtime === "failed" ||
		facts.runtime === "interrupted" ||
		facts.progress.failed > 0 ||
		hasQuestionError ||
		(!activePhase && facts.lease !== "none") ||
		(activePhase && facts.lease !== "live") ||
		(hasDispatchingQuestion && facts.lease !== "live") ||
		openQuestions.length !== facts.progress.waiting ||
		dispatchingQuestions.length > facts.progress.running ||
		(facts.runtime === "waiting" &&
			(!hasOpenQuestion || facts.progress.running > 0)) ||
		(hasOpenQuestion && facts.runtime !== "waiting" && facts.runtime !== "running") ||
		(hasDispatchingQuestion && facts.runtime !== "running") ||
		(facts.runtime === "completed" &&
			(facts.progress.total === 0 ||
				facts.progress.completed !== facts.progress.total ||
				unresolved.length > 0)) ||
		(facts.runtime === "idle" &&
			(facts.progress.running > 0 ||
				facts.progress.waiting > 0 ||
				hasDispatchingQuestion))
	) {
		return "error";
	}
	if (hasOpenQuestion) return "needs-user-input";
	if (activePhase || hasDispatchingQuestion) return "running";
	if (
		facts.runtime === "completed" ||
		(facts.progress.total > 0 && facts.progress.completed === facts.progress.total)
	) {
		return "done";
	}
	return "draft";
}

function progressIsValid(progress: LoopProgress): boolean {
	const counts = [
		progress.total,
		progress.pending,
		progress.running,
		progress.waiting,
		progress.completed,
		progress.failed,
	];
	return (
		counts.every((count) => Number.isSafeInteger(count) && count >= 0) &&
		progress.pending +
			progress.running +
			progress.waiting +
			progress.completed +
			progress.failed ===
			progress.total
	);
}

// --- Text-only agent fallback ---------------------------------------------

/** The marker must begin the final non-empty output line. */
export const TEXT_QUESTION_PREFIX = "LOOPER_QUESTION_JSON: ";

/**
 * Parse only the explicit fallback marker. Ordinary prose ending in `?` is
 * deliberately ignored so adapters cannot accidentally pause a loop.
 */
export function parseTextQuestionFallback(text: string): AgentQuestionCandidate | undefined {
	const last = text
		.split(/\r?\n/)
		.filter((line) => line.trim() !== "")
		.at(-1);
	if (last === undefined || !last.startsWith(TEXT_QUESTION_PREFIX)) return undefined;

	let value: unknown;
	try {
		value = JSON.parse(last.slice(TEXT_QUESTION_PREFIX.length));
	} catch {
		return undefined;
	}
	if (!isRecord(value)) return undefined;
	const allowed = new Set(["request_id", "questions", "context"]);
	if (Object.keys(value).some((key) => !allowed.has(key))) return undefined;

	const requestId = optionalString(value["request_id"]);
	const context = optionalString(value["context"]);
	if (
		(value["request_id"] !== undefined && requestId === undefined) ||
		(value["context"] !== undefined && context === undefined)
	) {
		return undefined;
	}
	const rawQuestions = value["questions"];
	if (!Array.isArray(rawQuestions) || rawQuestions.length === 0 || rawQuestions.length > 3) {
		return undefined;
	}
	const questions: AgentQuestion[] = [];
	const questionIds = new Set<string>();
	for (const rawQuestion of rawQuestions) {
		const parsed = parseFallbackQuestion(rawQuestion);
		if (parsed === undefined || questionIds.has(parsed.id)) return undefined;
		questionIds.add(parsed.id);
		questions.push(parsed);
	}

	return {
		...(requestId === undefined ? {} : { requestId }),
		questions,
		source: "text-fallback",
		...(context === undefined ? {} : { context }),
	};
}

function parseFallbackQuestion(value: unknown): AgentQuestion | undefined {
	if (!isRecord(value)) return undefined;
	const allowed = new Set(["id", "prompt", "options", "multiple", "allow_freeform", "context"]);
	if (Object.keys(value).some((key) => !allowed.has(key))) return undefined;
	const id = nonEmptyString(value["id"]);
	const prompt = nonEmptyString(value["prompt"]);
	const context = optionalString(value["context"]);
	if (value["context"] !== undefined && context === undefined) return undefined;
	const multiple = value["multiple"] ?? false;
	const allowFreeform = value["allow_freeform"] ?? true;
	if (
		id === undefined ||
		prompt === undefined ||
		typeof multiple !== "boolean" ||
		typeof allowFreeform !== "boolean"
	) {
		return undefined;
	}

	const rawOptions = value["options"] ?? [];
	if (!Array.isArray(rawOptions)) return undefined;
	const options: QuestionOption[] = [];
	const optionIds = new Set<string>();
	for (const rawOption of rawOptions) {
		if (!isRecord(rawOption)) return undefined;
		if (Object.keys(rawOption).some((key) => !["id", "label", "description"].includes(key))) {
			return undefined;
		}
		const optionId = nonEmptyString(rawOption["id"]);
		const label = nonEmptyString(rawOption["label"]);
		const description = optionalString(rawOption["description"]);
		if (
			optionId === undefined ||
			label === undefined ||
			optionIds.has(optionId) ||
			(rawOption["description"] !== undefined && description === undefined)
		) {
			return undefined;
		}
		optionIds.add(optionId);
		options.push(
			description === undefined ? { id: optionId, label } : { id: optionId, label, description },
		);
	}
	return {
		id,
		prompt,
		options,
		multiple,
		allowFreeform,
		...(context === undefined ? {} : { context }),
	};
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

function optionalString(value: unknown): string | undefined {
	return value === undefined ? undefined : nonEmptyString(value);
}

// --- Workspace/view state -------------------------------------------------

export type DashboardWorkspace = "grid" | "messages" | "split";
export type DashboardFocus = "grid" | "messages";

export interface DashboardWorkspaceView {
	workspace: DashboardWorkspace;
	focus: DashboardFocus;
}

export interface DashboardViewState extends DashboardWorkspaceView {
	selectedLoopId?: LoopId;
	selectedMessageId?: LoopMessageId;
}

export type AppRoute =
	| { kind: "dashboard" }
	| { kind: "loop"; loopId: LoopId; screen: "editor" | "runner" | "review" };

/** Tab cycles Grid -> Messages -> Half-and-Half -> Grid. */
export function tabWorkspace(view: DashboardWorkspaceView): DashboardWorkspaceView {
	switch (view.workspace) {
		case "grid":
			return { workspace: "messages", focus: "messages" };
		case "messages":
			return { workspace: "split", focus: "messages" };
		case "split":
			return { workspace: "grid", focus: "grid" };
	}
}

/** Shift+Tab enters split directly, then toggles focus between its panes. */
export function shiftTabWorkspace(view: DashboardWorkspaceView): DashboardWorkspaceView {
	if (view.workspace === "split") {
		return { workspace: "split", focus: view.focus === "grid" ? "messages" : "grid" };
	}
	return { workspace: "split", focus: view.workspace };
}

export interface EscapeContext {
	textInputFocused: boolean;
	overlayOpen: boolean;
	transientModeActive: boolean;
	route: AppRoute;
	workspace: DashboardWorkspace;
	gridSelection: boolean;
}

export type EscapeAction =
	| "blur-input"
	| "close-overlay"
	| "clear-transient-mode"
	| "leave-loop-subview"
	| "return-to-dashboard"
	| "show-grid"
	| "clear-grid-selection"
	| "none";

/** Exact, one-layer-per-key Escape precedence shared by every TUI workspace. */
export function escapeAction(context: EscapeContext): EscapeAction {
	if (context.textInputFocused) return "blur-input";
	if (context.overlayOpen) return "close-overlay";
	if (context.transientModeActive) return "clear-transient-mode";
	if (context.route.kind === "loop") {
		return context.route.screen === "review" ? "leave-loop-subview" : "return-to-dashboard";
	}
	if (context.workspace !== "grid") return "show-grid";
	if (context.gridSelection) return "clear-grid-selection";
	return "none";
}

function compareText(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}
