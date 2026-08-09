// Terminal setup and the Ink event loop that ties input, run events, and
// redraws together.

import { Box, render, Text, useApp, useInput, useStdout } from "ink";
import React, { useEffect, useSyncExternalStore } from "react";

import type { AgentKind, Tree } from "../tree.ts";
import type { LoopDashboardAdapter } from "./dashboard/adapter.ts";
import { DashboardScreen } from "./dashboard/render.tsx";
import { DashboardApp } from "./dashboard/state.ts";
import * as editor from "./editor.ts";
import { keyFromInk } from "./keys.ts";
import { parseTerminalMouse } from "./mouse.ts";
import { Screen } from "./render.tsx";
import * as review from "./review/index.ts";
import { App, type ModeHandlers } from "./store.ts";

const modeHandlers: ModeHandlers = {
	editorOnKey: editor.onKey,
	editorPaste: editor.paste,
	editorCommitActiveEdit: editor.commitActiveEdit,
	editorExecuteAction: editor.executeAction,
	reviewOnKey: review.onKey,
	reviewOnPaste: review.onPaste,
	reviewOnMouseWheel: review.onMouseWheel,
};

/** Launch the TUI. `startInRunner` immediately runs the tree (used by `run`/`loop`). */
export async function runTui(
	tree: Tree,
	path: string | undefined,
	defaultAgent: AgentKind,
	startInRunner: boolean,
): Promise<void> {
	const app = new App(tree, path, defaultAgent, startInRunner);
	app.setHandlers(modeHandlers);

	const instance = render(<Root app={app} />, { exitOnCtrlC: false });
	await instance.waitUntilExit();
}

/** Launch the multi-loop dashboard without coupling it to registry persistence. */
export async function runDashboard(adapter: LoopDashboardAdapter): Promise<void> {
	const app = new DashboardApp(adapter, modeHandlers);
	app.start();
	const instance = render(<DashboardRoot app={app} />, { exitOnCtrlC: false });
	await instance.waitUntilExit();
}

function Root({ app }: { app: App }): React.JSX.Element {
	const { exit } = useApp();
	const { stdout } = useStdout();

	useSyncExternalStore(app.subscribe, () => app.version);

	// Keep the app's notion of the screen size current so input handlers can run
	// graph scroll math without the frame in hand. The footer/status rows live
	// inside the Ink layout, so the full terminal area is the viewport.
	const columns = stdout.columns || 80;
	const rows = stdout.rows || 24;
	app.setViewport({ x: 0, y: 0, width: columns, height: rows });

	useEffect(() => {
		const onResize = () => app.invalidate();
		stdout.on("resize", onResize);
		return () => {
			stdout.off("resize", onResize);
		};
	}, [app, stdout]);

	// A brisk tick keeps spinners and elapsed timers animating smoothly.
	useEffect(() => {
		const ticker = setInterval(() => app.tick(), 100);
		return () => clearInterval(ticker);
	}, [app]);

	// The active loop file is the shared editing surface for the assistant and
	// external editors. A modest poll keeps the graph hot without wasting redraws.
	useEffect(() => {
		const watcher = setInterval(() => app.pollLoopFile(), 400);
		return () => clearInterval(watcher);
	}, [app]);

	// Ask the terminal for click reports while the framed TUI is visible. Select
	// mode turns this off so native drag-to-copy keeps working unchanged.
	useEffect(() => {
		if (!stdout.isTTY || app.selectMode) return;
		stdout.write("\u001b[?1000h\u001b[?1002h\u001b[?1003h\u001b[?1006h");
		return () => {
			stdout.write("\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[?1006l");
		};
	}, [app.selectMode, stdout]);

	useInput((input, key) => {
		const mouse = parseTerminalMouse(input);
		if (mouse !== undefined) {
			app.onMouse(mouse);
			app.invalidate();
			return;
		}
		// Bracketed paste arrives as one multi-character input chunk.
		if (input.length > 1 && !key.ctrl && !key.meta && input.includes("\n")) {
			app.onPaste(input);
		} else {
			app.onKey(keyFromInk(input, key));
		}
		app.invalidate();
	});

	useEffect(() => {
		if (app.quit) exit();
	});

	if (app.quit) {
		return <Box />;
	}
	return <ScreenErrorBoundary app={app} />;
}

function DashboardRoot({ app }: { app: DashboardApp }): React.JSX.Element {
	const { exit } = useApp();
	const { stdout } = useStdout();

	useSyncExternalStore(app.subscribe, () => app.version);

	const columns = stdout.columns || 80;
	const rows = stdout.rows || 24;
	app.setViewport({ x: 0, y: 0, width: columns, height: rows });

	useEffect(() => {
		const onResize = () => app.invalidate();
		stdout.on("resize", onResize);
		return () => {
			stdout.off("resize", onResize);
		};
	}, [app, stdout]);

	useEffect(() => {
		const ticker = setInterval(() => app.tick(), 100);
		return () => clearInterval(ticker);
	}, [app]);

	useEffect(() => {
		const watcher = setInterval(() => app.pollLoopFile(), 400);
		return () => clearInterval(watcher);
	}, [app]);

	// Registry, state, and message polling stays behind DashboardApp's model
	// boundary. It observes durable facts only and never schedules loop nodes.
	useEffect(() => {
		const watcher = setInterval(() => app.pollWorkspace(), 750);
		return () => clearInterval(watcher);
	}, [app]);

	useEffect(() => {
		if (!stdout.isTTY || app.selectMode) return;
		stdout.write("\u001b[?1000h\u001b[?1002h\u001b[?1003h\u001b[?1006h");
		return () => {
			stdout.write("\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[?1006l");
		};
	}, [app.selectMode, stdout]);

	useInput((input, key) => {
		const mouse = parseTerminalMouse(input);
		if (mouse !== undefined) {
			app.onMouse(mouse);
			app.invalidate();
			return;
		}
		if (input.length > 1 && !key.ctrl && !key.meta && input.includes("\n")) {
			app.onPaste(input);
		} else {
			app.onKey(keyFromInk(input, key));
		}
		app.invalidate();
	});

	useEffect(() => {
		if (app.quit) exit();
	});

	useEffect(() => () => app.dispose(), [app]);

	if (app.quit) return <Box />;
	const loop = app.loopApp();
	return loop === undefined ? (
		<DashboardScreenErrorBoundary app={app} />
	) : (
		<ScreenErrorBoundary app={loop} />
	);
}

class ScreenErrorBoundary extends React.Component<
	{ app: App },
	{ error: Error | undefined }
> {
	override state = { error: undefined as Error | undefined };

	static getDerivedStateFromError(error: Error) {
		return { error };
	}

	override render() {
		if (this.state.error !== undefined) {
			return (
				<Box flexDirection="column">
					<Text color="red">render error: {this.state.error.message}</Text>
					<Text dimColor>{this.state.error.stack ?? ""}</Text>
				</Box>
			);
		}
		return <Screen app={this.props.app} />;
	}
}

class DashboardScreenErrorBoundary extends React.Component<
	{ app: DashboardApp },
	{ error: Error | undefined }
> {
	override state = { error: undefined as Error | undefined };

	static getDerivedStateFromError(error: Error) {
		return { error };
	}

	override render() {
		if (this.state.error !== undefined) {
			return (
				<Box flexDirection="column">
					<Text color="red">dashboard render error: {this.state.error.message}</Text>
					<Text dimColor>{this.state.error.stack ?? ""}</Text>
				</Box>
			);
		}
		return <DashboardScreen app={this.props.app} />;
	}
}
