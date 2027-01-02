import * as assert from "assert";
import * as os from "os";
import * as path from "path";
import * as sinon from "sinon";
import { stubForSource } from "./stubs";
import fs = require("fs");
import { CACHE_TTL_MS, cachePath, clearCache, clearCacheEntry, getRateLimitBackoff, readCache, readLastKnown, tokenKey, writeCache, writeRateLimitBackoff } from "../../src/sharedCache";

const HOUR_MS = 60 * 60 * 1000;
const NO_USAGE = { fiveHour: null, oneWeek: null };

// Works on real files: the test runner has pointed the home directory to an empty one.
suite("sharedCache", () => {
	const cacheDir = path.dirname(cachePath("any"));
	const legacyPath = path.join(os.homedir(), ".claude", ".ai-limits-cache.json");

	setup(() => {
		fs.rmSync(cacheDir, { recursive: true, force: true });
		fs.rmSync(legacyPath, { force: true });
	});

	teardown(() => {
		sinon.restore();
	});

	/** Stores an entry as is, written `ageMs` ago. */
	function store(key: string, entry: unknown, ageMs = 0): void {
		fs.mkdirSync(cacheDir, { recursive: true });
		fs.writeFileSync(cachePath(key), typeof entry === "string" ? entry : JSON.stringify(entry));
		const writtenAt = new Date(Date.now() - ageMs);
		fs.utimesSync(cachePath(key), writtenAt, writtenAt);
	}

	const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

	test("runs in a temporary home directory", () => {
		assert.ok(path.basename(os.homedir()).startsWith("ai-usage-limits-test-"), os.homedir());
	});

	// -------------------------------------------------------------------------
	// tokenKey
	// -------------------------------------------------------------------------

	test("produces a consistent 16-char hex key for the same token", () => {
		const key = tokenKey("sk-ant-oat01-abc");
		assert.strictEqual(key.length, 16);
		assert.strictEqual(key, tokenKey("sk-ant-oat01-abc"));
	});

	test("produces different keys for different tokens", () => {
		assert.notStrictEqual(tokenKey("sk-ant-oat01-abc"), tokenKey("sk-ant-oat01-xyz"));
	});

	// -------------------------------------------------------------------------
	// readCache – miss cases
	// -------------------------------------------------------------------------

	test("returns null when there is no entry", () => {
		assert.strictEqual(readCache("mykey"), null);
		store("other", { fetchedAt: ago(0), budget: NO_USAGE });
		assert.strictEqual(readCache("mykey"), null);
	});

	test("returns null for, and replaces, a file that does not hold an object", () => {
		for (const contents of ["not-json", "null", "[]"]) {
			store("mykey", contents);
			assert.strictEqual(readCache("mykey"), null);
			assert.strictEqual(getRateLimitBackoff("mykey"), null);
			writeRateLimitBackoff("mykey", new Date(Date.now() + 60_000));
			assert.ok(getRateLimitBackoff("mykey"));
		}
	});

	test("ignores malformed budgets before they reach the status bar", () => {
		for (const fiveHour of [undefined, false, { used: "42", limit: 100 }, { used: 42, limit: "100" }, { used: 42, limit: null, unit: "tokens" }]) {
			store("mykey", { fetchedAt: ago(0), budget: { fiveHour, oneWeek: null } });
			assert.strictEqual(readCache("mykey"), null);
		}
	});

	test("returns null when the cache entry is stale", () => {
		store("mykey", {
			fetchedAt: ago(CACHE_TTL_MS + 1000),
			budget: { fiveHour: { used: 10, limit: 100, unit: "percent" }, oneWeek: null },
		});
		assert.strictEqual(readCache("mykey"), null);
		assert.strictEqual(readLastKnown("mykey")?.fiveHour?.used, 10);
	});

	test("treats an unparsable or future fetchedAt as a miss", () => {
		for (const fetchedAt of ["garbage", ago(-60_000)]) {
			store("mykey", { fetchedAt, budget: NO_USAGE });
			assert.strictEqual(readCache("mykey"), null);
		}
	});

	test("expires a fresh cache entry when either window resets after the fetch", () => {
		const period = { used: 90, limit: 100, resetsAt: ago(1000) };

		for (const budget of [{ fiveHour: period, oneWeek: null }, { fiveHour: null, oneWeek: period }]) {
			store("mykey", { fetchedAt: ago(60_000), budget });
			assert.strictEqual(readCache("mykey"), null);
		}
	});

	test("an entry written during one poll is stale at the next, 5 minutes after that poll began", () => {
		assert.ok(CACHE_TTL_MS < 5 * 60 * 1000 - 10_000);
	});

	// -------------------------------------------------------------------------
	// writeCache and readCache – hit cases
	// -------------------------------------------------------------------------

	test("returns what was written, with its dates", () => {
		const resetsAt = new Date("2026-03-22T12:00:00.000Z");
		const budget = {
			fiveHour: { used: 42, limit: 100, unit: "percent" as const, resetsAt },
			oneWeek: { used: 77, limit: 100, unit: "percent" as const },
		};

		writeCache("mykey", budget);

		const { fetchedAt, ...read } = readCache("mykey")!;
		assert.deepStrictEqual(read, budget);
		assert.ok(Math.abs(Date.now() - fetchedAt!.getTime()) < 5_000);
	});

	test("keeps the time the data was recorded apart from the time it was cached", () => {
		const recordedAt = new Date(Date.now() - 3 * HOUR_MS);
		writeCache("mykey", { ...NO_USAGE, fetchedAt: recordedAt });
		assert.deepStrictEqual(readCache("mykey")!.fetchedAt, recordedAt);
	});

	test("keeps the monthly spend, and rejects a malformed one", () => {
		const spend = { used: 123.45, limit: 500, currency: "USD" };

		writeCache("mykey", { ...NO_USAGE, monthlySpend: spend });
		assert.deepStrictEqual(readCache("mykey")!.monthlySpend, spend);

		for (const change of [{ used: "1" }, { currency: "dollars" }]) {
			store("mykey", { fetchedAt: ago(0), budget: { ...NO_USAGE, monthlySpend: { ...spend, ...change } } });
			assert.strictEqual(readCache("mykey"), null);
		}
	});

	test("returns empty BudgetInfo (not null) for a fresh cache hit with null periods", () => {
		writeCache("mykey", NO_USAGE);

		const result = readCache("mykey");
		assert.ok(result !== null, "should be a cache hit, not a miss");
		assert.strictEqual(result!.fiveHour, null);
		assert.strictEqual(result!.oneWeek, null);
	});

	test("writes atomically, for the owner only", () => {
		const rename = stubForSource(fs, "renameSync").callsFake((from: string, to: string) => {
			assert.ok(from.startsWith(`${cachePath("mykey")}.`) && from.endsWith(".tmp"), from);
			assert.strictEqual(to, cachePath("mykey"));
			if (process.platform !== "win32") {
				assert.strictEqual(fs.statSync(from).mode & 0o777, 0o600);
				assert.strictEqual(fs.statSync(cacheDir).mode & 0o777, 0o700);
			}
		});

		writeCache("mykey", NO_USAGE);

		assert.ok(rename.calledOnce && rename.exceptions.every((err) => !err));
	});

	test("does not throw or leave a temporary file when writing fails", () => {
		for (const method of ["renameSync", "writeFileSync", "mkdirSync"] as const) {
			stubForSource(fs, method).throws(new Error("EACCES"));
			assert.doesNotThrow(() => writeCache("mykey", NO_USAGE));
			sinon.restore();
			assert.deepStrictEqual(fs.existsSync(cacheDir) ? fs.readdirSync(cacheDir) : [], []);
		}
	});

	test("does not throw on a date that cannot be stored", () => {
		const invalid = new Date(NaN);

		assert.doesNotThrow(() => writeRateLimitBackoff("mykey", invalid));
		assert.doesNotThrow(() => writeCache("mykey", { ...NO_USAGE, fetchedAt: invalid }));
		assert.strictEqual(readCache("mykey"), null);
	});

	test("keeps what other windows write at the same time", () => {
		const realRename = fs.renameSync;

		// Another window writes its entry while this one is halfway.
		const rename = stubForSource(fs, "renameSync").callsFake((from: string, to: string) => {
			if (rename.callCount === 1) writeCache("other", NO_USAGE);
			realRename(from, to);
		});

		writeCache("mykey", NO_USAGE);

		assert.ok(readCache("other"));
		assert.ok(readCache("mykey"));
	});

	test("drops outdated files and the single file of earlier versions on write, but keeps an active backoff", () => {
		const entry = { fetchedAt: ago(25 * HOUR_MS), budget: NO_USAGE };
		store("outdated", entry, 25 * HOUR_MS);
		store("limited", { ...entry, backoffUntil: ago(-HOUR_MS) }, 25 * HOUR_MS);
		store("recent", entry, 23 * HOUR_MS);
		fs.writeFileSync(legacyPath, "{}");

		writeCache("mykey", NO_USAGE);

		assert.deepStrictEqual(fs.readdirSync(cacheDir).sort(), ["limited.json", "mykey.json", "recent.json"]);
		assert.ok(!fs.existsSync(legacyPath));
	});

	// -------------------------------------------------------------------------
	// writeRateLimitBackoff
	// -------------------------------------------------------------------------

	test("a backoff keeps earlier data, and without any is not a cache hit once it ends", () => {
		const until = new Date(Date.now() + 60_000);

		writeRateLimitBackoff("mykey", until);
		assert.deepStrictEqual(getRateLimitBackoff("mykey"), until);
		assert.strictEqual(readCache("mykey"), null);

		writeCache("mykey", NO_USAGE);
		assert.strictEqual(getRateLimitBackoff("mykey"), null);
		writeRateLimitBackoff("mykey", until);
		assert.ok(readCache("mykey"));
	});

	test("respects a long backoff, unless the clock was set back after it began", () => {
		const clock = sinon.useFakeTimers({ now: Date.now(), toFake: ["Date"] });

		try {
			writeRateLimitBackoff("mykey", new Date(Date.now() + 48 * HOUR_MS));
			clock.tick(47 * HOUR_MS);
			assert.ok(getRateLimitBackoff("mykey"));
			clock.setSystemTime(Date.now() - 72 * HOUR_MS);
			assert.strictEqual(getRateLimitBackoff("mykey"), null);
		} finally {
			clock.restore();
		}
	});

	// -------------------------------------------------------------------------
	// clearCache
	// -------------------------------------------------------------------------

	test("clearCacheEntry removes only the targeted key while preserving others", () => {
		writeCache("keep", NO_USAGE);
		writeCache("drop", NO_USAGE);

		clearCacheEntry("drop");

		assert.ok(readCache("keep"));
		assert.strictEqual(readCache("drop"), null);
	});

	test("clearCache removes all entries, and the single file of earlier versions", () => {
		writeCache("a", NO_USAGE);
		writeRateLimitBackoff("b", new Date(Date.now() + 60_000));
		fs.writeFileSync(legacyPath, "{}");

		clearCache();

		assert.deepStrictEqual(fs.readdirSync(cacheDir), []);
		assert.ok(!fs.existsSync(legacyPath));
	});

	test("does not throw when there is nothing to clear or a file cannot be removed", () => {
		assert.doesNotThrow(() => clearCache());
		writeCache("mykey", NO_USAGE);
		stubForSource(fs, "unlinkSync").throws(new Error("EACCES"));
		assert.doesNotThrow(() => clearCache());
	});
});
