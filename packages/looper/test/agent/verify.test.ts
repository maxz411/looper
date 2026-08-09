import { describe, expect, test } from "bun:test";

import {
	lintLoopToml,
	type CodexCatalogLoader,
	type CodexCatalogModel,
} from "../../src/agent/verify.ts";

const catalog: CodexCatalogModel[] = [
	{
		slug: "gpt-5.6-sol",
		visible: true,
		efforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
		fast: true,
	},
	{
		slug: "gpt-5.4-mini",
		visible: true,
		efforts: ["low", "medium", "high", "xhigh"],
		fast: false,
	},
	{
		slug: "internal-model",
		visible: false,
		efforts: ["low"],
		fast: true,
	},
];

const loadCatalog: CodexCatalogLoader = async () => catalog;

function loopWithCodex(settings: string): string {
	return `[agents.codex]\n${settings}\n\n[[nodes]]\nid = "1"\nprompt = "ship it"\n`;
}

describe("agent setting verifier", () => {
	test("accepts a catalog model with supported effort and Fast mode", async () => {
		const result = await lintLoopToml(
			loopWithCodex('model = "gpt-5.6-sol"\neffort = "ultra"\nfast = true'),
			loadCatalog,
		);

		expect(result.ok).toBe(true);
		expect(result.verified).toEqual([{ agent: "codex", model: "gpt-5.6-sol" }]);
	});

	test("rejects guessed and hidden model names with authenticated suggestions", async () => {
		const guessed = await lintLoopToml(loopWithCodex('model = "gpt-5.6"'), loadCatalog);
		const hidden = await lintLoopToml(loopWithCodex('model = "internal-model"'), loadCatalog);

		expect(guessed.ok).toBe(false);
		expect(guessed.errors.join("\n")).toContain('unknown or unavailable Codex model "gpt-5.6"');
		expect(guessed.errors.join("\n")).toContain("gpt-5.6-sol");
		expect(hidden.ok).toBe(false);
	});

	test("checks effort and Fast capability from the selected model", async () => {
		const result = await lintLoopToml(
			loopWithCodex('model = "gpt-5.4-mini"\neffort = "ultra"\nfast = true'),
			loadCatalog,
		);

		expect(result.ok).toBe(false);
		expect(result.errors).toContain(
			'Codex model gpt-5.4-mini does not support effort "ultra"; use low, medium, high, xhigh',
		);
		expect(result.errors).toContain("Codex model gpt-5.4-mini does not support Fast mode");
	});

	test("still reports ordinary tree schema failures before catalog checks", async () => {
		const result = await lintLoopToml("[[nodes]\ninvalid", loadCatalog);

		expect(result.ok).toBe(false);
		expect(result.errors[0]).toContain("invalid tree TOML");
	});
});
