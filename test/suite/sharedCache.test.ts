import * as assert from "assert";
import * as sinon from "sinon";
import { stubForSource } from "./stubs";
import fs = require("fs");
import { readCache, writeCache, writeRateLimitBackoff, getRateLimitBackoff, clearCache, clearCacheEntry, tokenKey, CACHE_TTL_MS, CACHE_PATH } from "../../src/sharedCache";

suite("sharedCache", () => {
	let readFileSyncStub: sinon.SinonStub;
	let writeFileSyncStub: sinon.SinonStub;
	let renameSyncStub: sinon.SinonStub;
	let mkdirSyncStub: sinon.SinonStub;
	let unlinkSyncStub: sinon.SinonStub;

	setup(() => {
		readFileSyncStub = stubForSource(fs, "readFileSync");
		writeFileSyncStub = stubForSource(fs, "writeFileSync");
		renameSyncStub = stubForSource(fs, "renameSync");
		mkdirSyncStub = stubForSource(fs, "mkdirSync");
		unlinkSyncStub = stubForSource(fs, "unlinkSync");
	});

	teardown(() => {
		sinon.restore();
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

	test("returns null when cache file does not exist", () => {
		readFileSyncStub.throws(Object.assign(new Error("ENOENT"), { code: "ENOENT" }));
		assert.strictEqual(readCache("somekey"), null);
	});

	test("returns null when cache file contains invalid JSON", () => {
		readFileSyncStub.returns("not-json");
		assert.strictEqual(readCache("somekey"), null);
	});

	test("returns null when the key is absent from the cache file", () => {
		readFileSyncStub.returns(JSON.stringify({ other_key: { fetchedAt: new Date().toISOString(), budget: { fiveHour: null, oneWeek: null } } }));
		assert.strictEqual(readCache("somekey"), null);
	});

	test("keeps the time the data was recorded apart from the time it was cached", () => {
		const recordedAt = new Date(Date.now() - 3 * 60 * 60 * 1000);
		readFileSyncStub.throws(new Error("ENOENT"));
		writeCache("mykey", { fiveHour: null, oneWeek: null, fetchedAt: recordedAt });
		readFileSyncStub.resetBehavior();
		readFileSyncStub.returns(writeFileSyncStub.firstCall.args[1]);

		assert.deepStrictEqual(readCache("mykey")!.fetchedAt, recordedAt);
	});

	test("ignores malformed budgets before they reach the status bar", () => {
		const fetchedAt = new Date().toISOString();

		for (const fiveHour of [undefined, false, { used: "42", limit: 100 }, { used: 42, limit: "100" }, { used: 42, limit: null, unit: "tokens" }]) {
			readFileSyncStub.returns(JSON.stringify({ mykey: { fetchedAt, budget: { fiveHour, oneWeek: null } } }));
			assert.strictEqual(readCache("mykey"), null);
		}
	});

	test("returns null when the cache entry is stale", () => {
		const staleTime = new Date(Date.now() - CACHE_TTL_MS - 1000).toISOString();
		const file = { mykey: { fetchedAt: staleTime, budget: { fiveHour: { used: 10, limit: 100, unit: "percent" }, oneWeek: null } } };
		readFileSyncStub.returns(JSON.stringify(file));
		assert.strictEqual(readCache("mykey"), null);
	});

	// -------------------------------------------------------------------------
	// readCache – hit cases
	// -------------------------------------------------------------------------

	test("returns BudgetInfo when cache entry is fresh", () => {
		const file = {
			mykey: {
				fetchedAt: new Date().toISOString(),
				budget: {
					fiveHour: { used: 42, limit: 100, unit: "percent" },
					oneWeek: { used: 77, limit: 100, unit: "percent" },
				},
			},
		};
		readFileSyncStub.returns(JSON.stringify(file));

		const result = readCache("mykey");
		assert.ok(result !== null);
		assert.strictEqual(result!.fiveHour!.used, 42);
		assert.strictEqual(result!.oneWeek!.used, 77);
	});

	test("expires a fresh cache entry when either window resets after the fetch", () => {
		const fetchedAt = new Date(Date.now() - 60_000).toISOString();
		const period = { used: 90, limit: 100, resetsAt: new Date(Date.now() - 1000).toISOString() };

		for (const budget of [{ fiveHour: period, oneWeek: null }, { fiveHour: null, oneWeek: period }]) {
			readFileSyncStub.returns(JSON.stringify({ mykey: { fetchedAt, budget } }));
			assert.strictEqual(readCache("mykey"), null);
		}
	});

	test("deserializes resetsAt date correctly", () => {
		const resetsAt = "2026-03-22T12:00:00.000Z";
		const file = {
			mykey: {
				fetchedAt: new Date().toISOString(),
				budget: {
					fiveHour: { used: 10, limit: 100, unit: "percent", resetsAt },
					oneWeek: null,
				},
			},
		};
		readFileSyncStub.returns(JSON.stringify(file));

		const result = readCache("mykey");
		assert.deepStrictEqual(result!.fiveHour!.resetsAt, new Date(resetsAt));
	});

	test("keeps the monthly spend, and rejects a malformed one", () => {
		const read = (monthlySpend: unknown) => {
			readFileSyncStub.returns(JSON.stringify({
				mykey: { fetchedAt: new Date().toISOString(), budget: { fiveHour: null, oneWeek: null, monthlySpend } },
			}));

			return readCache("mykey");
		};
		const spend = { used: 123.45, limit: 500, currency: "USD" };

		assert.deepStrictEqual(read(spend)!.monthlySpend, spend);
		assert.strictEqual(read({ ...spend, used: "1" }), null);
		assert.strictEqual(read({ ...spend, currency: "dollars" }), null);

		readFileSyncStub.throws(new Error("ENOENT"));
		writeCache("mykey", { fiveHour: null, oneWeek: null, monthlySpend: spend });
		const [, written] = writeFileSyncStub.firstCall.args as [string, string];
		assert.deepStrictEqual(JSON.parse(written).mykey.budget.monthlySpend, spend);
	});

	test("returns empty BudgetInfo (not null) for a fresh cache hit with null periods", () => {
		const file = {
			mykey: {
				fetchedAt: new Date().toISOString(),
				budget: { fiveHour: null, oneWeek: null },
			},
		};
		readFileSyncStub.returns(JSON.stringify(file));

		const result = readCache("mykey");
		assert.ok(result !== null, "should be a cache hit, not a miss");
		assert.strictEqual(result!.fiveHour, null);
		assert.strictEqual(result!.oneWeek, null);
	});

	// -------------------------------------------------------------------------
	// writeCache
	// -------------------------------------------------------------------------

	test("writes a cache entry atomically with restricted permissions and renames to CACHE_PATH", () => {
		readFileSyncStub.throws(new Error("ENOENT")); // no existing cache

		writeCache("mykey", { fiveHour: { used: 50, limit: 100, unit: "percent" }, oneWeek: null });

		assert.ok(mkdirSyncStub.calledOnce);
		assert.deepStrictEqual(mkdirSyncStub.firstCall.args[1], { recursive: true, mode: 0o700 });
		assert.ok(writeFileSyncStub.calledOnce);
		assert.ok(renameSyncStub.calledOnce);
		const [tmpPath, writtenContent, writeOpts] = writeFileSyncStub.firstCall.args as [string, string, { encoding: string; mode: number }];
		assert.ok(tmpPath.startsWith(`${CACHE_PATH}.`) && tmpPath.endsWith(".tmp"), tmpPath);
		assert.deepStrictEqual(writeOpts, { encoding: "utf8", mode: 0o600 });
		assert.deepStrictEqual(renameSyncStub.firstCall.args, [tmpPath, CACHE_PATH]);
		const parsed = JSON.parse(writtenContent) as Record<string, { fetchedAt: string; budget: unknown }>;
		assert.ok("mykey" in parsed);
		assert.ok(typeof parsed["mykey"].fetchedAt === "string");
	});

	test("cleans up the temporary file if atomic rename fails", () => {
		readFileSyncStub.throws(new Error("ENOENT"));
		renameSyncStub.throws(new Error("EXDEV"));

		assert.doesNotThrow(() => writeCache("mykey", { fiveHour: null, oneWeek: null }));
		const [tmpPath] = writeFileSyncStub.firstCall.args as [string];
		assert.ok(unlinkSyncStub.calledOnceWithExactly(tmpPath));
	});

	test("merges with existing cache entries", () => {
		const existing = {
			other: { fetchedAt: new Date().toISOString(), budget: { fiveHour: null, oneWeek: null } },
		};
		readFileSyncStub.returns(JSON.stringify(existing));

		writeCache("mykey", { fiveHour: { used: 30, limit: 100, unit: "percent" }, oneWeek: null });

		const [, writtenContent] = writeFileSyncStub.firstCall.args as [string, string];
		const parsed = JSON.parse(writtenContent) as Record<string, unknown>;
		assert.ok("other" in parsed, "should preserve existing entries");
		assert.ok("mykey" in parsed, "should add new entry");
	});

	test("serializes resetsAt date to ISO string", () => {
		readFileSyncStub.throws(new Error("ENOENT"));
		const resetsAt = new Date("2026-03-22T12:00:00.000Z");

		writeCache("mykey", { fiveHour: { used: 10, limit: 100, unit: "percent", resetsAt }, oneWeek: null });

		const [, writtenContent] = writeFileSyncStub.firstCall.args as [string, string];
		const parsed = JSON.parse(writtenContent) as Record<string, { budget: { fiveHour: { resetsAt: string } } }>;
		assert.strictEqual(parsed["mykey"].budget.fiveHour.resetsAt, resetsAt.toISOString());
	});

	test("does not throw when writeFileSync fails", () => {
		readFileSyncStub.throws(new Error("ENOENT"));
		writeFileSyncStub.throws(new Error("EACCES"));

		assert.doesNotThrow(() => writeCache("mykey", { fiveHour: null, oneWeek: null }));
	});

	test("does not throw when mkdirSync fails", () => {
		readFileSyncStub.throws(new Error("ENOENT"));
		mkdirSyncStub.throws(new Error("EACCES"));

		assert.doesNotThrow(() => writeCache("mykey", { fiveHour: null, oneWeek: null }));
	});

	test("writes cache entries even when both windows are null", () => {
		readFileSyncStub.throws(new Error("ENOENT"));
		writeCache("mykey", { fiveHour: null, oneWeek: null });

		assert.strictEqual(mkdirSyncStub.calledOnce, true);
		assert.strictEqual(writeFileSyncStub.calledOnce, true);
	});

	test("an entry written during one poll is stale at the next, 5 minutes after that poll began", () => {
		assert.ok(CACHE_TTL_MS < 5 * 60 * 1000 - 10_000);
	});

	test("treats an unparsable or future fetchedAt as a miss", () => {
		for (const fetchedAt of ["garbage", new Date(Date.now() + 60_000).toISOString()]) {
			readFileSyncStub.returns(JSON.stringify({ mykey: { fetchedAt, budget: { fiveHour: null, oneWeek: null } } }));
			assert.strictEqual(readCache("mykey"), null);
		}
	});

	test("drops outdated and future-dated entries on write, but keeps an active backoff", () => {
		const old = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
		const future = new Date(Date.now() + 60_000).toISOString();
		const budget = { fiveHour: null, oneWeek: null };
		readFileSyncStub.returns(JSON.stringify({
			outdated: { fetchedAt: old, budget },
			futureDated: { fetchedAt: future, budget },
			limited: { fetchedAt: old, budget, backoffUntil: future },
		}));

		writeCache("mykey", budget);

		const written = JSON.parse(writeFileSyncStub.firstCall.args[1] as string) as object;
		assert.deepStrictEqual(Object.keys(written).sort(), ["limited", "mykey"]);
	});

	test("replaces a cache file that holds something other than an object", () => {
		readFileSyncStub.returns("null");
		writeCache("mykey", { fiveHour: null, oneWeek: null });
		assert.ok(writeFileSyncStub.calledOnce);
	});

	// -------------------------------------------------------------------------
	// writeRateLimitBackoff
	// -------------------------------------------------------------------------

	test("a backoff without earlier data is not a cache hit once it ends", () => {
		readFileSyncStub.throws(new Error("ENOENT"));
		const until = new Date(Date.now() + 60_000);

		writeRateLimitBackoff("mykey", until);
		readFileSyncStub.resetBehavior();
		readFileSyncStub.returns(writeFileSyncStub.firstCall.args[1]);

		assert.deepStrictEqual(getRateLimitBackoff("mykey"), until);
		assert.strictEqual(readCache("mykey"), null);
	});

	// -------------------------------------------------------------------------
	// clearCache
	// -------------------------------------------------------------------------

	test("clearCacheEntry removes only the targeted key while preserving others", () => {
		const now = new Date().toISOString();
		readFileSyncStub.returns(JSON.stringify({
			keep: { fetchedAt: now, budget: { fiveHour: null, oneWeek: null } },
			drop: { backoffUntil: new Date(Date.now() + 60_000).toISOString() },
		}));

		clearCacheEntry("drop");

		const parsed = JSON.parse(writeFileSyncStub.firstCall.args[1] as string) as Record<string, unknown>;
		assert.deepStrictEqual(Object.keys(parsed), ["keep"]);
	});

	test("deletes the cache file at CACHE_PATH", () => {
		clearCache();

		assert.ok(unlinkSyncStub.calledOnce);
		assert.strictEqual(unlinkSyncStub.firstCall.args[0], CACHE_PATH);
	});

	test("does not throw when the cache file does not exist", () => {
		unlinkSyncStub.throws(Object.assign(new Error("ENOENT"), { code: "ENOENT" }));

		assert.doesNotThrow(() => clearCache());
	});

	test("does not throw when unlinkSync fails for other reasons", () => {
		unlinkSyncStub.throws(new Error("EACCES"));

		assert.doesNotThrow(() => clearCache());
	});
});
