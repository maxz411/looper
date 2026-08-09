import { randomUUID } from "node:crypto";
import { readdir, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";

import {
	MULTI_LOOP_SCHEMA_VERSION,
	type IsoTimestamp,
	type LoopId,
	type LoopRegistryDocument,
	type LoopRegistryEntry,
	type LoopRegistryRecord,
	type RegistryIssue,
} from "./contracts.ts";
import { atomicWriteText, readTextIfExists, withDocumentLock } from "./persistence.ts";

export const REGISTRY_RELATIVE_PATH = ".looper/registry.json";

export interface LoopDiscoveryResult {
	revision: number;
	entries: readonly LoopRegistryEntry[];
	issue?: RegistryIssue;
}

export class RegistryFormatError extends Error {}
export class RegistryConflictError extends Error {}

/** Registry discovery plus CAS mutations for one resolved workspace root. */
export class LoopRegistryStore {
	readonly root: string;
	readonly path: string;
	private readonly now: () => Date;
	private ephemeral = new Map<string, LoopRegistryRecord>();
	private lastGood: LoopDiscoveryResult | undefined;
	private discoveryGeneration = 0;

	constructor(root: string, options: { now?: () => Date } = {}) {
		this.root = resolve(root);
		this.path = resolve(this.root, REGISTRY_RELATIVE_PATH);
		this.now = options.now ?? (() => new Date());
	}

	/** Explicit records first, then immediate-root legacy candidates in lexical order. */
	async discover(): Promise<LoopDiscoveryResult> {
		const generation = ++this.discoveryGeneration;
		let document: LoopRegistryDocument | undefined;
		try {
			document = await readRegistryDocument(this.path);
		} catch (error) {
			const issue = { path: this.path, message: errorMessage(error) };
			if (this.lastGood !== undefined) return { ...this.lastGood, issue };
			return { revision: 0, entries: [], issue };
		}

		const explicit = document?.loops ?? [];
		const entries = await this.mergeLegacy(explicit);
		const result: LoopDiscoveryResult = { revision: document?.revision ?? 0, entries };
		if (generation === this.discoveryGeneration) this.lastGood = result;
		return result;
	}

	/** Add a successfully opened tree without changing existing identity. */
	async register(treePath: string, expectedRevision?: number): Promise<LoopRegistryEntry> {
		const absolute = isAbsolute(treePath) ? resolve(treePath) : resolve(this.root, treePath);
		const canonical = await canonicalPath(absolute);
		return withDocumentLock(this.path, async () => {
			const current = await readRegistryDocument(this.path);
			if (expectedRevision !== undefined && (current?.revision ?? 0) !== expectedRevision) {
				throw new RegistryConflictError(
					`registry revision changed: expected ${expectedRevision}, found ${current?.revision ?? 0}`,
				);
			}
			const seeded =
				current?.loops ??
				(await this.mergeLegacy([])).map((entry) => ({
					...entry,
					treePath: portablePath(this.root, entry.treePath),
				}));
			for (const record of seeded) {
				if ((await canonicalPath(resolveStoredPath(this.root, record.treePath))) === canonical) {
					if (current === undefined) {
						await writeRegistryDocument(this.path, {
							schemaVersion: MULTI_LOOP_SCHEMA_VERSION,
							revision: 1,
							loops: seeded,
						});
						this.invalidateDiscovery();
					}
					return resolveRecord(this.root, record);
				}
			}

			const timestamp = this.now().toISOString();
			const record: LoopRegistryRecord = {
				id: randomUUID().toLowerCase(),
				treePath: portablePath(this.root, absolute),
				registeredAt: timestamp,
				updatedAt: timestamp,
			};
			const next: LoopRegistryDocument = {
				schemaVersion: MULTI_LOOP_SCHEMA_VERSION,
				revision: (current?.revision ?? 0) + 1,
				loops: [...seeded, record],
			};
			await writeRegistryDocument(this.path, next);
			this.invalidateDiscovery();
			return resolveRecord(this.root, record);
		});
	}

	/** An app-mediated move preserves the opaque id and updates only its path. */
	async move(
		id: LoopId,
		newTreePath: string,
		expectedRevision?: number,
	): Promise<LoopRegistryEntry> {
		const absolute = isAbsolute(newTreePath)
			? resolve(newTreePath)
			: resolve(this.root, newTreePath);
		return withDocumentLock(this.path, async () => {
			const current = await readRegistryDocument(this.path);
			if (current === undefined) throw new RegistryConflictError("registry does not exist");
			if (expectedRevision !== undefined && current.revision !== expectedRevision) {
				throw new RegistryConflictError(
					`registry revision changed: expected ${expectedRevision}, found ${current.revision}`,
				);
			}
			const index = current.loops.findIndex((entry) => entry.id === id);
			if (index < 0) throw new RegistryConflictError(`unknown loop ${id}`);
			const targetCanonical = await canonicalPath(absolute);
			for (const [otherIndex, record] of current.loops.entries()) {
				if (otherIndex === index) continue;
				if (
					(await canonicalPath(resolveStoredPath(this.root, record.treePath))) === targetCanonical
				) {
					throw new RegistryConflictError(`tree path is already registered by loop ${record.id}`);
				}
			}
			const prior = current.loops[index];
			if (prior === undefined) throw new RegistryConflictError(`unknown loop ${id}`);
			const updated: LoopRegistryRecord = {
				...prior,
				treePath: portablePath(this.root, absolute),
				updatedAt: this.now().toISOString(),
			};
			const loops = [...current.loops];
			loops[index] = updated;
			await writeRegistryDocument(this.path, {
				...current,
				revision: current.revision + 1,
				loops,
			});
			this.invalidateDiscovery();
			return resolveRecord(this.root, updated);
		});
	}

	private invalidateDiscovery(): void {
		this.discoveryGeneration += 1;
		this.lastGood = undefined;
	}

	private async mergeLegacy(
		explicit: readonly LoopRegistryRecord[],
	): Promise<LoopRegistryEntry[]> {
		const entries: LoopRegistryEntry[] = [];
		const seen = new Set<string>();
		for (const record of earliestRecords(explicit)) {
			const resolved = resolveRecord(this.root, record);
			const canonical = await canonicalPath(resolved.treePath);
			if (seen.has(canonical)) continue;
			seen.add(canonical);
			entries.push(resolved);
		}

		for (const name of await legacyNames(this.root)) {
			const absolute = resolve(this.root, name);
			const canonical = await canonicalPath(absolute);
			if (seen.has(canonical)) continue;
			seen.add(canonical);
			let record = this.ephemeral.get(canonical);
			if (record === undefined) {
				const timestamp = this.now().toISOString();
				record = {
					id: randomUUID().toLowerCase(),
					treePath: portablePath(this.root, absolute),
					registeredAt: timestamp,
					updatedAt: timestamp,
				};
				this.ephemeral.set(canonical, record);
			}
			entries.push(resolveRecord(this.root, record));
		}
		return entries;
	}
}

export async function readRegistryDocument(path: string): Promise<LoopRegistryDocument | undefined> {
	const text = await readTextIfExists(path);
	if (text === undefined) return undefined;
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch (error) {
		throw new RegistryFormatError(`invalid registry JSON: ${errorMessage(error)}`);
	}
	return decodeRegistry(value);
}

export async function writeRegistryDocument(
	path: string,
	document: LoopRegistryDocument,
): Promise<void> {
	assertRegistry(document);
	await atomicWriteText(path, JSON.stringify(registryToWire(document), null, 2) + "\n");
}

function decodeRegistry(value: unknown): LoopRegistryDocument {
	const raw = record(value, "registry");
	const schemaVersion = safeInteger(raw["schema_version"], "registry schema_version");
	if (schemaVersion !== MULTI_LOOP_SCHEMA_VERSION) {
		throw new RegistryFormatError(`unsupported registry schema version ${schemaVersion}`);
	}
	const revision = nonnegativeInteger(raw["revision"], "registry revision");
	if (!Array.isArray(raw["loops"])) throw new RegistryFormatError("registry loops must be an array");
	const ids = new Set<string>();
	const loops = raw["loops"].map((item, index) => {
		const entry = record(item, `registry loop ${index}`);
		const id = nonemptyString(entry["id"], `registry loop ${index} id`);
		if (!isUuidV4(id) || ids.has(id)) {
			throw new RegistryFormatError(`registry loop ${index} has an invalid or duplicate id`);
		}
		ids.add(id);
		return {
			id,
			treePath: nonemptyString(entry["tree_path"], `registry loop ${index} tree_path`),
			registeredAt: timestamp(entry["registered_at"], `registry loop ${index} registered_at`),
			updatedAt: timestamp(entry["updated_at"], `registry loop ${index} updated_at`),
		};
	});
	return { schemaVersion: MULTI_LOOP_SCHEMA_VERSION, revision, loops };
}

function assertRegistry(document: LoopRegistryDocument): void {
	decodeRegistry(registryToWire(document));
}

function registryToWire(document: LoopRegistryDocument): unknown {
	return {
		schema_version: document.schemaVersion,
		revision: document.revision,
		loops: document.loops.map((entry) => ({
			id: entry.id,
			tree_path: entry.treePath,
			registered_at: entry.registeredAt,
			updated_at: entry.updatedAt,
		})),
	};
}

function earliestRecords(records: readonly LoopRegistryRecord[]): LoopRegistryRecord[] {
	return records
		.map((record, index) => ({ record, index }))
		.sort(
			(a, b) =>
				Date.parse(a.record.registeredAt) - Date.parse(b.record.registeredAt) || a.index - b.index,
		)
		.map(({ record }) => record);
}

async function legacyNames(root: string): Promise<string[]> {
	let names: string[];
	try {
		names = await readdir(root);
	} catch {
		return [];
	}
	return names
		.filter((name) => name === "looper.toml" || /^looper-[1-9][0-9]*\.toml$/.test(name))
		.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

async function canonicalPath(path: string): Promise<string> {
	try {
		return await realpath(path);
	} catch {
		return resolve(path);
	}
}

function portablePath(root: string, path: string): string {
	const absolute = resolve(path);
	const rel = relative(root, absolute);
	if (rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) {
		return rel.split(sep).join("/");
	}
	return absolute.split(sep).join("/");
}

function resolveStoredPath(root: string, path: string): string {
	return isAbsolute(path) ? resolve(path) : resolve(root, ...path.split("/"));
}

function resolveRecord(root: string, record: LoopRegistryRecord): LoopRegistryEntry {
	return { ...record, treePath: resolveStoredPath(root, record.treePath) };
}

function record(value: unknown, what: string): Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new RegistryFormatError(`${what} must be an object`);
	}
	return value as Record<string, unknown>;
}

function safeInteger(value: unknown, what: string): number {
	if (!Number.isSafeInteger(value)) throw new RegistryFormatError(`${what} must be a safe integer`);
	return value as number;
}

function nonnegativeInteger(value: unknown, what: string): number {
	const parsed = safeInteger(value, what);
	if (parsed < 0) throw new RegistryFormatError(`${what} must be nonnegative`);
	return parsed;
}

function nonemptyString(value: unknown, what: string): string {
	if (typeof value !== "string" || value.trim() === "") {
		throw new RegistryFormatError(`${what} must be a nonempty string`);
	}
	return value;
}

function timestamp(value: unknown, what: string): IsoTimestamp {
	const text = nonemptyString(value, what);
	if (!Number.isFinite(Date.parse(text))) throw new RegistryFormatError(`${what} is invalid`);
	return text;
}

function isUuidV4(value: string): boolean {
	return /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
		value,
	);
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
