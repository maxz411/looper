// Review screen geometry: the port of the ratatui layout math from
// src/tui/review/mod.rs (review_screen_layout, side_by_side_* and
// centered_rect). Input handlers and the renderer share these numbers so
// scroll clamping always matches what is drawn.

import { innerRect, type Rect } from "../graph.ts";

export interface ReviewScreenLayout {
	main: Rect;
	right: Rect;
	footer: Rect;
	status: Rect;
}

/** Body (72%/28% split) over a one-row footer and a one-row status line. */
export function reviewScreenLayout(area: Rect): ReviewScreenLayout {
	const bodyHeight = Math.max(0, area.height - 2);
	const mainWidth = Math.floor((area.width * 72) / 100);
	return {
		main: { x: area.x, y: area.y, width: mainWidth, height: bodyHeight },
		right: {
			x: area.x + mainWidth,
			y: area.y,
			width: area.width - mainWidth,
			height: bodyHeight,
		},
		footer: {
			x: area.x,
			y: area.y + bodyHeight,
			width: area.width,
			height: area.height >= 2 ? 1 : 0,
		},
		status: {
			x: area.x,
			y: area.y + bodyHeight + 1,
			width: area.width,
			height: area.height >= 1 ? 1 : 0,
		},
	};
}

/** The diff area inside the main panel's border, when it is visible at all. */
export function reviewDiffArea(area: Rect): Rect | undefined {
	const layout = reviewScreenLayout(area);
	const inner = innerRect(layout.main);
	return inner.width > 0 && inner.height > 0 ? inner : undefined;
}

/** Widths of the two 50/50 diff panes inside the diff area. */
export function sideBySidePaneWidths(area: Rect): [number, number] {
	const oldWidth = Math.floor(area.width / 2);
	return [oldWidth, area.width - oldWidth];
}

/** Visible diff rows: pane height minus the pane border. */
export function sideBySideRows(area: Rect): number {
	return Math.max(0, area.height - 2);
}

/** Visible text width per side: pane inner width minus the 7-cell gutter. */
export function sideBySideTextWidth(area: Rect): number {
	const [oldWidth, newWidth] = sideBySidePaneWidths(area);
	const oldText = Math.max(0, Math.max(0, oldWidth - 2) - 7);
	const newText = Math.max(0, Math.max(0, newWidth - 2) - 7);
	return Math.min(oldText, newText);
}

/** A rect centered inside `area` covering the given percentages of it. */
export function centeredRect(percentX: number, percentY: number, area: Rect): Rect {
	const width = Math.floor((area.width * percentX) / 100);
	const height = Math.floor((area.height * percentY) / 100);
	return {
		x: area.x + Math.floor((area.width - width) / 2),
		y: area.y + Math.floor((area.height - height) / 2),
		width,
		height,
	};
}
