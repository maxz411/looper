import type { ReviewFile, ReviewFileId, ReviewScope } from "./files.ts";
import { reviewFileId, reviewScopeLabel } from "./files.ts";

/** A quick-access slot number, 1 through 9. */
export type QuickAccessSlot = number;

export function quickAccessSlotFromDigit(ch: string): QuickAccessSlot | undefined {
	if (ch.length === 1 && ch >= "1" && ch <= "9") {
		return ch.charCodeAt(0) - "0".charCodeAt(0);
	}
	return undefined;
}

export class QuickAccessSlots {
	private slots = new Map<QuickAccessSlot, ReviewFileId>();

	pin(slot: QuickAccessSlot, fileId: ReviewFileId): void {
		for (const [pinnedSlot, pinned] of this.slots) {
			if (pinned.equals(fileId)) {
				this.slots.delete(pinnedSlot);
			}
		}
		this.slots.set(slot, fileId);
	}

	slotFor(fileId: ReviewFileId): QuickAccessSlot | undefined {
		for (const [slot, pinned] of this.sortedEntries()) {
			if (pinned.equals(fileId)) {
				return slot;
			}
		}
		return undefined;
	}

	resolve(slot: QuickAccessSlot, files: ReviewFile[]): ReviewFileId {
		const fileId = this.slots.get(slot);
		if (fileId === undefined) {
			throw new QuickAccessError({ kind: "empty-slot", slot });
		}
		if (files.some((file) => reviewFileId(file).equals(fileId))) {
			return fileId;
		}
		throw new QuickAccessError({ kind: "missing-file", slot, fileId });
	}

	/** Entries in ascending slot order (the Rust version used a BTreeMap). */
	private sortedEntries(): Array<[QuickAccessSlot, ReviewFileId]> {
		return [...this.slots.entries()].sort((left, right) => left[0] - right[0]);
	}
}

export type QuickAccessErrorData =
	| { kind: "no-selected-file"; slot: QuickAccessSlot; scope: ReviewScope }
	| { kind: "empty-slot"; slot: QuickAccessSlot }
	| { kind: "missing-file"; slot: QuickAccessSlot; fileId: ReviewFileId };

export class QuickAccessError extends Error {
	readonly data: QuickAccessErrorData;

	constructor(data: QuickAccessErrorData) {
		super(formatQuickAccessError(data));
		this.name = "QuickAccessError";
		this.data = data;
	}
}

function formatQuickAccessError(data: QuickAccessErrorData): string {
	switch (data.kind) {
		case "no-selected-file":
			return `quick access slot ${data.slot} cannot pin: no selected file in ${reviewScopeLabel(data.scope)}`;
		case "empty-slot":
			return `quick access slot ${data.slot} is empty`;
		case "missing-file":
			return `quick access slot ${data.slot} points at missing review file ${data.fileId.toString()}`;
	}
}
