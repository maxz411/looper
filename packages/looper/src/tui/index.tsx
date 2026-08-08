// Terminal setup and the Ink event loop that ties input, run events, and
// redraws together (the port of src/tui/mod.rs).

import { Box, render, Text, useApp, useInput, useStdout } from "ink";
import React, { useEffect, useSyncExternalStore } from "react";

import type { AgentKind, Tree } from "../tree.ts";
import * as editor from "./editor.ts";
import { keyFromInk } from "./keys.ts";
import { Screen } from "./render.tsx";
import * as review from "./review/index.ts";
import { App } from "./store.ts";

/** Launch the TUI. `startInRunner` immediately runs the tree (used by `run`/`loop`). */
export async function runTui(
	tree: Tree,
	path: string | undefined,
	defaultAgent: AgentKind,
	startInRunner: boolean,
): Promise<void> {
	const app = new App(tree, path, defaultAgent, startInRunner);
	app.setHandlers({
		editorOnKey: editor.onKey,
		editorPaste: editor.paste,
		reviewOnKey: review.onKey,
		reviewOnPaste: review.onPaste,
	});

	const instance = render(<Root app={app} />, { exitOnCtrlC: false });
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

	useInput((input, key) => {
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
