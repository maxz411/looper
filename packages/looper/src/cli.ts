// Command-line surface.
// Trees are authored in the editor and stored as TOML; the CLI opens the
// editor or runs stored trees/workflows.

import type { AgentKind, Tree } from "./tree.ts";

export type Command =
	/** Open the vim-like editor (new empty tree if no path). */
	| { kind: "edit"; path: string | undefined }
	/** Create and open a new tree file. */
	| { kind: "new"; path: string }
	/** Load a tree and open the runner. */
	| { kind: "run"; path: string }
	/** Run a self-improving task loop. */
	| { kind: "loop"; path: string }
	/** Generate a tree from a prompt via the agent's structured planner. */
	| { kind: "plan"; prompt: string; out: string | undefined };

export interface Cli {
	/** Working directory for agent runs (defaults to where looper was launched). */
	cwd: string;
	/** Override the agent backend (otherwise the tree's setting is used). */
	agent: AgentKind | undefined;
	/** Override the model for the selected/default agent backend. */
	model: string | undefined;
	/** Override effort for the selected/default backend, when that CLI supports it. */
	effort: string | undefined;
	/** Override Fast mode for the selected/default Codex backend. */
	fast: boolean | undefined;
	codexModel: string | undefined;
	codexEffort: string | undefined;
	codexFast: boolean | undefined;
	cursorModel: string | undefined;
	claudeModel: string | undefined;
	claudeEffort: string | undefined;
	claudeFallbackModels: string[];
	/** Run without the TUI, streaming plain logs to stdout. */
	headless: boolean;
	command: Command | undefined;
}

export const USAGE = `Build and run agent loops in your terminal

Usage: looper [OPTIONS] [COMMAND]

Commands:
  edit [PATH]         Open the vim-like editor (new empty tree if no path)
  new <PATH>          Create and open a new tree file
  run <PATH>          Load a tree and open the runner
  loop <PATH>         Run a self-improving task loop
  plan <PROMPT>       Generate a tree from a prompt via the agent's structured planner

Options:
  -C, --cwd <CWD>                      Working directory for agent runs [default: .]
      --agent <AGENT>                  Override the agent backend [possible values: codex, cursor, claude]
      --model <MODEL>                  Override the model for the selected/default agent backend
      --effort <EFFORT>                Override effort for the selected/default backend
      --fast                           Enable Fast mode for the selected/default Codex backend
      --no-fast                        Disable Fast mode for the selected/default Codex backend
      --codex-model <MODEL>            Codex model override, passed as \`codex exec --model\`
      --codex-effort <EFFORT>          Codex reasoning effort, passed as \`-c model_reasoning_effort=...\`
      --codex-fast                     Enable Codex Fast mode even when another backend is the default
      --no-codex-fast                  Disable Codex Fast mode even when another backend is the default
      --cursor-model <MODEL>           Cursor Agent model override, passed as \`cursor-agent --model\`
      --claude-model <MODEL>           Claude Code model override, passed as \`claude --model\`
      --claude-effort <EFFORT>         Claude Code effort override, passed as \`claude --effort\`
      --claude-fallback-model <MODEL>  Claude Code fallback model chain (comma-separated or repeated)
      --headless                       Run without the TUI, streaming plain logs to stdout
  -o, --out <PATH>                     (plan) Write the generated tree here (otherwise print to stdout)
  -h, --help                           Print help
  -V, --version                        Print version
`;

export class CliError extends Error {}

const AGENTS: readonly AgentKind[] = ["codex", "cursor", "claude"];

