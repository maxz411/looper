// Agent-backed prompt compaction.
//
// `compact` shrinks oversized text — an upstream node's output handed to a
// downstream node — down to a character budget by asking the agent for a
// single-shot summary. It is lossless and free when the text already fits: no
// agent call happens. As a safety net the reply is hard-truncated so the budget
// is never exceeded even if the model overshoots.
//
// This is for context *injected into other nodes*, where meaning must survive
// shrinking. Cheap UI previews deliberately use deterministic `tui/graph`
// truncation rather than this path — an LLM call per redraw would be wrong.

import { truncateChars } from "./process.ts";
import type { Agent } from "./types.ts";

/** A request to compact `text` to at most `maxChars` characters. */
export interface CompactRequest {
	cwd: string;
	text: string;
	maxChars: number;
	signal?: AbortSignal;
}

/**
 * Compact `text` to within `maxChars`. Returns it unchanged when it already
 * fits (no agent call). Otherwise asks the agent for one response and caps the
 * reply so the budget always holds.
 */
export async function compact(agent: Agent, req: CompactRequest): Promise<string> {
	if (req.text.trim() === "" || [...req.text].length <= req.maxChars) {
		return req.text;
	}

	const prompt = compactionPrompt(req.text, req.maxChars);
	const reply = (await agent.respond({ cwd: req.cwd, prompt, signal: req.signal })).trim();

	const chosen = reply === "" ? req.text : reply;
	return truncateChars(chosen, req.maxChars);
}

function compactionPrompt(text: string, maxChars: number): string {
	return (
		"Compress the text below into a dense brief another agent can build on, " +
		"preserving concrete facts, names, decisions, file paths, and interfaces. " +
		`Keep the result under ${maxChars} characters. ` +
		"Output ONLY the compressed text, with no preamble or commentary.\n\n" +
		`----- BEGIN TEXT -----\n${text}\n----- END TEXT -----`
	);
}
