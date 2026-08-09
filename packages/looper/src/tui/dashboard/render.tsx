// Ink dashboard components. Geometry and interaction semantics come from pure
// helpers so this file remains presentation-only.

import { Box, Text } from "ink";
import React from "react";

import type { LoopQuestionMessage, LoopSummary } from "../../multi-loop/contracts.ts";
import { renderLoopCard, sanitizeTerminalText, terminalCapabilities } from "./card.ts";
import {
	dashboardGridLayout,
	dashboardMessagesLayout,
	dashboardScreenLayout,
	dashboardWorkspaceLayout,
} from "./layout.ts";
import type { DashboardAnswerDraft, DashboardApp } from "./state.ts";

export function DashboardScreen({ app }: { app: DashboardApp }): React.JSX.Element {
	const area = app.viewport();
	if (area.width < 1 || area.height < 1) return <Box />;
	const screen = dashboardScreenLayout(area);
	const panes = dashboardWorkspaceLayout(screen.grid, app.view.workspace);
	const capabilities = terminalCapabilities();
	const issue = app.snapshot.issues[0];
	const summary = app.snapshot.loading
		? "Loading loops…"
		: `${app.snapshot.loops.length} loop${app.snapshot.loops.length === 1 ? "" : "s"} · ${app.snapshot.messages.length} message${app.snapshot.messages.length === 1 ? "" : "s"}`;
	const status = sanitizeTerminalText(
		app.openingLoopId !== undefined ? `opening ${app.openingLoopId}…` : app.status,
	);

	return (
		<Box position="relative" width={area.width} height={area.height} overflow="hidden">
			<Box
				position="absolute"
				left={screen.header.x - area.x}
				top={screen.header.y - area.y}
				width={screen.header.width}
				height={screen.header.height}
				flexDirection="column"
			>
				<Box justifyContent="space-between">
					<Text bold color={capabilities.color ? "cyan" : undefined} wrap="truncate">
						LOOPER · production line
					</Text>
					<Text wrap="truncate">
						{workspaceTabs(app)}
					</Text>
				</Box>
				<Text color={issue === undefined ? "gray" : capabilities.color ? "red" : undefined} wrap="truncate">
					{issue === undefined ? summary : `workspace issue: ${sanitizeTerminalText(issue.message)}`}
				</Text>
			</Box>

			{panes.grid === undefined ? null : (
				<GridPane app={app} area={area} pane={panes.grid} />
			)}
			{panes.messages === undefined ? null : (
				<MessagesPane app={app} area={area} pane={panes.messages} />
			)}

			<Box
				position="absolute"
				left={screen.footer.x - area.x}
				top={screen.footer.y - area.y}
				width={screen.footer.width}
				height={screen.footer.height}
				flexDirection="column"
			>
				<Text wrap="truncate">{status}</Text>
				<Text color="gray" wrap="truncate">
					{footerHelp(app)}
				</Text>
			</Box>
		</Box>
	);
}

function GridPane({
	app,
	area,
	pane,
}: {
	app: DashboardApp;
	area: { x: number; y: number; width: number; height: number };
	pane: { x: number; y: number; width: number; height: number };
}): React.JSX.Element {
	const grid = dashboardGridLayout(pane, app.snapshot.loops, app.gridScrollRow);
	if (app.snapshot.loops.length === 0) {
		return (
			<DashboardEmptyState
				loading={app.snapshot.loading}
				left={pane.x - area.x}
				top={pane.y - area.y}
				width={pane.width}
			/>
		);
	}
	return (
		<>
			{grid.cards.map((card) => {
				const loop = app.snapshot.loops[card.index];
				if (loop === undefined) return null;
				return (
					<LoopCard
						key={loop.id}
						loop={loop}
						selected={loop.id === app.view.selectedLoopId}
						width={card.width}
						left={card.x - area.x}
						top={card.y - area.y}
					/>
				);
			})}
		</>
	);
}

