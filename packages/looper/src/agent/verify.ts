// Runtime-backed validation for agent settings that cannot be checked from the
// static tree schema alone. Codex exposes the authenticated model catalog via
// `codex debug models`; use it instead of maintaining a stale model allow-list.

import { Tree } from "../tree.ts";
import { tail } from "./process.ts";

export interface CodexCatalogModel {
	slug: string;
	visible: boolean;
	efforts: string[];
	fast: boolean;
}

export interface LoopLintResult {
	ok: boolean;
	errors: string[];
	warnings: string[];
	verified: Array<{ agent: "codex"; model: string }>;
}

export type CodexCatalogLoader = () => Promise<CodexCatalogModel[]>;

/** Parse and lint a candidate loop, including its configured Codex model. */
export async function lintLoopToml(
	toml: string,
	loadCatalog: CodexCatalogLoader = loadCodexCatalog,
): Promise<LoopLintResult> {
	let tree: Tree;
	try {
		tree = Tree.fromToml(toml);
	} catch (error) {
		return {
			ok: false,
			errors: [errorText(error)],
			warnings: [],
			verified: [],
		};
	}
	return lintTreeAgentSettings(tree, loadCatalog);
}

/** Validate dynamic agent settings on an already parsed tree. */
export async function lintTreeAgentSettings(
	tree: Tree,
	loadCatalog: CodexCatalogLoader = loadCodexCatalog,
): Promise<LoopLintResult> {
	const errors: string[] = [];
	const warnings: string[] = [];
	const verified: LoopLintResult["verified"] = [];
	const config = tree.agentConfigs.codex;

	// An omitted model intentionally delegates to Codex's authenticated default;
	// there is no user-provided slug to verify.
	if (config.model === undefined) {
		return { ok: true, errors, warnings, verified };
	}

	let catalog: CodexCatalogModel[];
	try {
		catalog = await loadCatalog();
	} catch (error) {
		errors.push(`could not verify Codex model ${JSON.stringify(config.model)}: ${errorText(error)}`);
		return { ok: false, errors, warnings, verified };
	}

	const selectable = catalog.filter((model) => model.visible);
	const model = selectable.find((candidate) => candidate.slug === config.model);
	if (model === undefined) {
		const suggestions = closestModels(
			config.model,
			selectable.map((candidate) => candidate.slug),
		);
		const hint = suggestions.length === 0 ? "" : `; closest available: ${suggestions.join(", ")}`;
		errors.push(`unknown or unavailable Codex model ${JSON.stringify(config.model)}${hint}`);
		return { ok: false, errors, warnings, verified };
	}

	verified.push({ agent: "codex", model: model.slug });
	if (config.effort !== undefined && !model.efforts.includes(config.effort)) {
		errors.push(
			`Codex model ${model.slug} does not support effort ${JSON.stringify(config.effort)}; use ${model.efforts.join(", ")}`,
		);
	}
	if (config.fast && !model.fast) {
		errors.push(`Codex model ${model.slug} does not support Fast mode`);
	}

	return { ok: errors.length === 0, errors, warnings, verified };
}

/** Read the catalog seen by the currently installed and authenticated Codex CLI. */
export async function loadCodexCatalog(): Promise<CodexCatalogModel[]> {
	let child: Bun.Subprocess<"ignore", "pipe", "pipe">;
	try {
		child = Bun.spawn({
			cmd: ["codex", "debug", "models"],
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
		});
	} catch {
		throw new Error("failed to start `codex debug models` (is Codex installed and on PATH?)");
	}
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	if (exitCode !== 0) {
		throw new Error(tail(stderr, 8) || `codex debug models exited with status ${exitCode}`);
	}

	let payload: unknown;
	try {
		payload = JSON.parse(stdout);
	} catch (error) {
		throw new Error(`invalid JSON from codex model catalog: ${errorText(error)}`);
	}
	if (!isRecord(payload) || !Array.isArray(payload.models)) {
		throw new Error("codex model catalog did not contain a models array");
	}

	const models: CodexCatalogModel[] = [];
	for (const raw of payload.models) {
		if (!isRecord(raw) || typeof raw.slug !== "string") continue;
		const levels = Array.isArray(raw.supported_reasoning_levels)
			? raw.supported_reasoning_levels
					.filter(isRecord)
					.map((level) => level.effort)
					.filter((effort): effort is string => typeof effort === "string")
			: [];
		const speedTiers = Array.isArray(raw.additional_speed_tiers)
			? raw.additional_speed_tiers
			: [];
		const serviceTiers = Array.isArray(raw.service_tiers) ? raw.service_tiers : [];
		models.push({
			slug: raw.slug,
			visible: raw.visibility !== "hide",
			efforts: levels,
			fast:
				speedTiers.includes("fast") ||
				serviceTiers.some((tier) => isRecord(tier) && tier.id === "priority"),
		});
	}
	if (models.length === 0) throw new Error("codex model catalog was empty");
	return models;
}

function closestModels(requested: string, available: string[]): string[] {
	return [...available]
		.sort((left, right) => {
			const prefix = commonPrefixLength(requested, right) - commonPrefixLength(requested, left);
			if (prefix !== 0) return prefix;
			const distance = editDistance(requested, left) - editDistance(requested, right);
			return distance !== 0 ? distance : left.localeCompare(right);
		})
		.slice(0, 4);
}

function commonPrefixLength(left: string, right: string): number {
	let length = 0;
	while (length < left.length && length < right.length && left[length] === right[length]) length++;
	return length;
}

function editDistance(left: string, right: string): number {
	let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
	for (let row = 1; row <= left.length; row++) {
		const current = [row];
		for (let column = 1; column <= right.length; column++) {
			const substitution = previous[column - 1] as number;
			current[column] = Math.min(
				(previous[column] as number) + 1,
				(current[column - 1] as number) + 1,
				substitution + (left[row - 1] === right[column - 1] ? 0 : 1),
			);
		}
		previous = current;
	}
	return previous[right.length] as number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
