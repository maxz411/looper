import { runStructured } from "../agent/structured.ts";
import type { Agent, JsonValue } from "../agent/types.ts";
import type { ReviewFile, ReviewFileId, ReviewScope } from "./files.ts";
import { reviewFileId, reviewFileStatusLabel, reviewScopeLabel } from "./files.ts";
import { decodeAiOrder } from "./ordering.ts";

export interface AiOrderFile {
	file: ReviewFile;
	diffSummary: string | undefined;
}

export interface AiOrderRequest {
	cwd: string;
	scope: ReviewScope;
	files: AiOrderFile[];
}

export async function requestAiOrder(agent: Agent, req: AiOrderRequest): Promise<ReviewFileId[]> {
	const files = req.files.map((item) => item.file);
	const schema = aiOrderSchema(files.length);
	const prompt = aiOrderPrompt(req.scope, req.files);

	return runStructured(
		agent,
		{
			cwd: req.cwd,
			sandbox: "read-only",
			schemaName: "review_ai_order",
			schema,
			prompt,
			maxAttempts: 2,
		},
		(value) => decodeAiOrderValue(files, value),
	);
}

export function decodeAiOrderValue(files: ReviewFile[], value: JsonValue): ReviewFileId[] {
	const values =
		typeof value === "object" && value !== null && !Array.isArray(value)
			? value["file_ids"]
			: undefined;
	if (!Array.isArray(values)) {
		throw new Error("structured response is missing array `file_ids`");
	}
	const ids: string[] = [];
	for (const item of values) {
		if (typeof item !== "string") {
			throw new Error("every `file_ids` item must be a string");
		}
		ids.push(item);
	}
	return decodeAiOrder(files, ids);
}

function aiOrderSchema(fileCount: number): JsonValue {
	return {
		$schema: "https://json-schema.org/draft/2020-12/schema",
		type: "object",
		additionalProperties: false,
		required: ["file_ids"],
		properties: {
			file_ids: {
				type: "array",
				minItems: fileCount,
				maxItems: fileCount,
				uniqueItems: true,
				items: { type: "string" },
			},
		},
	};
}

export function aiOrderPrompt(scope: ReviewScope, files: AiOrderFile[]): string {
	const sections = [
		"Choose the best order for reviewing the current code diff.",
		`Review scope: ${reviewScopeLabel(scope)}`,
		"Return every file id exactly once in the order a human reviewer should inspect them. Do not invent ids, omit files, or include duplicates.",
		"File ids are exact strings. Use the `id` values below, not paths alone.",
	];

	const fileLines: string[] = [];
	for (const item of files) {
		const file = item.file;
		const oldPath = file.oldPath ?? "-";
		const diffSummary = item.diffSummary ?? "diff summary unavailable";
		fileLines.push(
			`- id: ${JSON.stringify(reviewFileId(file).toString())}\n  path: ${file.path}\n  old_path: ${oldPath}\n  status: ${reviewFileStatusLabel(file.status)}\n  diff: ${diffSummary}`,
		);
	}
	sections.push(`Review files:\n${fileLines.join("\n")}`);
	return sections.join("\n\n");
}
