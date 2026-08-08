import { describe, expect, test } from "bun:test";

import type { ReviewFile } from "../../src/review/files.ts";
import { reviewFileId } from "../../src/review/files.ts";
import {
	QuickAccessError,
	QuickAccessSlots,
	quickAccessSlotFromDigit,
} from "../../src/review/quick-access.ts";

function file(path: string): ReviewFile {
	return { path, oldPath: undefined, status: "modified" };
}

function deletedFile(path: string): ReviewFile {
	return { path, oldPath: undefined, status: "deleted" };
}

function quickAccessErrorMessage(run: () => unknown): string {
	try {
		run();
	} catch (error) {
		if (error instanceof QuickAccessError) {
			return error.message;
		}
		throw error;
	}
	throw new Error("expected a QuickAccessError");
}

describe("review/quick-access", () => {
	test("parses slots from digits one through nine", () => {
		for (let digit = 1; digit <= 9; digit += 1) {
			expect(quickAccessSlotFromDigit(String(digit))).toBe(digit);
		}

		expect(quickAccessSlotFromDigit("0")).toBeUndefined();
		expect(quickAccessSlotFromDigit("a")).toBeUndefined();
	});

	test("pinning overwrites slots and moves duplicate files", () => {
		const one = quickAccessSlotFromDigit("1") as number;
		const two = quickAccessSlotFromDigit("2") as number;
		const first = reviewFileId(file("src/first.rs"));
		const second = reviewFileId(file("src/second.rs"));
		const slots = new QuickAccessSlots();

		slots.pin(one, first);
		slots.pin(one, second);
		slots.pin(two, second);

		expect(slots.slotFor(first)).toBeUndefined();
		expect(slots.slotFor(second)).toBe(two);
		let thrown: unknown;
		try {
			slots.resolve(one, [file("src/first.rs"), file("src/second.rs")]);
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toBeInstanceOf(QuickAccessError);
		expect((thrown as QuickAccessError).data).toEqual({ kind: "empty-slot", slot: one });
	});

	test("resolves pinned file after reordering", () => {
		const one = quickAccessSlotFromDigit("1") as number;
		const first = file("src/first.rs");
		const second = file("src/second.rs");
		const slots = new QuickAccessSlots();

		slots.pin(one, reviewFileId(first));

		expect(slots.resolve(one, [second, first])).toEqual(reviewFileId(first));
	});

	test("deleted files in the review set are not stale", () => {
		const one = quickAccessSlotFromDigit("1") as number;
		const deleted = deletedFile("src/deleted.rs");
		const slots = new QuickAccessSlots();

		slots.pin(one, reviewFileId(deleted));

		expect(slots.resolve(one, [deleted])).toEqual(reviewFileId(deleted));
	});

	test("errors include slot and file identity", () => {
		const one = quickAccessSlotFromDigit("1") as number;
		const two = quickAccessSlotFromDigit("2") as number;
		const stale = reviewFileId(file("src/stale.rs"));
		const slots = new QuickAccessSlots();

		slots.pin(two, stale);

		expect(
			new QuickAccessError({
				kind: "no-selected-file",
				slot: one,
				scope: "head-to-working-tree",
			}).message,
		).toBe("quick access slot 1 cannot pin: no selected file in HEAD -> working tree");
		expect(quickAccessErrorMessage(() => slots.resolve(one, []))).toBe(
			"quick access slot 1 is empty",
		);
		expect(quickAccessErrorMessage(() => slots.resolve(two, []))).toBe(
			"quick access slot 2 points at missing review file M src/stale.rs",
		);
	});
});
