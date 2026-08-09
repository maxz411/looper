// Review-mode rendering. All layout numbers come from layout.ts so the drawn
// panes match the scroll math in index.ts. Borders are drawn manually because
// Ink's borderStyle cannot keep a title inside the border row; this preserves
// exact `width-2` x `height-2` content geometry.

import { Box, Text } from "ink";
import React from "react";

import {
	reviewFileDisplayPath,
	reviewFileId,
	reviewFileStatusShort,
	reviewScopeLabel,
	type DiffRowKind,
	type FileDiff,
	type QuickAccessSlot,
	type ReviewChatRole,
	type ReviewFile,
	type ReviewSearchResult,
	type SideBySideRow,
} from "../../review/index.ts";
import type { Rect } from "../graph.ts";
import { visualRows } from "../components/canvas.ts";
import type { App } from "../store.ts";
import { modeBarBackground } from "../theme.ts";
import {
	centeredRect,
	reviewScreenLayout,
	sideBySidePaneWidths,
	sideBySideRows,
} from "./layout.ts";
import type { QuickSearchState } from "./quick-search.ts";
import {
	orderedFiles,
	reviewState,
	selectedFile,
	selectedIndex,
	type LoadState,
	type ReviewState,
} from "./state.ts";

/** Subtle row backgrounds: enough to group a change at a glance without shouting. */
const ADDED_BG = "#005f00"; // ansi 22
const REMOVED_BG = "#5f0000"; // ansi 52
const FILLER_BG = "#262626"; // ansi 235

/** A styled run of text; the ink-free building block used by the pure helpers. */
export interface StyledSpan {
	text: string;
	color?: string;
	backgroundColor?: string;
	bold?: boolean;
	inverse?: boolean;
}

/**
 * How one side of a row should read: an unchanged line, the added/removed half
 * of a change, or filler for the side that has no line at all.
 */
export type RowFace = "context" | "added" | "removed" | "filler";

export function resolveRowFace(kind: DiffRowKind, oldSide: boolean): RowFace {
	switch (kind) {
		case "context":
			return "context";
		case "added":
			return oldSide ? "filler" : "added";
		case "removed":
			return oldSide ? "removed" : "filler";
		// A modification is a removed line paired with an added line, so each
		// side wears the matching colour instead of a separate "modified" hue.
		case "modified":
			return oldSide ? "removed" : "added";
	}
}

/** The gutter sign, text colour, and optional row background for this face. */
export function rowFaceStyle(face: RowFace): {
	sign: string;
	color: string | undefined;
	backgroundColor: string | undefined;
} {
	switch (face) {
		case "context":
			return { sign: " ", color: undefined, backgroundColor: undefined };
		case "added":
			return { sign: "+", color: "greenBright", backgroundColor: ADDED_BG };
		case "removed":
			return { sign: "-", color: "redBright", backgroundColor: REMOVED_BG };
		case "filler":
			return { sign: " ", color: "gray", backgroundColor: FILLER_BG };
	}
}

export function countChanges(rows: SideBySideRow[]): [number, number, number] {
	let added = 0;
	let removed = 0;
	let modified = 0;
	for (const row of rows) {
		if (row.kind === "added") added += 1;
		else if (row.kind === "removed") removed += 1;
		else if (row.kind === "modified") modified += 1;
	}
	return [added, removed, modified];
}

export function clipText(text: string, width: number, xScroll: number): string {
	if (width === 0) {
		return "";
	}
	return [...text].slice(xScroll, xScroll + width).join("");
}

/**
 * One side of a single diff row: a line number, a change sign, then the text,
 * tinted across the full pane width so additions and removals read at a glance.
 * The absent side of an add/remove is drawn as faint filler, so the eye lands
 * on which side actually carries the line.
 */
