import type { Mode } from "./store.ts";

/** Strong, dark mode colors that keep white footer text readable. */
const MODE_BAR_BACKGROUNDS: Record<Mode, string> = {
	editor: "#005f87",
	runner: "#005f00",
	review: "#5f005f",
};

export const DASHBOARD_BAR_BACKGROUND = "#5f3f00";

export function modeBarBackground(mode: Mode): string {
	return MODE_BAR_BACKGROUNDS[mode];
}
