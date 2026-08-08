import { describe, expect, test } from "bun:test";

import type { SideBySideRow } from "../../src/review/diff.ts";
import { parseUnifiedDiff } from "../../src/review/diff.ts";

describe("review/diff", () => {
	test("parses side by side rows", () => {
		const diff = [
			"diff --git a/src/lib.rs b/src/lib.rs",
			"@@ -1,3 +1,4 @@",
			" fn main() {",
			"-    old_call();",
			"+    new_call();",
			"+    extra();",
			" }",
			"",
		].join("\n");

		const rows = parseUnifiedDiff(diff);

		expect(rows).toEqual([
			{
				oldLine: 1,
				newLine: 1,
				oldText: "fn main() {",
				newText: "fn main() {",
				kind: "context",
			},
			{
				oldLine: 2,
				newLine: 2,
				oldText: "    old_call();",
				newText: "    new_call();",
				kind: "modified",
			},
			{
				oldLine: undefined,
				newLine: 3,
				oldText: "",
				newText: "    extra();",
				kind: "added",
			},
			{
				oldLine: 3,
				newLine: 4,
				oldText: "}",
				newText: "}",
				kind: "context",
			},
		] satisfies SideBySideRow[]);
	});

	test("parses deleted file rows", () => {
		const diff = ["diff --git a/old.txt b/old.txt", "@@ -1,2 +0,0 @@", "-one", "-two", ""].join(
			"\n",
		);

		const rows = parseUnifiedDiff(diff);

		expect(rows.length).toBe(2);
		expect(rows[0]?.oldLine).toBe(1);
		expect(rows[0]?.newLine).toBeUndefined();
		expect(rows[0]?.kind).toBe("removed");
	});
});
