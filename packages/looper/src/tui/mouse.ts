// SGR mouse reporting used by modern terminals. Coordinates arrive one-based;
// the rest of the TUI uses zero-based screen cells.

import type { Rect } from "./graph.ts";

export interface TerminalMouseEvent {
	buttonCode: number;
	x: number;
	y: number;
	pressed: boolean;
}

/** Parse CSI < button ; column ; row M/m, with or without the leading escape. */
export function parseTerminalMouse(input: string): TerminalMouseEvent | undefined {
	const normalized = input.startsWith("\u001b") ? input.slice(1) : input;
	const match = /^\[<(\d+);(\d+);(\d+)([Mm])$/u.exec(normalized);
	if (match === null) return undefined;
	const buttonCode = Number(match[1]);
	const column = Number(match[2]);
	const row = Number(match[3]);
	if (!Number.isSafeInteger(buttonCode) || column < 1 || row < 1) return undefined;
	return {
		buttonCode,
		x: column - 1,
		y: row - 1,
		pressed: match[4] === "M",
	};
}

/** Left-button presses, allowing Shift/Alt/Ctrl modifier bits. */
export function isLeftMousePress(event: TerminalMouseEvent): boolean {
	const isMotion = (event.buttonCode & 32) !== 0;
	const isWheel = (event.buttonCode & 64) !== 0;
	return event.pressed && !isMotion && !isWheel && (event.buttonCode & 3) === 0;
}

/** Right-button presses, allowing Shift/Alt/Ctrl modifier bits. */
export function isRightMousePress(event: TerminalMouseEvent): boolean {
	const isMotion = (event.buttonCode & 32) !== 0;
	const isWheel = (event.buttonCode & 64) !== 0;
	return event.pressed && !isMotion && !isWheel && (event.buttonCode & 3) === 2;
}

/** Pointer-motion reports (with or without a held button). */
export function isMouseMotion(event: TerminalMouseEvent): boolean {
	return event.pressed && (event.buttonCode & 32) !== 0 && (event.buttonCode & 64) === 0;
}

export interface MouseWheelDelta {
	dx: -1 | 0 | 1;
	dy: -1 | 0 | 1;
}

/**
 * Decode xterm buttons 4–7. Trackpads surface two-finger vertical movement as
 * buttons 4/5 and horizontal movement as buttons 6/7 in SGR mouse mode.
 */
export function mouseWheelDelta(event: TerminalMouseEvent): MouseWheelDelta | undefined {
	if (!event.pressed || (event.buttonCode & 64) === 0) return undefined;
	const button = event.buttonCode & 3;
	switch (button) {
		case 0:
			return { dx: 0, dy: -1 };
		case 1:
			return { dx: 0, dy: 1 };
		case 2:
			return { dx: -1, dy: 0 };
		case 3:
			return { dx: 1, dy: 0 };
	}
}

/** Vertical-only compatibility helper used by list and menu scrolling. */
export function mouseWheelDirection(event: TerminalMouseEvent): -1 | 1 | undefined {
	const delta = mouseWheelDelta(event);
	return delta?.dy === 0 ? undefined : delta?.dy;
}

/** Whether the terminal reported Shift with this event. */
export function mouseHasShift(event: TerminalMouseEvent): boolean {
	return (event.buttonCode & 4) !== 0;
}

/** Fixed-width context menu, clamped back inside the terminal at each edge. */
export function contextMenuArea(
	screen: Rect,
	anchor: readonly [number, number],
	itemCount: number,
): Rect {
	const width = Math.min(30, Math.max(1, screen.width));
	const height = Math.min(Math.max(1, itemCount + 2), Math.max(1, screen.height));
	const maxX = screen.x + Math.max(0, screen.width - width);
	const maxY = screen.y + Math.max(0, screen.height - height);
	return {
		x: Math.max(screen.x, Math.min(anchor[0], maxX)),
		y: Math.max(screen.y, Math.min(anchor[1], maxY)),
		width,
		height,
	};
}

/** The list rows inside the context menu's one-cell border. */
export function contextMenuInner(
	screen: Rect,
	anchor: readonly [number, number],
	itemCount: number,
): Rect {
	const area = contextMenuArea(screen, anchor, itemCount);
	return {
		x: area.x + 1,
		y: area.y + 1,
		width: Math.max(0, area.width - 2),
		height: Math.max(0, area.height - 2),
	};
}

export function contextMenuHit(inner: Rect, x: number, y: number): number | undefined {
	if (x < inner.x || x >= inner.x + inner.width || y < inner.y || y >= inner.y + inner.height) {
		return undefined;
	}
	return y - inner.y;
}
