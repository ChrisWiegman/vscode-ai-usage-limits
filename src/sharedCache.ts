/**
 * Cross-window shared cache for AI provider budget data.
 *
 * VS Code opens a separate extension host per window, so each window would
 * otherwise make independent API calls on every poll cycle.  By writing
 * results to a shared file (~/.claude/.ai-limits-cache.json) all windows on
 * the same machine share a single fetch per TTL window.
 *
 * Cache entries are keyed by a SHA-256 hash of the access token so that
 * multiple accounts on the same machine are handled correctly without storing
 * the token itself on disk.
 */

import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { lastKnownBudget } from "./lastKnown";
import { BudgetInfo, MonthlySpend, UsagePeriod } from "./types";

/** How long a cached result is considered fresh. Must stay shorter than the
 *  5-minute poll interval: an entry is written a moment after its poll started,
 *  so with an equal TTL it would still be fresh at the next poll and the data
 *  would only be renewed on every second one. */
export const CACHE_TTL_MS = 4.5 * 60 * 1000;

/** Entries older than this are dropped on write. OAuth tokens rotate every few
 *  hours and each one gets its own key, so the file would otherwise only grow. */
const ENTRY_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export const CACHE_PATH = path.join(os.homedir(), ".claude", ".ai-limits-cache.json");

// ---------------------------------------------------------------------------
// Serialization types (dates become ISO strings on disk)
// ---------------------------------------------------------------------------

interface SerializedPeriod {
	used: number;
	limit: number | null;
	unit?: "usd" | "percent";
	resetsAt?: string;
}

interface SerializedBudget {
	fiveHour: SerializedPeriod | null;
	oneWeek: SerializedPeriod | null;
	monthlySpend?: MonthlySpend;
	/** When the data was recorded, if that was before it was cached. */
	fetchedAt?: string;
}

interface CacheEntry {
	/** Absent when the entry only holds a backoff marker. */
	fetchedAt?: string;
	budget?: SerializedBudget;
	/** ISO timestamp set when the API returned 429; skip fetches until this time. */
	backoffUntil?: string;
}

type CacheFile = Record<string, CacheEntry>;

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/** Returns a short, stable cache key derived from the token.  Exported for
 *  use in tests so they can construct valid cache fixtures. */
export function tokenKey(token: string): string {
	return crypto.createHash("sha256").update(token).digest("hex").slice(0, 16);
}

/** Returns a fresh cached BudgetInfo for this token, or null on miss/stale.
 *  Returns an empty BudgetInfo (both periods null) when the last successful
 *  fetch returned no data — callers must not retry the API for a cache hit. */
export function readCache(key: string): BudgetInfo | null {
	try {
		const entry = readCacheFile()[key];

		if (!entry?.fetchedAt || !entry.budget) {
			return null;
		}

		const fetchedAt = new Date(entry.fetchedAt);
		const now = Date.now();
		const age = now - fetchedAt.getTime();

		// Written so that an unparsable date (NaN) or one in the future is a miss.
		if (!(age >= 0 && age <= CACHE_TTL_MS)) {
			return null;
		}

		const budget = deserializeBudget(entry.budget);

		// Only invalidate on a reset since the fetch. A provider may still
		// report a past reset when the next window has no activity.
		for (const period of [budget.fiveHour, budget.oneWeek]) {
			const reset = period?.resetsAt?.getTime();

			if (reset !== undefined && reset > fetchedAt.getTime() && reset <= now) return null;
		}

		return { fetchedAt, ...budget };
	} catch {
		return null;
	}
}

/** Returns what can still be shown of this token's cached usage when fetching it
 *  fails, or null.  Unlike {@link readCache}, it does not have to be fresh. */
export function readLastKnown(key: string): BudgetInfo | null {
	try {
		const entry = readCacheFile()[key];

		if (!entry?.fetchedAt || !entry.budget) return null;

		return lastKnownBudget({ fetchedAt: new Date(entry.fetchedAt), ...deserializeBudget(entry.budget) });
	} catch {
		return null;
	}
}

/** Removes a single entry from the shared cache file. Failures are swallowed. */
export function clearCacheEntry(key: string): void {
	try {
		const file = readCacheFile();

		if (!(key in file)) return;

		const remaining = Object.fromEntries(
			Object.entries(file).filter(([entryKey, entry]) => entryKey !== key && isWorthKeeping(entry)),
		);

		writeCacheFile(remaining);
	} catch {
		// Cache cleanup failure is non-fatal.
	}
}

/** Removes the shared cache file so the next fetch is forced to hit the API.
 *  Failures are silently swallowed — the cache is best-effort. */
export function clearCache(): void {
	try {
		fs.unlinkSync(CACHE_PATH);
	} catch {
		// Deletion failure is non-fatal.
	}
}

/** Persists budget data to the shared cache file.  Failures are silently
 *  swallowed — the extension continues to work without cross-window dedup. */
export function writeCache(key: string, budget: BudgetInfo): void {
	updateEntry(key, () => ({ fetchedAt: new Date().toISOString(), budget: serializeBudget(budget) }));
}

