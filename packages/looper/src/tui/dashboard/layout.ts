// Pure responsive grid geometry. Rendering and input use the same rectangles,
// so arrow movement and mouse hit-testing cannot drift apart.

import type {
	DashboardWorkspace,
	LoopId,
	LoopMessageId,
	LoopQuestionMessage,
	LoopSummary,
} from "../../multi-loop/contracts.ts";
import type { Rect } from "../graph.ts";

export const DASHBOARD_HEADER_HEIGHT = 2;
export const DASHBOARD_FOOTER_HEIGHT = 2;
export const LOOP_CARD_HEIGHT = 6;
export const LOOP_CARD_GAP_X = 2;
export const LOOP_CARD_GAP_Y = 1;
export const LOOP_CARD_MIN_WIDTH = 26;
export const DASHBOARD_PANE_GAP = 1;
export const MESSAGE_ROW_HEIGHT = 3;

export interface DashboardScreenLayout {
	header: Rect;
	grid: Rect;
	footer: Rect;
}

export interface LoopCardArea extends Rect {
	index: number;
	loopId: LoopId;
	row: number;
	column: number;
}

export interface DashboardGridLayout {
	columns: number;
	cardWidth: number;
	totalRows: number;
	visibleRows: number;
	maxScrollRow: number;
	cards: readonly LoopCardArea[];
}

export interface DashboardWorkspaceLayout {
	grid?: Rect;
	messages?: Rect;
}

export interface MessageRowArea extends Rect {
	index: number;
	messageId: LoopMessageId;
}

export interface DashboardMessagesLayout {
	queue: Rect;
	detail: Rect;
	visibleRows: number;
	maxScrollRow: number;
	rows: readonly MessageRowArea[];
}

export type GridDirection = "up" | "down" | "left" | "right";

export function dashboardScreenLayout(area: Rect): DashboardScreenLayout {
	const headerHeight = Math.min(DASHBOARD_HEADER_HEIGHT, Math.max(0, area.height));
	const remaining = Math.max(0, area.height - headerHeight);
	const footerHeight = Math.min(DASHBOARD_FOOTER_HEIGHT, remaining);
	const gridHeight = Math.max(0, remaining - footerHeight);
	return {
		header: { x: area.x, y: area.y, width: area.width, height: headerHeight },
		grid: { x: area.x, y: area.y + headerHeight, width: area.width, height: gridHeight },
		footer: {
			x: area.x,
			y: area.y + headerHeight + gridHeight,
			width: area.width,
			height: footerHeight,
		},
	};
}

/** Pane rectangles for Grid, Messages, and the shared split workspace. */
export function dashboardWorkspaceLayout(
	content: Rect,
	workspace: DashboardWorkspace,
): DashboardWorkspaceLayout {
	if (workspace === "grid") return { grid: content };
	if (workspace === "messages") return { messages: content };
	const gap = content.width > 1 ? DASHBOARD_PANE_GAP : 0;
	const gridWidth = Math.max(0, Math.floor((content.width - gap) / 2));
	return {
		grid: { ...content, width: gridWidth },
		messages: {
			x: content.x + gridWidth + gap,
			y: content.y,
			width: Math.max(0, content.width - gridWidth - gap),
			height: content.height,
		},
	};
}

/** Queue/detail geometry shared by rendering, scrolling, and mouse hit tests. */
export function dashboardMessagesLayout(
	area: Rect,
	messages: readonly LoopQuestionMessage[],
	scrollRow = 0,
): DashboardMessagesLayout {
	const queueHeight = Math.min(
		Math.max(0, area.height),
		Math.max(5, Math.min(11, Math.floor(area.height * 0.42))),
	);
	const gap = area.height > queueHeight ? 1 : 0;
	const queue = { ...area, height: queueHeight };
	const detail: Rect = {
		x: area.x,
		y: area.y + queueHeight + gap,
		width: area.width,
		height: Math.max(0, area.height - queueHeight - gap),
	};
	// One cell on each side belongs to the rounded frame. The first inner row is
	// the queue heading; message rows start below it.
	const innerHeight = Math.max(0, queue.height - 3);
	const visibleRows = Math.max(1, Math.floor(innerHeight / MESSAGE_ROW_HEIGHT));
	const maxScrollRow = Math.max(0, messages.length - visibleRows);
	const clampedScroll = Math.min(Math.max(0, scrollRow), maxScrollRow);
	const rows: MessageRowArea[] = [];
	for (let index = clampedScroll; index < messages.length; index += 1) {
		const message = messages[index];
		if (message === undefined) continue;
		const visibleIndex = index - clampedScroll;
		const y = queue.y + 2 + visibleIndex * MESSAGE_ROW_HEIGHT;
		if (y + MESSAGE_ROW_HEIGHT > queue.y + queue.height) break;
		rows.push({
			index,
			messageId: message.id,
			x: queue.x + 1,
			y,
			width: Math.max(0, queue.width - 2),
			height: MESSAGE_ROW_HEIGHT,
		});
	}
	return { queue, detail, visibleRows, maxScrollRow, rows };
}

