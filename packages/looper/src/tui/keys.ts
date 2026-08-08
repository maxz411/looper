// The TUI's key model: a small normalized shape translated from Ink's
// `useInput` arguments. Stands in for crossterm's KeyEvent (key-release events
// and most modifier combos are not observable through Ink, so the port is
// keyboard-press-only).

import type { Key as InkKey } from "ink";

export interface Key {
	/** Normalized name: a printable character, or "up" | "down" | "left" | "right" |
	 * "enter" | "esc" | "backspace" | "delete" | "tab" | "pageup" | "pagedown" |
	 * "home" | "end" | "space". */
	name: string;
	/** The printable character, when `name` is one. */
	char: string | undefined;
	ctrl: boolean;
	shift: boolean;
	meta: boolean;
}

export function keyFromInk(input: string, key: InkKey): Key {
	const base = { ctrl: key.ctrl, shift: key.shift, meta: key.meta };
	if (key.upArrow) return { name: "up", char: undefined, ...base };
	if (key.downArrow) return { name: "down", char: undefined, ...base };
	if (key.leftArrow) return { name: "left", char: undefined, ...base };
	if (key.rightArrow) return { name: "right", char: undefined, ...base };
	if (key.pageUp) return { name: "pageup", char: undefined, ...base };
	if (key.pageDown) return { name: "pagedown", char: undefined, ...base };
	if (key.return) return { name: "enter", char: undefined, ...base };
	if (key.escape) return { name: "esc", char: undefined, ...base };
	if (key.tab) return { name: "tab", char: undefined, ...base };
	if (key.backspace) return { name: "backspace", char: undefined, ...base };
	if (key.delete) return { name: "delete", char: undefined, ...base };
	if (input === " ") return { name: "space", char: " ", ...base };
	// Ctrl+letter arrives as a control character in `input` with key.ctrl set on
	// some terminals; normalize either way.
	if (key.ctrl && input.length === 1) {
		const code = input.charCodeAt(0);
		const char = code < 32 ? String.fromCharCode(code + 96) : input;
		return { name: char, char, ctrl: true, shift: key.shift, meta: key.meta };
	}
	const char = input.length > 0 ? input : undefined;
	return { name: char ?? "", char, ...base };
}

export const isChar = (key: Key, char: string): boolean =>
	key.char === char && !key.ctrl && !key.meta;

export const isCtrl = (key: Key, char: string): boolean => key.ctrl && key.name === char;