/** Returns the time until which API calls should be skipped for this token key,
 *  or null if no active backoff entry exists. */
export function getRateLimitBackoff(key: string): Date | null {
	try {
		const entry = readCacheFile()[key];

		if (!entry?.backoffUntil) return null;

		const until = new Date(entry.backoffUntil);

		if (Number.isNaN(until.getTime()) || until <= new Date()) return null;

		return until;
	} catch {
		return null;
	}
}

/** Writes a rate-limit backoff marker so all windows skip the API until `until`.
 *  Previously cached budget data is preserved; without any, the entry holds only
 *  the marker, so it is not mistaken for "no usage" once the backoff ends. */
export function writeRateLimitBackoff(key: string, until: Date): void {
	updateEntry(key, (existing) => ({ ...existing, backoffUntil: until.toISOString() }));
}

// ---------------------------------------------------------------------------
// File helpers
// ---------------------------------------------------------------------------

/** Reads the whole cache file. Throws when it is absent or corrupt. */
function readCacheFile(): CacheFile {
	const file: unknown = JSON.parse(fs.readFileSync(CACHE_PATH, "utf8"));

	if (typeof file !== "object" || file === null || Array.isArray(file)) {
		throw new Error("Unexpected cache file contents");
	}

	return file as CacheFile;
}

/** Replaces one entry and drops outdated ones. Failures are swallowed. */
function updateEntry(key: string, update: (existing: CacheEntry | undefined)=> CacheEntry): void {
	try {
		let file: CacheFile = {};

		try {
			file = readCacheFile();
		} catch {
			// File absent or corrupt — start fresh.
		}

		const kept = Object.entries(file).filter(([, entry]) => isWorthKeeping(entry));
		const next: CacheFile = { ...Object.fromEntries(kept), [key]: update(file[key]) };

		writeCacheFile(next);
	} catch {
		// Cache write failure is non-fatal.
	}
}

/** Atomically writes the cache file with owner-only permissions. */
function writeCacheFile(contents: CacheFile): void {
	let tmpPath: string | undefined;

	try {
		fs.mkdirSync(path.dirname(CACHE_PATH), { recursive: true, mode: 0o700 });
		tmpPath = `${CACHE_PATH}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
		fs.writeFileSync(tmpPath, JSON.stringify(contents), { encoding: "utf8", mode: 0o600 });
		fs.renameSync(tmpPath, CACHE_PATH);
		tmpPath = undefined;
	} finally {
		if (tmpPath) {
			try {
				fs.unlinkSync(tmpPath);
			} catch {
				// Temp cleanup failure is non-fatal.
			}
		}
	}
}

function isWorthKeeping(entry: CacheEntry): boolean {
	const now = Date.now();
	const age = now - new Date(entry?.fetchedAt ?? NaN).getTime();
	const backoffUntil = new Date(entry?.backoffUntil ?? NaN).getTime();

	return (age >= 0 && age < ENTRY_MAX_AGE_MS) || backoffUntil > now;
}

// ---------------------------------------------------------------------------
// Serialization helpers
// ---------------------------------------------------------------------------

function serializePeriod(p: UsagePeriod): SerializedPeriod {
	return { used: p.used, limit: p.limit, unit: p.unit, resetsAt: p.resetsAt?.toISOString() };
}

function deserializePeriod(p: SerializedPeriod): UsagePeriod {
	if (!Number.isFinite(p.used) || (p.limit !== null && !Number.isFinite(p.limit)) ||
		(p.unit !== undefined && p.unit !== "usd" && p.unit !== "percent")) {
		throw new Error("Invalid cached usage period");
	}

	const period: UsagePeriod = { used: p.used, limit: p.limit, unit: p.unit };

	if (p.resetsAt) {
		const d = new Date(p.resetsAt);

		if (!Number.isNaN(d.getTime())) {
			period.resetsAt = d;
		}
	}

	return period;
}

function serializeBudget(b: BudgetInfo): SerializedBudget {
	return {
		fiveHour: b.fiveHour ? serializePeriod(b.fiveHour) : null,
		oneWeek: b.oneWeek ? serializePeriod(b.oneWeek) : null,
		monthlySpend: b.monthlySpend,
		fetchedAt: b.fetchedAt?.toISOString(),
	};
}

function deserializeBudget(b: SerializedBudget): BudgetInfo {
	const recordedAt = new Date(b.fetchedAt ?? NaN);

	return {
		fiveHour: b.fiveHour === null ? null : deserializePeriod(b.fiveHour),
		oneWeek: b.oneWeek === null ? null : deserializePeriod(b.oneWeek),
		...(b.monthlySpend && { monthlySpend: deserializeSpend(b.monthlySpend) }),
		...(!Number.isNaN(recordedAt.getTime()) && { fetchedAt: recordedAt }),
	};
}

function deserializeSpend({ used, limit, currency }: MonthlySpend): MonthlySpend {
	if (!Number.isFinite(used) || (limit !== null && !Number.isFinite(limit)) ||
		typeof currency !== "string" || !/^([A-Z]{3}|credits)$/.test(currency)) {
		throw new Error("Invalid cached monthly spend");
	}

	return { used, limit, currency };
}