export function diffLineSpans(
	lineNumber: number | undefined,
	text: string,
	kind: DiffRowKind,
	oldSide: boolean,
	width: number,
	xScroll: number,
): StyledSpan[] {
	const face = resolveRowFace(kind, oldSide);
	if (face === "filler") {
		return [{ text: " ".repeat(width), backgroundColor: FILLER_BG }];
	}

	const { sign, color, backgroundColor } = rowFaceStyle(face);
	const number = lineNumber !== undefined ? String(lineNumber).padStart(4) : "    ";
	const textWidth = Math.max(0, width - 7);
	const clipped = clipText(text, textWidth, xScroll);
	const padded = clipped.padEnd(textWidth);

	return [
		{ text: number, color: "gray", backgroundColor },
		{ text: " ", color: "gray", backgroundColor },
		{ text: sign, color, backgroundColor, bold: true },
		{ text: " ", color: "gray", backgroundColor },
		{ text: padded, color, backgroundColor },
	];
}

/**
 * A diff pane heading: name, optional quick-access badge, and a coloured change
 * count (e.g. `+18` / `-7`) so the size of the change is visible up front.
 */
export function paneTitleSpans(
	name: string,
	badge: string,
	sign: string,
	count: number,
	color: string,
): StyledSpan[] {
	const spans: StyledSpan[] = [{ text: ` ${name}${badge} ` }];
	if (count > 0) {
		spans.push({ text: `${sign}${count} `, color, bold: true });
	}
	return spans;
}

// --- components -----------------------------------------------------------------

export function ReviewScreen({ app }: { app: App }): React.JSX.Element {
	const area = app.viewport();
	const layout = reviewScreenLayout(area);
	return (
		<Box flexDirection="column" width={area.width} height={area.height}>
			<Box flexDirection="row" height={layout.main.height}>
				<MainPanel app={app} area={layout.main} />
				<RightPanel app={app} area={layout.right} />
			</Box>
			{layout.footer.height > 0 && <FooterLine app={app} width={area.width} />}
			{layout.status.height > 0 && <StatusLine app={app} width={area.width} />}
		</Box>
	);
}

function MainPanel({ app, area }: { app: App; area: Rect }): React.JSX.Element {
	const state = reviewState(app);
	const inner: Rect = { x: 0, y: 0, width: area.width - 2, height: area.height - 2 };
	return (
		<Frame width={area.width} height={area.height}>
			{state.quickSearch !== undefined ? (
				<QuickSearchPopup search={state.quickSearch} inner={inner} />
			) : (
				<DiffContent app={app} width={inner.width} height={inner.height} />
			)}
		</Frame>
	);
}

function RightPanel({ app, area }: { app: App; area: Rect }): React.JSX.Element {
	const state = reviewState(app);
	if (state.rightPanel === "chat") {
		return <ChatPanel app={app} area={area} />;
	}
	if (state.search.mode !== "idle") {
		return <SearchPanel app={app} area={area} />;
	}
	return <FileListPanel app={app} area={area} />;
}

function FileListPanel({ app, area }: { app: App; area: Rect }): React.JSX.Element {
	const state = reviewState(app);
	const height = Math.max(0, area.height - 2);
	let content: React.ReactNode;
	switch (state.files.kind) {
		case "idle":
			content = <Dim text="review files are not loaded" />;
			break;
		case "loading":
			content = <Dim text="loading changed files..." />;
			break;
		case "failed":
			content = <ErrorText text={state.files.error} />;
			break;
		case "ready": {
			if (state.files.value.length === 0) {
				content = <Dim text="no changed files" />;
				break;
			}
			const files = orderedFiles(app);
			if (files === undefined) {
				content = <Dim text="review files are not loaded" />;
				break;
			}
			const selected = selectedIndex(app);
			const start = Math.max(0, (selected ?? 0) - Math.floor(height / 2));
			const end = Math.min(start + height, files.length);
			content = files.slice(start, end).map((file, offset) => {
				const index = start + offset;
				const isSelected = index === selected;
				const badge = slotBadgeForFile(state, file);
				return (
					<Text key={index} wrap="truncate">
						<Text color="gray">{`${String(index + 1).padStart(2)} `}</Text>
						<Text {...statusStyle(file)}>{`${reviewFileStatusShort(file.status)} `}</Text>
						{badge !== undefined && <Text color="magenta">{`[${badge}] `}</Text>}
						<Text
							color={isSelected ? "cyan" : undefined}
							bold={isSelected}
							inverse={isSelected}
						>
							{reviewFileDisplayPath(file)}
						</Text>
					</Text>
				);
			});
			break;
		}
	}
	return (
		<Frame width={area.width} height={area.height} title={[{ text: " file tree " }]}>
			{content}
		</Frame>
	);
}

