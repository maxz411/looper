// How a node engages the agent relative to its blockers.
//
// Pure logic: given a strategy and the upstream context (built by the runner
// from a node's completed blockers), decide whether to start a fresh
// conversation with the blockers' output injected, or resume the single
// blocker's conversation.

import type { SessionId } from "./agent/types.ts";

/** Per-node policy, serialized in TOML as `"new"`, `"share"`, or `{ auto = 75 }`. */
export type EngagementStrategy =
	/** Fresh session; inject blocker outputs into the prompt. */
	| { kind: "new" }
	/**
	 * Resume the blocker's conversation when there is exactly one blocker;
	 * joins inject every parent instead because no backend can resume multiple
	 * conversations into one.
	 */
	| { kind: "share" }
	/** Share until context usage reaches `thresholdPct`, then start fresh + inject. */
	| { kind: "auto"; thresholdPct: number };

export const defaultEngagement = (): EngagementStrategy => ({ kind: "share" });

export function engagementLabel(strategy: EngagementStrategy): string {
	switch (strategy.kind) {
		case "new":
			return "new";
		case "share":
			return "share";
		case "auto":
			return `auto ${strategy.thresholdPct}%`;
	}
}

/** Cycle order used by the editor's `e` keybinding. */
export function nextEngagement(strategy: EngagementStrategy): EngagementStrategy {
	switch (strategy.kind) {
		case "new":
			return { kind: "share" };
		case "share":
			return { kind: "auto", thresholdPct: 75 };
		case "auto":
			return { kind: "new" };
	}
}

export function engagementEquals(a: EngagementStrategy, b: EngagementStrategy): boolean {
	if (a.kind !== b.kind) return false;
	if (a.kind === "auto" && b.kind === "auto") return a.thresholdPct === b.thresholdPct;
	return true;
}

/** TOML wire form: `"new"`, `"share"`, or `{ auto = N }`. */
export function engagementFromWire(value: unknown): EngagementStrategy {
	if (typeof value === "string") {
		if (value === "new") return { kind: "new" };
		if (value === "share") return { kind: "share" };
		throw new Error(`unknown engagement \`${value}\` (use "new", "share", or { auto = N })`);
	}
	if (typeof value === "object" && value !== null && "auto" in value) {
		const auto = (value as { auto: unknown }).auto;
		if (typeof auto === "number" && Number.isInteger(auto) && auto >= 0 && auto <= 255) {
			return { kind: "auto", thresholdPct: auto };
		}
	}
	throw new Error('invalid engagement (use "new", "share", or { auto = N })');
}

export function engagementToWire(strategy: EngagementStrategy): string | { auto: number } {
	switch (strategy.kind) {
		case "new":
			return "new";
		case "share":
			return "share";
		case "auto":
			return { auto: strategy.thresholdPct };
	}
}

/** Context drawn from a node's completed blockers. */
export interface Upstream {
	/** Primary (first) blocker's session, used when resuming. */
	lineageSession: SessionId | undefined;
	/** Every blocker's output, already labeled by id (and title), for injection. */
	injection: string;
	/** Number of effective upstream blockers. */
	blockerCount: number;
	/** Primary blocker's context usage as a percentage of the window. */
	contextPct: number | undefined;
}

/** The concrete decision the runner acts on. */
export type Engagement =
	| { kind: "new"; inject: string | undefined }
	| { kind: "resume"; sessionId: SessionId };

/**
 * Turn a strategy + upstream context into a concrete engagement.
 *
 * `resumeSupported` comes from `Agent.supportsResume`. When resuming is not
 * possible (unsupported agent, no blockers, or no recorded session) Share/Auto
 * transparently fall back to a fresh conversation with the blockers' output
 * injected.
 */
export function decideEngagement(
	strategy: EngagementStrategy,
	upstream: Upstream | undefined,
	resumeSupported: boolean,
): Engagement {
	// The blocker output to inject when starting fresh; computed once and consumed
	// by whichever arm wins (Resume ignores it).
	const injection = upstream?.injection;
	const inject = injection !== undefined && injection.trim() !== "" ? injection : undefined;

	switch (strategy.kind) {
		case "new":
			return { kind: "new", inject };
		case "share":
			return resumeOrNew(upstream, resumeSupported, inject);
		case "auto": {
			const overThreshold =
				upstream?.contextPct !== undefined && upstream.contextPct >= strategy.thresholdPct;
			if (overThreshold) return { kind: "new", inject };
			return resumeOrNew(upstream, resumeSupported, inject);
		}
	}
}

function resumeOrNew(
	upstream: Upstream | undefined,
	resumeSupported: boolean,
	inject: string | undefined,
): Engagement {
	if (resumeSupported && upstream !== undefined && upstream.blockerCount === 1) {
		const session = upstream.lineageSession;
		if (session !== undefined) {
			return { kind: "resume", sessionId: session };
		}
	}
	return { kind: "new", inject };
}
