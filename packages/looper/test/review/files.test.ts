import { describe, expect, test } from "bun:test";

import type { ReviewFile } from "../../src/review/files.ts";
import { parsePorcelainZ, statusFromXy } from "../../src/review/files.ts";

describe("review/files", () => {
	test("parses porcelain status records", () => {
		const text = " M src/lib.rs\0A  src/new.rs\0R  src/new_name.rs\0src/old_name.rs\0?? notes.txt\0";

		const files = parsePorcelainZ(text);

		expect(files).toEqual([
			{
				path: "notes.txt",
				oldPath: undefined,
				status: "untracked",
			},
			{
				path: "src/lib.rs",
				oldPath: undefined,
				status: "modified",
			},
			{
				path: "src/new.rs",
				oldPath: undefined,
				status: "added",
			},
			{
				path: "src/new_name.rs",
				oldPath: "src/old_name.rs",
				status: "renamed",
			},
		] satisfies ReviewFile[]);
	});

	test("conflict status wins over delete or add", () => {
		expect(statusFromXy("U", "U")).toBe("conflict");
		expect(statusFromXy("A", "A")).toBe("conflict");
	});
});