function SearchPanel({ app, area }: { app: App; area: Rect }): React.JSX.Element {
	const search = reviewState(app).search;
	const title =
		search.mode === "input" ? ` rg query: ${search.query} ` : ` rg results: ${search.query} `;
	const height = Math.max(0, area.height - 2);

	let content: React.ReactNode;
	if (search.results.kind === "idle" && search.mode === "input") {
		content = (
			<Text wrap="truncate">
				{search.query}
				<Text backgroundColor="cyan"> </Text>
			</Text>
		);
	} else {
		switch (search.results.kind) {
			case "idle":
				content = <Dim text="type a query and press Enter" />;
				break;
			case "loading":
				content = <Dim text="running rg --json..." />;
				break;
			case "failed":
				content = <ErrorText text={search.results.error} />;
				break;
			case "ready": {
				const results = search.results.value;
				if (results.length === 0) {
					content = <Dim text="no matches" />;
					break;
				}
				const start = Math.max(0, search.selected - Math.floor(height / 2));
				const end = Math.min(start + height, results.length);
				content = results.slice(start, end).map((result, offset) => {
					const index = start + offset;
					const isSelected = index === search.selected;
					const column = result.column !== undefined ? `:${result.column}` : "";
					return (
						<Text key={index} wrap="truncate">
							<Text
								color={isSelected ? "cyan" : undefined}
								bold={isSelected}
								inverse={isSelected}
							>
								{`${result.path}:${result.lineNumber}${column} `}
							</Text>
							<Text>{result.preview}</Text>
						</Text>
					);
				});
				break;
			}
		}
	}
	return (
		<Frame width={area.width} height={area.height} title={[{ text: title }]}>
			{content}
		</Frame>
	);
}

function ChatPanel({ app, area }: { app: App; area: Rect }): React.JSX.Element {
	const chat = reviewState(app).chat;
	const running = chat.running ? " | running" : "";
	const title = ` ai chat | ${chat.agent} | read-only${running} `;
	const innerWidth = Math.max(0, area.width - 2);
	const innerHeight = Math.max(0, area.height - 2);
	const inputHeight = Math.min(3, innerHeight);
	const messagesHeight = Math.max(0, innerHeight - inputHeight);
	const active = chat.input !== undefined;

	const rows = chat.messages.flatMap((message) =>
		visualRows(`${chatRoleLabel(message.role)}: ${message.text}`, Math.max(1, innerWidth)).map(
			(text) => ({ text, role: message.role }),
		),
	);
	const scrollLimit = Math.max(0, rows.length - messagesHeight);
	chat.scroll = Math.min(chat.scroll, scrollLimit);
	const end = Math.max(0, rows.length - chat.scroll);
	const visible = rows.slice(Math.max(0, end - messagesHeight), end);
	const messages =
		chat.messages.length === 0 ? (
			<Dim text="no review chat yet" />
		) : (
			stackedReviewLines(
				visible.map((row) => (
					<Text color={chatRoleColor(row.role)}>{row.text === "" ? " " : row.text}</Text>
				)),
			)
		);

	return (
		<Frame width={area.width} height={area.height} title={[{ text: title }]}>
			<Box flexDirection="column" height={messagesHeight} overflow="hidden">
				{messages}
			</Box>
			<Frame
				width={innerWidth}
				height={inputHeight}
				title={[{ text: " message " }]}
				borderColor={active ? "cyan" : "gray"}
				borderBold={active}
			>
				{active ? (
					<Text wrap="truncate">
						{"> "}
						{chat.input}
						<Text backgroundColor="cyan"> </Text>
					</Text>
				) : (
					<Text color="gray">{"> "}</Text>
				)}
			</Frame>
		</Frame>
	);
}