function MessagesPane({
	app,
	area,
	pane,
}: {
	app: DashboardApp;
	area: { x: number; y: number; width: number; height: number };
	pane: { x: number; y: number; width: number; height: number };
}): React.JSX.Element {
	const layout = dashboardMessagesLayout(pane, app.snapshot.messages, app.messageScrollRow);
	const focused = app.view.focus === "messages";
	const selected = app.selectedMessage();
	const detailLines = messageDetailLines(app, selected, Math.max(1, layout.detail.width - 4));
	const visibleDetail = detailLines.slice(
		app.messageDetailScroll,
		app.messageDetailScroll + Math.max(0, layout.detail.height - 2),
	);
	const queueTitle =
		app.snapshot.messages.length === 0
			? "MESSAGES · empty"
			: `MESSAGES · ${app.messageScrollRow + 1}-${Math.min(
					app.snapshot.messages.length,
					app.messageScrollRow + layout.visibleRows,
				)}/${app.snapshot.messages.length}`;

	return (
		<>
			<Box
				position="absolute"
				left={layout.queue.x - area.x}
				top={layout.queue.y - area.y}
				width={layout.queue.width}
				height={layout.queue.height}
				borderStyle="round"
				borderColor={focused ? "cyan" : "gray"}
			/>
			<Box
				position="absolute"
				left={layout.queue.x - area.x + 2}
				top={layout.queue.y - area.y}
				width={Math.max(0, layout.queue.width - 4)}
			>
				<Text bold={focused} wrap="truncate"> {queueTitle} </Text>
			</Box>
			{app.snapshot.messages.length === 0 ? (
				<Box
					position="absolute"
					left={layout.queue.x - area.x + 2}
					top={layout.queue.y - area.y + 2}
					width={Math.max(0, layout.queue.width - 4)}
				>
					<Text color="gray" wrap="wrap">No loops are waiting for input.</Text>
				</Box>
			) : (
				layout.rows.map((row) => {
					const message = app.snapshot.messages[row.index];
					if (message === undefined) return null;
					const loop = app.snapshot.loops.find((item) => item.id === message.loopId);
					const isSelected = message.id === app.view.selectedMessageId;
					return (
						<Box
							key={message.id}
							position="absolute"
							left={row.x - area.x}
							top={row.y - area.y}
							width={row.width}
							height={row.height}
							flexDirection="column"
						>
							<Text bold={isSelected} color={messageColor(message)} wrap="truncate">
								{isSelected ? "› " : "  "}{sanitizeTerminalText(loop?.name ?? message.loopId)} · {message.state}
							</Text>
							<Text wrap="truncate">{sanitizeTerminalText(message.request.questions[0]?.prompt ?? "Question")}</Text>
							<Text color="gray" wrap="truncate">node {message.nodeId} · {message.agent}</Text>
						</Box>
					);
				})
			)}

			{layout.detail.height < 1 ? null : (
				<>
					<Box
						position="absolute"
						left={layout.detail.x - area.x}
						top={layout.detail.y - area.y}
						width={layout.detail.width}
						height={layout.detail.height}
						borderStyle="round"
						borderColor={app.answeringMessageId === selected?.id ? "yellow" : focused ? "cyan" : "gray"}
					/>
					<Box
						position="absolute"
						left={layout.detail.x - area.x + 2}
						top={layout.detail.y - area.y}
						width={Math.max(0, layout.detail.width - 4)}
					>
						<Text bold wrap="truncate"> {app.answeringMessageId === selected?.id ? "ANSWER" : "CONTEXT"} </Text>
					</Box>
					{visibleDetail.map((line, index) => (
						<Box
							key={`${app.view.selectedMessageId ?? "empty"}-${app.messageDetailScroll + index}`}
							position="absolute"
							left={layout.detail.x - area.x + 2}
							top={layout.detail.y - area.y + 1 + index}
							width={Math.max(0, layout.detail.width - 4)}
						>
							<Text color={line.color} bold={line.bold} wrap="truncate">{line.text}</Text>
						</Box>
					))}
				</>
			)}
		</>
	);
}

interface DetailLine {
	text: string;
	color?: "gray" | "yellow" | "red" | "cyan" | "green";
	bold?: boolean;
}

function messageDetailLines(
	app: DashboardApp,
	message: LoopQuestionMessage | undefined,
	_width: number,
): DetailLine[] {
	if (message === undefined) return [{ text: "Select a message to inspect it.", color: "gray" }];
	const loop = app.snapshot.loops.find((item) => item.id === message.loopId);
	const lines: DetailLine[] = [
		{ text: sanitizeTerminalText(loop?.name ?? message.loopId), bold: true },
		{ text: sanitizeTerminalText(loop?.treePath ?? `loop ${message.loopId}`), color: "gray" },
		{ text: `node ${message.nodeId} · ${message.agent} · ${message.state}`, color: messageColor(message) },
	];
	if (message.request.context !== undefined) {
		lines.push({ text: sanitizeTerminalText(message.request.context), color: "gray" });
	}

	const draft = app.answerDraft(message.id);
	if (app.answeringMessageId === message.id && draft !== undefined) {
		return [...lines, ...answerLines(message, draft, app.submittingMessageId === message.id)];
	}
	for (const [index, question] of message.request.questions.entries()) {
		lines.push({ text: `${index + 1}. ${sanitizeTerminalText(question.prompt)}`, bold: true });
		if (question.context !== undefined) lines.push({ text: sanitizeTerminalText(question.context), color: "gray" });
		for (const option of question.options) {
			lines.push({ text: `   ○ ${sanitizeTerminalText(option.label)}` });
		}
	}
	if (message.state === "open") {
		lines.push({ text: "Enter to answer", color: "cyan", bold: true });
	} else if (message.state === "resume-failed") {
		lines.push({ text: "Your answer is saved.", color: "yellow", bold: true });
		if (message.error !== undefined) lines.push({ text: sanitizeTerminalText(message.error), color: "red" });
		lines.push({ text: "Enter or r to retry the saved answer", color: "cyan" });
	} else if (message.state === "stale") {
		lines.push({ text: sanitizeTerminalText(message.error ?? "Question owner is stale."), color: "red" });
	} else {
		lines.push({ text: "Answer dispatch in progress…", color: "yellow" });
	}
	return lines;
}

