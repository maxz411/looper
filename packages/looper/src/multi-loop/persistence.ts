import { constants } from "node:fs";
import {
	mkdir,
	open,
	readFile,
	rename,
	rm,
	stat,
} from "node:fs/promises";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";

/** A lock older than this is not considered a live writer. */
export const DOCUMENT_LOCK_TIMEOUT_MS = 30_000;

const pathTails = new Map<string, Promise<void>>();

/**
 * Serialize in-process operations for one path. The chain survives failures so a
 * rejected write cannot permanently poison later writes.
 */
export async function serializeForPath<T>(path: string, operation: () => Promise<T>): Promise<T> {
	const previous = pathTails.get(path) ?? Promise.resolve();
	let release = () => {};
	const current = new Promise<void>((resolve) => {
		release = resolve;
	});
	const tail = previous.catch(() => {}).then(() => current);
	pathTails.set(path, tail);
	await previous.catch(() => {});
	try {
		return await operation();
	} finally {
		release();
		if (pathTails.get(path) === tail) pathTails.delete(path);
	}
}

/** Same-directory, flushed, atomic replacement. The destination is never truncated. */
export async function atomicWriteText(path: string, text: string): Promise<void> {
	await serializeForPath(path, async () => {
		await mkdir(dirname(path), { recursive: true });
		const temporary = `${path}.tmp-${process.pid}-${randomUUID()}`;
		let handle: Awaited<ReturnType<typeof open>> | undefined;
		try {
			handle = await open(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
			await handle.writeFile(text, "utf8");
			await handle.sync();
			await handle.close();
			handle = undefined;
			await rename(temporary, path);
			await flushDirectory(dirname(path));
		} finally {
			await handle?.close().catch(() => {});
			await rm(temporary, { force: true }).catch(() => {});
		}
	});
}

/** Read UTF-8 text, returning undefined only when the path does not exist. */
export async function readTextIfExists(path: string): Promise<string | undefined> {
	try {
		return await readFile(path, "utf8");
	} catch (error) {
		if (errorCode(error) === "ENOENT") return undefined;
		throw error;
	}
}

export interface DocumentLockOptions {
	now?: () => number;
	staleAfterMs?: number;
	retryDelayMs?: number;
	maxWaitMs?: number;
}

/**
 * Run one read-modify-write transaction under a recoverable cross-process lock.
 * Stale recovery verifies both the lock contents and mtime before removal.
 */
export async function withDocumentLock<T>(
	documentPath: string,
	operation: () => Promise<T>,
	options: DocumentLockOptions = {},
): Promise<T> {
	const lockPath = `${documentPath}.lock`;
	return serializeForPath(lockPath, async () => {
		await mkdir(dirname(documentPath), { recursive: true });
		const now = options.now ?? Date.now;
		const staleAfterMs = options.staleAfterMs ?? DOCUMENT_LOCK_TIMEOUT_MS;
		const retryDelayMs = options.retryDelayMs ?? 10;
		const maxWaitMs = options.maxWaitMs ?? 2_000;
		// Lock age uses the injectable wall clock; wait bounds use the real clock so
		// a fixed test clock or a wall-clock adjustment cannot wait forever.
		const waitStarted = Date.now();
		const owner = `${process.pid}:${randomUUID()}`;
		const payload = JSON.stringify({ owner, created_at: new Date(now()).toISOString() });

		for (;;) {
			try {
				const handle = await open(lockPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
				try {
					await handle.writeFile(payload, "utf8");
					await handle.sync();
				} finally {
					await handle.close();
				}
				break;
			} catch (error) {
				if (errorCode(error) !== "EEXIST") throw error;
				if (await removeVerifiedStaleLock(lockPath, now(), staleAfterMs)) continue;
				if (Date.now() - waitStarted >= maxWaitMs) {
					throw new Error(`timed out waiting for document lock ${lockPath}`);
				}
				await delay(retryDelayMs);
			}
		}

		try {
			return await operation();
		} finally {
			const current = await readTextIfExists(lockPath).catch(() => undefined);
			if (current === payload) await rm(lockPath, { force: true }).catch(() => {});
		}
	});
}

async function removeVerifiedStaleLock(
	path: string,
	now: number,
	staleAfterMs: number,
): Promise<boolean> {
	let firstText: string;
	let firstStat: Awaited<ReturnType<typeof stat>>;
	try {
		[firstText, firstStat] = await Promise.all([readFile(path, "utf8"), stat(path)]);
	} catch (error) {
		return errorCode(error) === "ENOENT";
	}
	let created = firstStat.mtimeMs;
	try {
		const value = JSON.parse(firstText) as { created_at?: unknown };
		if (typeof value.created_at === "string") {
			const parsed = Date.parse(value.created_at);
			if (Number.isFinite(parsed)) created = Math.max(created, parsed);
		}
	} catch {
		// A partial lock is recoverable only after its filesystem timestamp is stale.
	}
	if (now - created <= staleAfterMs) return false;

	try {
		const [secondText, secondStat] = await Promise.all([readFile(path, "utf8"), stat(path)]);
		if (secondText !== firstText || secondStat.mtimeMs !== firstStat.mtimeMs) return false;
		await rm(path);
		return true;
	} catch (error) {
		return errorCode(error) === "ENOENT";
	}
}

async function flushDirectory(path: string): Promise<void> {
	let handle: Awaited<ReturnType<typeof open>> | undefined;
	try {
		handle = await open(path, constants.O_RDONLY);
		await handle.sync();
	} catch {
		// Some platforms/filesystems do not permit fsync on directories.
	} finally {
		await handle?.close().catch(() => {});
	}
}

function delay(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function errorCode(error: unknown): string | undefined {
	return typeof error === "object" && error !== null && "code" in error
		? String((error as { code?: unknown }).code)
		: undefined;
}