function DiffContent({
	app,
	width,
	height,
}: {
	app: App;
	width: number;
	height: number;
}): React.JSX.Element {
	const state = reviewState(app);
	const file = selectedFile(app);
	if (file === undefined) {
		return <Dim text="select a changed file" />;
	}
	const diff: LoadState<FileDiff> = state.diffs.get(file.path) ?? { kind: "idle" };
	switch (diff.kind) {
		case "idle":
			return <Dim text="diff is not loaded" />;
		case "loading":
			return <Dim text="loading diff..." />;
		case "failed":
			return <ErrorText text={diff.error} />;
		case "ready": {
			const kind = diff.value.kind;
			if (kind.kind === "binary") {
				return <ErrorText text={kind.message} />;
			}
			if (kind.rows.length === 0) {
				return <Dim text={kind.notice ?? "no textual diff"} />;
			}
			return <SideBySide app={app} width={width} height={height} rows={kind.rows} file={file} />;
		}
	}
}

function SideBySide({
	app,
	width,
	height,
	rows,
	file,
}: {
	app: App;
	width: number;
	height: number;
	rows: SideBySideRow[];
	file: ReviewFile;
}): React.JSX.Element {
	const state = reviewState(app);
	const [oldWidth, newWidth] = sideBySidePaneWidths({ x: 0, y: 0, width, height });
	const slot = slotBadgeForFile(state, file);
	const badge = slot !== undefined ? ` [${slot}]` : "";
	const [added, removed, modified] = countChanges(rows);
	const visibleRows = sideBySideRows({ x: 0, y: 0, width, height });
	const visible = rows.slice(state.diffScroll, state.diffScroll + visibleRows);

	const pane = (paneWidth: number, oldSide: boolean, title: StyledSpan[]) => (
		<Frame width={paneWidth} height={height} title={title}>
			{visible.map((row, index) => (
				<Text key={index} wrap="truncate">
					{diffLineSpans(
						oldSide ? row.oldLine : row.newLine,
						oldSide ? row.oldText : row.newText,
						row.kind,
						oldSide,
						Math.max(0, paneWidth - 2),
						state.diffXScroll,
					).map((span, spanIndex) => (
						<Text
							key={spanIndex}
							color={span.color}
							backgroundColor={span.backgroundColor}
							bold={span.bold}
						>
							{span.text}
						</Text>
					))}
				</Text>
			))}
		</Frame>
	);

	return (
		<Box flexDirection="row" width={width} height={height}>
			{pane(oldWidth, true, paneTitleSpans("old", badge, "-", removed + modified, "red"))}
			{pane(newWidth, false, paneTitleSpans("new", badge, "+", added + modified, "green"))}
		</Box>
	);
}