function answerLines(
	message: LoopQuestionMessage,
	draft: DashboardAnswerDraft,
	submitting: boolean,
): DetailLine[] {
	const question = message.request.questions[draft.questionIndex];
	const response = draft.responses[draft.questionIndex];
	if (question === undefined || response === undefined) return [];
	const lines: DetailLine[] = [
		{
			text: `Question ${draft.questionIndex + 1}/${draft.responses.length} · Tab switches`,
			color: "gray",
		},
		{ text: sanitizeTerminalText(question.prompt), bold: true },
	];
	if (question.context !== undefined) lines.push({ text: sanitizeTerminalText(question.context), color: "gray" });
	for (const [index, option] of question.options.entries()) {
		const selected = response.optionIds.includes(option.id);
		const cursor = index === response.optionCursor;
		lines.push({
			text: `${cursor ? "›" : " "} ${selected ? "●" : "○"} ${sanitizeTerminalText(option.label)}`,
			color: cursor ? "yellow" : undefined,
			bold: cursor,
		});
		if (option.description !== undefined && cursor) {
			lines.push({ text: `    ${sanitizeTerminalText(option.description)}`, color: "gray" });
		}
	}
	if (question.allowFreeform) {
		lines.push({
			text: `› ${sanitizeTerminalText(response.text.replace(/\s+/gu, " "))}${submitting ? "" : "▌"}`,
			color: "cyan",
		});
	}
	lines.push({
		text: submitting
			? "Submitting…"
			: "↑↓ choose · Space select · Enter submit · Esc save draft",
		color: submitting ? "yellow" : "gray",
	});
	return lines;
}

function messageColor(message: LoopQuestionMessage): "yellow" | "red" | "green" {
	switch (message.state) {
		case "open":
		case "dispatching":
			return "yellow";
		case "resume-failed":
		case "stale":
			return "red";
		case "answered":
			return "green";
	}
}

function workspaceTabs(app: DashboardApp): string {
	const tab = (label: string, active: boolean) => (active ? `[${label}]` : ` ${label} `);
	return [
		tab("Grid", app.view.workspace === "grid"),
		tab("Messages", app.view.workspace === "messages"),
		tab("Split", app.view.workspace === "split"),
	].join(" ");
}

function footerHelp(app: DashboardApp): string {
	if (app.answeringMessageId !== undefined) {
		return "type free text · ↑↓ choose · Space select · Tab next question · Enter submit · Esc keep draft";
	}
	if (app.view.focus === "messages" && app.view.workspace !== "grid") {
		return "↑↓/jk select · Enter answer/retry · scroll inspect · Tab workspace · Shift+Tab focus · Esc Grid";
	}
	return "arrows/hjkl move · Enter/double-click open · scroll · Tab workspace · r refresh · Esc unfocus · q quit";
}

function LoopCard({
	loop,
	selected,
	width,
	left,
	top,
}: {
	loop: LoopSummary;
	selected: boolean;
	width: number;
	left: number;
	top: number;
}): React.JSX.Element {
	const rendered = renderLoopCard(loop, width, selected, terminalCapabilities());
	return (
		<Box position="absolute" left={left} top={top} width={width} height={rendered.lines.length}>
			<Text color={rendered.color} bold={rendered.bold}>
				{rendered.lines.join("\n")}
			</Text>
		</Box>
	);
}

function DashboardEmptyState({
	loading,
	left,
	top,
	width,
}: {
	loading: boolean;
	left: number;
	top: number;
	width: number;
}): React.JSX.Element {
	return (
		<Box position="absolute" left={left} top={top} width={width} paddingTop={1} paddingLeft={2}>
			<Text color="gray">
				{loading
					? "Loading loops…"
					: "No loops found. Create or register a loop to start the production line."}
			</Text>
		</Box>
	);
}
