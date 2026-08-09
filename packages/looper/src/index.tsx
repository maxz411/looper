#!/usr/bin/env bun
// Looper: an Ink TUI for building and running agent loops.

import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

import { buildAgent } from "./agent/index.ts";
import { applyCliAgentConfig, CliError, parseCli, USAGE, type Cli } from "./cli.ts";
import { planTree } from "./planner.ts";
import { runHeadlessPlanned, RunState, statePathFor } from "./run.ts";
import { Tree, type AgentKind } from "./tree.ts";
import { workspaceLoopDashboardAdapter } from "./tui/dashboard/adapter.ts";
import { runDashboard, runTui } from "./tui/index.tsx";
import { WorkflowSpec } from "./workflow.ts";

const VERSION = "0.1.0";

async function main(): Promise<void> {
	let parsed: Cli | "help" | "version";
	try {
		parsed = parseCli(process.argv.slice(2));
	} catch (error) {
		if (error instanceof CliError) {
			console.error(`error: ${error.message}\n\n${USAGE}`);
			process.exit(2);
		}
		throw error;
	}
	if (parsed === "help") {
		console.log(USAGE);
		return;
	}
	if (parsed === "version") {
		console.log(`looper ${VERSION}`);
		return;
	}

	const cli = parsed;
	const cwd = resolveCwd(cli.cwd);
	const agentOverride = cli.agent;
	const headless = cli.headless;
	const command = cli.command;
	if (command === undefined) {
		await runDashboard(workspaceLoopDashboardAdapter(cwd));
		return;
	}

	switch (command.kind) {
		case "edit": {
			const tree = withCwd(loadOrNew(command.path), cwd);
			const defaultAgent = agentOverride ?? tree.agent;
			applyCliAgentConfig(cli, tree, defaultAgent);
			await runTui(tree, command.path, defaultAgent, false);
			break;
		}
		case "new": {
			const tree = withCwd(new Tree(), cwd);
			const defaultAgent = agentOverride ?? tree.agent;
			applyCliAgentConfig(cli, tree, defaultAgent);
			try {
				writeFileSync(command.path, tree.toToml());
			} catch (error) {
				throw new Error(`failed to create ${command.path}: ${errorText(error)}`);
			}
			await runTui(tree, command.path, defaultAgent, false);
			break;
		}
		case "run": {
			const tree = withCwd(loadTree(command.path), cwd);
			const defaultAgent = agentOverride ?? tree.agent;
			applyCliAgentConfig(cli, tree, defaultAgent);
			if (headless) {
				await runHeadless(tree, defaultAgent, command.path);
			} else {
				await runTui(tree, command.path, defaultAgent, true);
			}
			break;
		}
		case "loop": {
			const text = readText(command.path);
			const tree = withCwd(WorkflowSpec.fromToml(text).intoTree(), cwd);
			const defaultAgent = agentOverride ?? tree.agent;
			applyCliAgentConfig(cli, tree, defaultAgent);
			if (headless) {
				await runHeadless(tree, defaultAgent, undefined);
			} else {
				await runTui(tree, undefined, defaultAgent, true);
			}
			break;
		}
		case "plan": {
			const kind: AgentKind = agentOverride ?? "codex";
			const configTree = new Tree();
			applyCliAgentConfig(cli, configTree, kind);
			const agent = buildAgent(kind, configTree.agentConfigs);
			const tree = await planTree(agent, command.prompt, cwd, "workspace-write", kind);
			applyCliAgentConfig(cli, tree, kind);
			const toml = tree.toToml();
			if (command.out !== undefined) {
				try {
					writeFileSync(command.out, toml);
				} catch (error) {
					throw new Error(`failed to write ${command.out}: ${errorText(error)}`);
				}
				console.log(`wrote ${command.out}`);
			} else {
				console.log(toml);
			}
			break;
		}
	}
}

/** Resolve `-C` to an absolute path. Relative paths are taken from the process cwd. */
function resolveCwd(cwd: string): string {
	const path = isAbsolute(cwd) ? cwd : join(process.cwd(), cwd);
	try {
		return realpathSync(path);
	} catch (error) {
		throw new Error(`invalid cwd ${path}: ${errorText(error)}`);
	}
}

function withCwd(tree: Tree, cwd: string): Tree {
	tree.cwd = cwd;
	return tree;
}

function loadOrNew(path: string | undefined): Tree {
	if (path !== undefined && existsSync(path)) {
		return loadTree(path);
	}
	return new Tree();
}

function loadTree(path: string): Tree {
	return Tree.fromToml(readText(path));
}

function readText(path: string): string {
	try {
		return readFileSync(path, "utf8");
	} catch (error) {
		throw new Error(`failed to read ${path}: ${errorText(error)}`);
	}
}

async function runHeadless(
	tree: Tree,
	defaultAgent: AgentKind,
	path: string | undefined,
): Promise<void> {
	const sidecar = path !== undefined ? statePathFor(path) : undefined;
	// Resume from a sidecar if one exists, otherwise start fresh.
	let state: RunState;
	if (sidecar !== undefined && existsSync(sidecar)) {
		state = await RunState.load(sidecar).catch(() => RunState.forTree(tree));
	} else {
		state = RunState.forTree(tree);
	}
	await runHeadlessPlanned(tree, defaultAgent, state, sidecar);
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

main().catch((error: unknown) => {
	console.error(`Error: ${errorText(error)}`);
	process.exit(1);
});