function QuickSearchPopup({
	search,
	inner,
}: {
	search: QuickSearchState;
	inner: Rect;
}): React.JSX.Element {
	const popup = centeredRect(78, 58, inner);
	const popupInnerHeight = Math.max(0, popup.height - 2);
	const resultsHeight = Math.max(0, popupInnerHeight - 1);

	let content: React.ReactNode;
	switch (search.results.kind) {
		case "idle":
			content =
				search.query.trim().length === 0 ? (
					<Dim text="type to search review files" />
				) : (
					<Dim text="no search has run yet" />
				);
			break;
		case "loading":
			content = <Dim text="running rg --json..." />;
			break;
		case "failed":
			content = <ErrorText text={search.results.error} />;
			break;
		case "ready":
			content =
				search.results.value.length === 0 ? (
					<Dim text="no file results" />
				) : (
					quickSearchResultRows(search, search.results.value, resultsHeight)
				);
			break;
	}

	return (
		<Box marginLeft={popup.x - inner.x} marginTop={popup.y - inner.y}>
			<Frame
				width={popup.width}
				height={popup.height}
				borderColor="cyan"
				title={[{ text: ` quick search: ${search.query} ` }]}
			>
				<Box flexDirection="column" height={resultsHeight} overflow="hidden">
					{content}
				</Box>
				<Text color="gray" wrap="truncate">
					{"type query  Up/Down result  Enter select  Esc cancel"}
				</Text>
			</Frame>
		</Box>
	);
}

function quickSearchResultRows(
	search: QuickSearchState,
	results: ReviewSearchResult[],
	height: number,
): React.ReactNode {
	const start = Math.max(0, search.selected - Math.floor(height / 2));
	const end = Math.min(start + height, results.length);
	return results.slice(start, end).map((result, offset) => {
		const index = start + offset;
		const isSelected = index === search.selected;
		const location =
			result.lineNumber !== undefined
				? `:${result.lineNumber}${result.column !== undefined ? `:${result.column}` : ""}`
				: "";
		return (
			<Text key={index} wrap="truncate">
				<Text color={isSelected ? "cyan" : undefined} bold={isSelected} inverse={isSelected}>
					{`${result.path}${location} `}
				</Text>
				<Text color="gray">{result.preview}</Text>
			</Text>
		);
	});
}

function FooterLine({ app, width }: { app: App; width: number }): React.JSX.Element {
	const state = reviewState(app);
	let hint: string;
	if (state.quickSearch !== undefined) {
		hint = "QUICK SEARCH  type query  Up/Down:result  Enter:select  Esc:cancel";
	} else if (state.chat.input !== undefined) {
		hint = "CHAT  Enter:send  Esc:cancel";
	} else if (state.search.mode === "input") {
		hint = "SEARCH  type query  Enter:rg  Esc:cancel";
	} else if (state.search.mode === "results") {
		hint = "SEARCH RESULTS  j/k:result  Enter:open  /:new search  Esc:close";
	} else if (state.pending === "pin") {
		hint = "PIN  assign:p1..p9  Esc:cancel";
	} else if (state.pending === "mode") {
		hint = "MODE  smart:m1  alphabetical:m2  ai:m3  Esc:cancel";
	} else {
		hint =
			"Tab:file tree/chat  Space:quick search  m*:mode  p*:pin  1..9:jump  j/k:files  PgUp/PgDn:diff  h/l:wide  / or s:search  Enter:chat  g:agent cli  u:refresh  e/Esc:edit";
	}
	return (
		<Box width={width} height={1}>
			<Text color="white" backgroundColor={modeBarBackground("review")} wrap="truncate">
				{hint.padEnd(width)}
			</Text>
		</Box>
	);
}

function StatusLine({ app, width }: { app: App; width: number }): React.JSX.Element {
	const state = reviewState(app);
	const file = selectedFile(app);
	const fileLabel = file !== undefined ? reviewFileDisplayPath(file) : "-";
	const text = ` REVIEW  ${reviewScopeLabel(state.scope)}  file ${fileLabel}  |  ${app.status}`;
	return (
		<Box width={width} height={1}>
			<Text backgroundColor={modeBarBackground("review")} color="white" wrap="truncate">
				{text.padEnd(width)}
			</Text>
		</Box>
	);
}

// --- shared bits ------------------------------------------------------------------

function slotBadgeForFile(state: ReviewState, file: ReviewFile): QuickAccessSlot | undefined {
	return state.quickAccess.slotFor(reviewFileId(file));
}