export function messageAtPoint(
	layout: DashboardMessagesLayout,
	x: number,
	y: number,
): LoopMessageId | undefined {
	return layout.rows.find(
		(row) => x >= row.x && x < row.x + row.width && y >= row.y && y < row.y + row.height,
	)?.messageId;
}

export function dashboardGridLayout(
	area: Rect,
	loops: readonly LoopSummary[],
	scrollRow = 0,
): DashboardGridLayout {
	const availableWidth = Math.max(1, area.width);
	const columns = Math.max(
		1,
		Math.min(
			Math.max(1, loops.length),
			Math.floor((availableWidth + LOOP_CARD_GAP_X) / (LOOP_CARD_MIN_WIDTH + LOOP_CARD_GAP_X)),
		),
	);
	const cardWidth = Math.max(
		1,
		Math.floor((availableWidth - LOOP_CARD_GAP_X * Math.max(0, columns - 1)) / columns),
	);
	const rowStride = LOOP_CARD_HEIGHT + LOOP_CARD_GAP_Y;
	const totalRows = Math.ceil(loops.length / columns);
	const visibleRows = Math.max(1, Math.floor((Math.max(0, area.height) + LOOP_CARD_GAP_Y) / rowStride));
	const maxScrollRow = Math.max(0, totalRows - visibleRows);
	const clampedScroll = Math.min(Math.max(0, scrollRow), maxScrollRow);
	const cards: LoopCardArea[] = [];

	for (const [index, loop] of loops.entries()) {
		const row = Math.floor(index / columns);
		const column = index % columns;
		const y = area.y + (row - clampedScroll) * rowStride;
		if (y + LOOP_CARD_HEIGHT <= area.y || y >= area.y + area.height) continue;
		cards.push({
			index,
			loopId: loop.id,
			row,
			column,
			x: area.x + column * (cardWidth + LOOP_CARD_GAP_X),
			y,
			width: cardWidth,
			height: LOOP_CARD_HEIGHT,
		});
	}

	return { columns, cardWidth, totalRows, visibleRows, maxScrollRow, cards };
}

/** Move row-major using the rendered column count. Edges never wrap. */
export function nextGridIndex(
	current: number | undefined,
	direction: GridDirection,
	itemCount: number,
	columns: number,
): number | undefined {
	if (itemCount <= 0) return undefined;
	if (current === undefined || current < 0 || current >= itemCount) return 0;
	const column = current % columns;
	switch (direction) {
		case "left":
			return column === 0 ? current : current - 1;
		case "right":
			return column === columns - 1 || current + 1 >= itemCount ? current : current + 1;
		case "up":
			return current < columns ? current : current - columns;
		case "down": {
			const sameColumn = current + columns;
			if (sameColumn < itemCount) return sameColumn;
			const finalRowStart = Math.floor((itemCount - 1) / columns) * columns;
			if (finalRowStart <= current) return current;
			// The final row is uneven: choose its nearest existing column (the
			// rightmost card), rather than wrapping or doing a geometry-dependent search.
			return itemCount - 1;
		}
	}
}

export function scrollRowForSelection(
	selectedIndex: number | undefined,
	columns: number,
	visibleRows: number,
	currentScrollRow: number,
	totalRows: number,
): number {
	const maxScroll = Math.max(0, totalRows - Math.max(1, visibleRows));
	if (selectedIndex === undefined) return Math.min(Math.max(0, currentScrollRow), maxScroll);
	const selectedRow = Math.floor(selectedIndex / Math.max(1, columns));
	if (selectedRow < currentScrollRow) return selectedRow;
	if (selectedRow >= currentScrollRow + visibleRows) {
		return Math.min(maxScroll, selectedRow - visibleRows + 1);
	}
	return Math.min(Math.max(0, currentScrollRow), maxScroll);
}

export function loopAtPoint(
	layout: DashboardGridLayout,
	x: number,
	y: number,
): LoopId | undefined {
	return layout.cards.find(
		(card) => x >= card.x && x < card.x + card.width && y >= card.y && y < card.y + card.height,
	)?.loopId;
}
