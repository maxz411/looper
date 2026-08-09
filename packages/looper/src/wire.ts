// Shared, context-aware readers for decoded TOML tables. Keeping the type checks
// here ensures the tree and workflow formats reject malformed values consistently
// while still naming the format that produced an error.

export type WireTable = Record<string, unknown>;

export function createWireDecoder(format: string) {
	const invalid = (message: string): Error => new Error(`invalid ${format} TOML: ${message}`);

	const asTable = (value: unknown, what: string): WireTable => {
		if (typeof value !== "object" || value === null || Array.isArray(value)) {
			throw invalid(`${what} must be a table`);
		}
		return value as WireTable;
	};

	const optionalString = (table: WireTable, key: string): string | undefined => {
		const value = table[key];
		if (value === undefined) return undefined;
		if (typeof value !== "string") throw invalid(`\`${key}\` must be a string`);
		return value;
	};

	const optionalNumber = (table: WireTable, key: string): number | undefined => {
		const value = table[key];
		if (value === undefined) return undefined;
		if (typeof value !== "number" || !Number.isFinite(value)) {
			throw invalid(`\`${key}\` must be a number`);
		}
		return value;
	};

	const optionalBool = (table: WireTable, key: string): boolean | undefined => {
		const value = table[key];
		if (value === undefined) return undefined;
		if (typeof value !== "boolean") throw invalid(`\`${key}\` must be a boolean`);
		return value;
	};

	const stringArray = (table: WireTable, key: string): string[] | undefined => {
		const value = table[key];
		if (value === undefined) return undefined;
		if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
			throw invalid(`\`${key}\` must be an array of strings`);
		}
		return value as string[];
	};

	const enumValue = <T extends string>(
		table: WireTable,
		key: string,
		allowed: readonly T[],
	): T | undefined => {
		const value = optionalString(table, key);
		if (value === undefined) return undefined;
		if (!allowed.includes(value as T)) {
			throw invalid(
				`\`${key}\` must be one of ${allowed.map((item) => `\`${item}\``).join(", ")}`,
			);
		}
		return value as T;
	};

	return { asTable, optionalString, optionalNumber, optionalBool, stringArray, enumValue };
}