/** Parse argv (without the program prefix). Throws CliError on invalid input. */
export function parseCli(argv: string[]): Cli | "help" | "version" {
	const cli: Cli = {
		cwd: ".",
		agent: undefined,
		model: undefined,
		effort: undefined,
		fast: undefined,
		codexModel: undefined,
		codexEffort: undefined,
		codexFast: undefined,
		cursorModel: undefined,
		claudeModel: undefined,
		claudeEffort: undefined,
		claudeFallbackModels: [],
		headless: false,
		command: undefined,
	};

	const positionals: string[] = [];
	let out: string | undefined;

	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i] as string;
		const next = (): string => {
			i += 1;
			const value = argv[i];
			if (value === undefined) throw new CliError(`missing value for ${arg}`);
			return value;
		};
		switch (arg) {
			case "-h":
			case "--help":
				return "help";
			case "-V":
			case "--version":
				return "version";
			case "-C":
			case "--cwd":
				cli.cwd = next();
				break;
			case "--agent": {
				const value = next();
				if (!AGENTS.includes(value as AgentKind)) {
					throw new CliError(`invalid value '${value}' for --agent [possible values: codex, cursor, claude]`);
				}
				cli.agent = value as AgentKind;
				break;
			}
			case "--model":
				cli.model = next();
				break;
			case "--effort":
				cli.effort = next();
				break;
			case "--fast":
				cli.fast = true;
				break;
			case "--no-fast":
				cli.fast = false;
				break;
			case "--codex-model":
				cli.codexModel = next();
				break;
			case "--codex-effort":
				cli.codexEffort = next();
				break;
			case "--codex-fast":
				cli.codexFast = true;
				break;
			case "--no-codex-fast":
				cli.codexFast = false;
				break;
			case "--cursor-model":
				cli.cursorModel = next();
				break;
			case "--claude-model":
				cli.claudeModel = next();
				break;
			case "--claude-effort":
				cli.claudeEffort = next();
				break;
			case "--claude-fallback-model":
				cli.claudeFallbackModels.push(...next().split(",").filter((v) => v !== ""));
				break;
			case "--headless":
				cli.headless = true;
				break;
			case "-o":
			case "--out":
				out = next();
				break;
			default:
				if (arg.startsWith("-")) {
					throw new CliError(`unexpected argument '${arg}'`);
				}
				positionals.push(arg);
				break;
		}
	}

	const [name, ...rest] = positionals;
	if (name === undefined) {
		cli.command = undefined;
		return cli;
	}
	switch (name) {
		case "edit":
			cli.command = { kind: "edit", path: rest[0] };
			break;
		case "new":
			cli.command = { kind: "new", path: requireArg(rest[0], "new <PATH>") };
			break;
		case "run":
			cli.command = { kind: "run", path: requireArg(rest[0], "run <PATH>") };
			break;
		case "loop":
			cli.command = { kind: "loop", path: requireArg(rest[0], "loop <PATH>") };
			break;
		case "plan":
			cli.command = { kind: "plan", prompt: requireArg(rest[0], "plan <PROMPT>"), out };
			break;
		default:
			throw new CliError(`unrecognized subcommand '${name}'`);
	}
	return cli;
}

function requireArg(value: string | undefined, what: string): string {
	if (value === undefined) throw new CliError(`missing required argument: ${what}`);
	return value;
}

/** Apply CLI agent/model/effort/Fast overrides onto a tree's agent configs. */
export function applyCliAgentConfig(cli: Cli, tree: Tree, defaultAgent: AgentKind): void {
	if (cli.codexModel !== undefined) tree.agentConfigs.codex.model = cli.codexModel;
	if (cli.codexEffort !== undefined) tree.agentConfigs.codex.effort = cli.codexEffort;
	if (cli.codexFast !== undefined) tree.agentConfigs.codex.fast = cli.codexFast;
	if (cli.cursorModel !== undefined) tree.agentConfigs.cursor.model = cli.cursorModel;
	if (cli.claudeModel !== undefined) tree.agentConfigs.claude.model = cli.claudeModel;
	if (cli.claudeEffort !== undefined) tree.agentConfigs.claude.effort = cli.claudeEffort;
	if (cli.claudeFallbackModels.length > 0) {
		tree.agentConfigs.claude.fallbackModels = [...cli.claudeFallbackModels];
	}

	if (cli.model !== undefined) {
		switch (defaultAgent) {
			case "codex":
				tree.agentConfigs.codex.model = cli.model;
				break;
			case "cursor":
				tree.agentConfigs.cursor.model = cli.model;
				break;
			case "claude":
				tree.agentConfigs.claude.model = cli.model;
				break;
		}
	}

	if (cli.effort !== undefined) {
		switch (defaultAgent) {
			case "codex":
				tree.agentConfigs.codex.effort = cli.effort;
				break;
			case "claude":
				tree.agentConfigs.claude.effort = cli.effort;
				break;
			case "cursor":
				throw new CliError("cursor-agent does not expose a documented startup effort flag");
		}
	}

	if (cli.fast !== undefined) {
		if (defaultAgent !== "codex") {
			throw new CliError(
				"Fast mode is only supported by the Codex backend; use --codex-fast to configure Codex overrides",
			);
		}
		tree.agentConfigs.codex.fast = cli.fast;
	}
}
