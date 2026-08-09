import { describe, expect, test } from "bun:test";

import { applyCliAgentConfig, parseCli, type Cli } from "../src/cli.ts";
import { Tree } from "../src/tree.ts";

describe("cli", () => {
	test("defaults to no command with cwd .", () => {
		const cli = parseCli([]) as Cli;
		expect(cli.command).toBeUndefined();
		expect(cli.cwd).toBe(".");
		expect(cli.headless).toBe(false);
	});

	test("parses run with global flags anywhere", () => {
		const cli = parseCli(["--headless", "run", "tree.toml", "-C", "/tmp"]) as Cli;
		expect(cli.command).toEqual({ kind: "run", path: "tree.toml" });
		expect(cli.headless).toBe(true);
		expect(cli.cwd).toBe("/tmp");
	});

	test("parses plan with out", () => {
		const cli = parseCli(["plan", "build a thing", "-o", "out.toml"]) as Cli;
		expect(cli.command).toEqual({ kind: "plan", prompt: "build a thing", out: "out.toml" });
	});

	test("claude fallback models accept commas and repeats", () => {
		const cli = parseCli([
			"--claude-fallback-model",
			"sonnet,haiku",
			"--claude-fallback-model",
			"opus",
		]) as Cli;
		expect(cli.claudeFallbackModels).toEqual(["sonnet", "haiku", "opus"]);
	});

	test("rejects unknown flags and bad agent values", () => {
		expect(() => parseCli(["--bogus"])).toThrow(/unexpected argument/);
		expect(() => parseCli(["--agent", "gpt"])).toThrow(/invalid value/);
		expect(() => parseCli(["new"])).toThrow(/missing required argument/);
	});

	test("help and version short-circuit", () => {
		expect(parseCli(["--help"])).toBe("help");
		expect(parseCli(["run", "x", "-V"])).toBe("version");
	});

	test("model/effort overrides land on the default agent", () => {
		const cli = parseCli(["--model", "gpt-5.4", "--effort", "high", "--fast"]) as Cli;
		const tree = new Tree();
		applyCliAgentConfig(cli, tree, "codex");
		expect(tree.agentConfigs.codex.model).toBe("gpt-5.4");
		expect(tree.agentConfigs.codex.effort).toBe("high");
		expect(tree.agentConfigs.codex.fast).toBe(true);
	});

	test("Fast mode can be disabled or targeted at Codex explicitly", () => {
		const tree = new Tree();
		tree.agentConfigs.codex.fast = true;
		applyCliAgentConfig(parseCli(["--no-fast"]) as Cli, tree, "codex");
		expect(tree.agentConfigs.codex.fast).toBe(false);

		applyCliAgentConfig(parseCli(["--codex-fast"]) as Cli, tree, "claude");
		expect(tree.agentConfigs.codex.fast).toBe(true);
	});

	test("effort override for cursor is rejected", () => {
		const cli = parseCli(["--effort", "high"]) as Cli;
		expect(() => applyCliAgentConfig(cli, new Tree(), "cursor")).toThrow(
			/does not expose a documented startup effort flag/,
		);
	});

	test("generic Fast mode rejects non-Codex defaults", () => {
		const cli = parseCli(["--fast"]) as Cli;
		expect(() => applyCliAgentConfig(cli, new Tree(), "claude")).toThrow(
			/Fast mode is only supported by the Codex backend/,
		);
	});
});