function statusStyle(file: ReviewFile): { color: string; bold?: boolean } {
	switch (file.status) {
		case "added":
		case "untracked":
			return { color: "green" };
		case "deleted":
			return { color: "red" };
		case "renamed":
		case "copied":
			return { color: "blue" };
		case "conflict":
			return { color: "red", bold: true };
		case "modified":
		case "type-changed":
			return { color: "yellow" };
	}
}

function chatRoleLabel(role: ReviewChatRole): string {
	switch (role) {
		case "user":
			return "you";
		case "assistant":
			return "agent";
		case "system":
			return "system";
	}
}

function chatRoleColor(role: ReviewChatRole): string | undefined {
	switch (role) {
		case "user":
			return "cyan";
		case "assistant":
			return undefined;
		case "system":
			return "gray";
	}
}

function stackedReviewLines(lines: React.ReactNode[]): React.ReactNode {
	return (
		<Text>
			{lines.map((line, index) => (
				<React.Fragment key={index}>
					{index > 0 ? "\n" : null}
					{line}
				</React.Fragment>
			))}
		</Text>
	);
}

function Dim({ text }: { text: string }): React.JSX.Element {
	return (
		<Text color="gray" wrap="wrap">
			{text}
		</Text>
	);
}

function ErrorText({ text }: { text: string }): React.JSX.Element {
	return (
		<Text color="red" wrap="wrap">
			{text}
		</Text>
	);
}

/**
 * A manually drawn bordered pane that keeps the title in the top border row
 * while preserving an exact `width-2` x `height-2` inner area under Ink.
 */
function Frame({
	width,
	height,
	title,
	borderColor,
	borderBold,
	children,
}: {
	width: number;
	height: number;
	title?: StyledSpan[];
	borderColor?: string;
	borderBold?: boolean;
	children?: React.ReactNode;
}): React.JSX.Element {
	if (width < 2 || height < 2) {
		return <Box width={Math.max(0, width)} height={Math.max(0, height)} flexShrink={0} />;
	}
	const innerWidth = width - 2;
	const innerHeight = height - 2;

	// Truncate the title spans to the inner width.
	const titleSpans: StyledSpan[] = [];
	let titleLen = 0;
	for (const span of title ?? []) {
		if (titleLen >= innerWidth) break;
		const chars = [...span.text].slice(0, innerWidth - titleLen);
		titleLen += chars.length;
		titleSpans.push({ ...span, text: chars.join("") });
	}

	const sideBorder = Array.from({ length: innerHeight }, () => "│").join("\n");

	return (
		<Box flexDirection="column" width={width} height={height} flexShrink={0}>
			<Text wrap="truncate">
				<Text color={borderColor} bold={borderBold}>
					╭
				</Text>
				{titleSpans.map((span, index) => (
					<Text key={index} color={span.color} bold={span.bold}>
						{span.text}
					</Text>
				))}
				<Text color={borderColor} bold={borderBold}>
					{`${"─".repeat(Math.max(0, innerWidth - titleLen))}╮`}
				</Text>
			</Text>
			<Box flexDirection="row" height={innerHeight}>
				<Box width={1} flexShrink={0}>
					<Text color={borderColor} bold={borderBold}>
						{sideBorder}
					</Text>
				</Box>
				<Box
					flexDirection="column"
					width={innerWidth}
					height={innerHeight}
					overflow="hidden"
					flexShrink={0}
				>
					{children}
				</Box>
				<Box width={1} flexShrink={0}>
					<Text color={borderColor} bold={borderBold}>
						{sideBorder}
					</Text>
				</Box>
			</Box>
			<Text wrap="truncate">
				<Text color={borderColor} bold={borderBold}>
					{`╰${"─".repeat(innerWidth)}╯`}
				</Text>
			</Text>
		</Box>
	);
}
