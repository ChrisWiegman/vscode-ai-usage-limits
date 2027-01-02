import * as assert from "assert";
import * as vscode from "vscode";
import * as os from "os";
import * as path from "path";
import * as sinon from "sinon";
import { stubForSource } from "./stubs";
import fs = require("fs");
import codex = require("../../src/codexRateLimits");
import { RateLimitError } from "../../src/fetchWithRetry";
import {
	OpenAIProvider,
	collectDays,
	extractOpenAICost,
	parseCodexRateLimitsFromRollout,
} from "../../src/providers/openaiProvider";
import { CACHE_TTL_MS, cachePath, tokenKey } from "../../src/sharedCache";

const EXTENSION_ID = "openai.chatgpt";

suite("OpenAIProvider", () => {
	let provider: OpenAIProvider;
	let getExtensionStub: sinon.SinonStub;
	let readFileSyncStub: sinon.SinonStub;
	let readdirAsyncStub: sinon.SinonStub;
	let statAsyncStub: sinon.SinonStub;
	let readFileAsyncStub: sinon.SinonStub;
	let fetchStub: sinon.SinonStub;
	let writeFileSyncStub: sinon.SinonStub;
	let mkdirSyncStub: sinon.SinonStub;

	setup(() => {
		provider = new OpenAIProvider();
		getExtensionStub = sinon.stub(vscode.extensions, "getExtension");
		readFileSyncStub = stubForSource(fs, "readFileSync");
		readdirAsyncStub = stubForSource(fs.promises, "readdir").rejects(new Error("ENOENT"));
		statAsyncStub = stubForSource(fs.promises, "stat").resolves({ mtimeMs: Date.now() });
		readFileAsyncStub = stubForSource(fs.promises, "readFile").rejects(new Error("ENOENT"));
		writeFileSyncStub = stubForSource(fs, "writeFileSync");
		stubForSource(fs, "renameSync");
		mkdirSyncStub = stubForSource(fs, "mkdirSync");
		fetchStub = stubForSource(global, "fetch" as keyof typeof global);
	});

	teardown(() => {
		sinon.restore();
	});

	// -------------------------------------------------------------------------
	// getStatus – availability
	// -------------------------------------------------------------------------

	test("returns not-available when extension is not installed", async () => {
		getExtensionStub.withArgs(EXTENSION_ID).returns(undefined);
		const status = await provider.getStatus();
		assert.strictEqual(status.available, false);
	});

	// -------------------------------------------------------------------------
	// getStatus – authentication
	// -------------------------------------------------------------------------

	test("returns not-authenticated when auth.json is absent", async () => {
		getExtensionStub.withArgs(EXTENSION_ID).returns(fakeExtension());
		readFileSyncStub.throws(new Error("ENOENT"));

		const status = await provider.getStatus();
		assert.strictEqual(status.available, true);
		assert.strictEqual(status.authenticated, false);
	});

	test("reads OPENAI_API_KEY from auth.json and shows authenticated", async () => {
		getExtensionStub.withArgs(EXTENSION_ID).returns(fakeExtension());
		readFileSyncStub.returns(JSON.stringify({ OPENAI_API_KEY: "sk-openai-test" }));
		fetchStub.resolves(fakeResponse({ object: "list", data: [] }));

		const status = await provider.getStatus();
		assert.strictEqual(status.available, true);
		assert.strictEqual(status.authenticated, true);
	});

	test("falls back to tokens.access_token when OPENAI_API_KEY absent", async () => {
		getExtensionStub.withArgs(EXTENSION_ID).returns(fakeExtension());
		readFileSyncStub.returns(JSON.stringify({ tokens: { access_token: "bearer-token" } }));
		fetchStub.resolves(fakeResponse({ object: "list", data: [] }));

		const status = await provider.getStatus();
		assert.strictEqual(status.authenticated, true);
	});

	test("returns error state when usage API call fails", async () => {
		getExtensionStub.withArgs(EXTENSION_ID).returns(fakeExtension());
		readFileSyncStub.returns(JSON.stringify({ OPENAI_API_KEY: "sk-openai-test" }));
		fetchStub.resolves(fakeResponse({ error: "Server error" }, 500));

		const status = await provider.getStatus();
		assert.ok(status.error !== null, "should have error");
	});

	// -------------------------------------------------------------------------
	// resolveToken
	// -------------------------------------------------------------------------

	test("resolveToken returns undefined for invalid JSON in auth.json", () => {
		readFileSyncStub.returns("not-json");
		const token = provider.resolveToken();
		assert.strictEqual(token, undefined);
	});

	test("takes an empty CODEX_HOME as unset", () => {
		sinon.stub(process, "env").value({ ...process.env, CODEX_HOME: "" });
		readFileSyncStub.returns("{}");
		provider.resolveToken();
		assert.strictEqual(readFileSyncStub.firstCall.args[0], path.join(os.homedir(), ".codex", "auth.json"));
	});

	test("resolveToken returns undefined for empty auth object", () => {
		readFileSyncStub.returns("{}");
		const token = provider.resolveToken();
		assert.strictEqual(token, undefined);
	});

	test("returns unavailable budget and cancels body when usage endpoint denies access", async () => {
		const denied = new Response(JSON.stringify({ error: "forbidden" }), { status: 403 });
		fetchStub.resolves(denied);

		const budget = await provider.fetchBudget("sk-openai-test");

		assert.strictEqual(budget.fiveHour, null);
		assert.strictEqual(budget.oneWeek, null);
		assert.ok(denied.bodyUsed, "403 body should be cancelled");
		assert.strictEqual(writeFileSyncStub.called, true, "should cache null budgets to avoid repeated API calls");
	});

	test("returns zero-percent budget for JWT tokens when no Codex session data exists", async () => {
		const budget = await provider.fetchBudget("eyJ.fake.jwt");

		assert.strictEqual(budget.fiveHour?.used, 0);
		assert.strictEqual(budget.fiveHour?.unit, "percent");
		assert.strictEqual(budget.oneWeek?.used, 0);
		assert.strictEqual(budget.oneWeek?.unit, "percent");
	});

	test("uses the ChatGPT sign-in, not a leftover API key, when auth_mode says so", () => {
		readFileSyncStub.returns(JSON.stringify({
			auth_mode: "chatgpt",
			OPENAI_API_KEY: "sk-leftover",
			tokens: { access_token: "eyJ.chatgpt" },
		}));
		assert.strictEqual(provider.resolveToken(), "eyJ.chatgpt");
	});

	test("asks Codex for the limits of a ChatGPT sign-in", async () => {
		getExtensionStub.withArgs(EXTENSION_ID).returns({ ...fakeExtension(), extensionPath: "/ext" });
		readFileSyncStub.returns(JSON.stringify({ auth_mode: "chatgpt", tokens: { access_token: "eyJ.fake.jwt" } }));
		const findStub = sinon.stub(codex, "findCodexCli").returns("/fake/codex");
		const resetsAt = Math.floor(Date.now() / 1000) + 3600;
		sinon.stub(codex, "readCodexRateLimits").withArgs("/fake/codex").resolves({
			primary: { usedPercent: 21, windowDurationMins: 300, resetsAt },
			secondary: { usedPercent: 4, windowDurationMins: 10080, resetsAt },
		});

		const status = await provider.getStatus();

		assert.ok(findStub.calledOnceWithExactly("/ext"));
		assert.strictEqual(status.error, null);
		assert.strictEqual(status.budget!.fiveHour!.used, 21);
		assert.strictEqual(status.budget!.fiveHour!.resetsAt!.getTime(), resetsAt * 1000);
		assert.strictEqual(status.budget!.oneWeek!.used, 4);
	});

	test("uses recorded limits without a CLI only, and otherwise reports that it failed", async () => {
		sinon.stub(codex, "readCodexRateLimits").rejects(new Error("offline"));

		readdirAsyncStub.resolves([{ name: "a.jsonl", isDirectory: () => false, isFile: () => true }]);
		statAsyncStub.resolves({ mtimeMs: Date.now() });
		readFileAsyncStub.resolves(rollout({ primary: { used_percent: 33, window_minutes: 300 } }));

		await assert.rejects(provider.fetchBudget("eyJ.fake.jwt", "/fake/codex"), /offline/);
		assert.strictEqual(writeFileSyncStub.callCount, 0, "a failure is not cached");

		const budget = await provider.fetchBudget("eyJ.fake.jwt");
		assert.strictEqual(budget.fiveHour?.used, 33);
		assert.ok(Math.abs(Date.now() - 60_000 - budget.fetchedAt!.getTime()) < 5_000, "dated when Codex recorded it");
	});

	/** Serves session files with these contents, newest first. */
	function serveSessions(...contents: string[]): void {
		readdirAsyncStub.resolves(contents.map((_, index) => ({
			name: `${index}.jsonl`,
			isDirectory: () => false,
			isFile: () => true,
		})));
		statAsyncStub.callsFake(async (file: string) => ({ mtimeMs: Date.now() - parseInt(path.basename(file)) * 60_000 }));
		readFileAsyncStub.callsFake(async (file: string) => contents[parseInt(path.basename(file))]);
	}

	test("looks past newer sessions without rate limits, or with a model-specific one only", async () => {
		const none = JSON.stringify({ type: "session_meta" });
		const specific = rollout({ limit_id: "codex_other", primary: { used_percent: 1, window_minutes: 300 } });
		const general = rollout({ limit_id: "codex", primary: { used_percent: 64, window_minutes: 300 } });

		serveSessions(none, specific, general);
		assert.strictEqual((await provider.fetchBudget("eyJ.fake.jwt")).fiveHour?.used, 64);

		serveSessions(none, specific);
		assert.strictEqual((await provider.fetchBudget("eyJ.fake.jwt")).fiveHour?.used, 1, "better than nothing");
	});

	test("gives no reset time for a window that has not started", async () => {
		const resetsIn = (minutes: number) => Math.floor(Date.now() / 1000) + minutes * 60;
		const limits = sinon.stub(codex, "readCodexRateLimits");
		const read = (primary: object, secondary: object) => {
			limits.resolves({
				primary: { windowDurationMins: 300, ...primary },
				secondary: { windowDurationMins: 10080, ...secondary },
			});

			return provider.fetchBudget("eyJ.fake.jwt", "/fake/codex");
		};

		const unused = await read({ usedPercent: 0, resetsAt: resetsIn(300) }, { usedPercent: 0, resetsAt: resetsIn(2 * 1440) });
		assert.deepStrictEqual(unused.fiveHour, { used: 0, limit: 100, unit: "percent" });
		assert.ok(unused.oneWeek?.resetsAt, "0%, but its window is running");

		const used = await read({ usedPercent: 1, resetsAt: resetsIn(300) }, { usedPercent: 0, resetsAt: resetsIn(10080) });
		assert.ok(used.fiveHour?.resetsAt, "just started");
		assert.strictEqual(used.oneWeek?.resetsAt, undefined);

		const unknown = await read({ usedPercent: 0 }, { usedPercent: 5, resetsAt: null });
		assert.strictEqual(unknown.fiveHour?.resetsAt, undefined);
		assert.strictEqual(unknown.oneWeek?.resetsAt, undefined);
	});

	test("reports an invalid API key, but not a valid one without usage access", async () => {
		getExtensionStub.withArgs(EXTENSION_ID).returns(fakeExtension());
		readFileSyncStub.returns(JSON.stringify({ OPENAI_API_KEY: "sk-openai-test" }));
		const answer = (error: object) => fetchStub.callsFake(async () => fakeResponse({ error }, 401));

		answer({ code: "invalid_api_key", message: "Incorrect API key provided: sk-o***test." });
		const rejected = await provider.getStatus();
		assert.match(rejected.error!, /^OpenAI rejected the API key/);
		assert.strictEqual(writeFileSyncStub.callCount, 0, "a failure is not cached");

		answer({ code: null, message: "You have insufficient permissions for this operation." });
		const noAccess = await provider.getStatus();
		assert.strictEqual(noAccess.error, null);
		assert.strictEqual(noAccess.budget?.oneWeek, null);
	});

	test("explains answers that are not usage data", async () => {
		const failWith = async (body: string, status: number, expected: RegExp) => {
			fetchStub.callsFake(async () => new Response(body, { status }));
			await assert.rejects(provider.fetchBudget("sk-openai-test"), expected);
		};

		await failWith("<!DOCTYPE html><p>Sign in</p>", 200, /^Error: api\.openai\.com sent an unexpected answer/);
		await failWith("null", 200, /sent an unexpected answer/);
		await failWith("<html>Bad gateway</html>", 502, /^Error: OpenAI API returned HTTP 502$/);
		await failWith(JSON.stringify({ error: { message: "Overloaded" } }), 500, /HTTP 500: Overloaded$/);
		assert.strictEqual(writeFileSyncStub.callCount, 0);
	});

	test("asks again at the next poll after a rate limit without Retry-After", async () => {
		fetchStub.rejects(new RateLimitError(null));
		await assert.rejects(provider.fetchBudget("sk-openai-test"));

		const { backoffUntil } = JSON.parse(writeFileSyncStub.firstCall.args[1] as string) as { backoffUntil: string };
		const wait = new Date(backoffUntil).getTime() - Date.now();
		assert.ok(wait > 4 * 60_000 && wait < 5 * 60_000 - 10_000, String(wait));
	});

	test("tells accounts apart, but not the tokens of one account", async () => {
		getExtensionStub.withArgs(EXTENSION_ID).returns(fakeExtension());
		const account = async (sub: string, account_id: string, signature: string) => {
			const claims = Buffer.from(JSON.stringify({ sub })).toString("base64url");
			const tokens = { access_token: `eyJ.${claims}.${signature}`, account_id };
			readFileSyncStub.returns(JSON.stringify({ auth_mode: "chatgpt", tokens }));

			return (await provider.getStatus()).accountKey;
		};

		const first = await account("me", "work", "1");
		assert.ok(first);
		assert.strictEqual(await account("me", "work", "2"), first);
		assert.notStrictEqual(await account("me", "home", "1"), first);
		assert.notStrictEqual(await account("you", "work", "1"), first);
	});

	test("fetches each day once and counts today's usage in full for the 7-day window", async () => {
		const today = new Date().toISOString().slice(0, 10);
		fetchStub.callsFake(async (input: unknown) => {
			const url = String(input);
			// 1M input tokens today = $5
			return fakeResponse(url.includes(today) ? { data: [{ n_context_tokens_total: 1_000_000 }] } : { data: [] });
		});

		const budget = await provider.fetchBudget("sk-openai-test");

		const urls = fetchStub.getCalls().map((call) => String(call.args[0]));
		assert.strictEqual(new Set(urls).size, urls.length, urls.join("\n"));
		assert.ok(Math.abs(budget.oneWeek!.used - 5) < 0.001, String(budget.oneWeek!.used));
	});

	test("fetches daily usage concurrently in bounded batches and stops on access denial", async () => {
		let inFlight = 0;
		let maxInFlight = 0;

		fetchStub.callsFake(async () => {
			inFlight++;
			maxInFlight = Math.max(maxInFlight, inFlight);
			await new Promise((resolve) => setImmediate(resolve));
			inFlight--;
			return fakeResponse({ data: [] });
		});

		await provider.fetchBudget("sk-openai-concurrent");
		assert.ok(maxInFlight > 1 && maxInFlight <= 4, `expected 2..4 concurrent fetches, saw ${maxInFlight}`);

		fetchStub.resetHistory();
		fetchStub.callsFake(async () => new Response("forbidden", { status: 403 }));

		const denied = await provider.fetchBudget("sk-openai-denied");
		assert.strictEqual(denied.oneWeek, null);
		assert.strictEqual(fetchStub.callCount, 4, "stops after the first batch hits 403");
	});

	test("returns cached budget without hitting the network when cache is fresh", async () => {
		const token = "sk-openai-test";
		const key = tokenKey(token);
		const cacheEntry = {
			fetchedAt: new Date().toISOString(),
			budget: {
				fiveHour: { used: 1.5, limit: 20, unit: "usd" },
				oneWeek: { used: 5, limit: 100, unit: "usd" },
			},
		};
		readFileSyncStub.withArgs(cachePath(key), "utf8").returns(JSON.stringify(cacheEntry));

		const budget = await provider.fetchBudget(token);

		assert.strictEqual(budget.fiveHour!.used, 1.5);
		assert.strictEqual(budget.oneWeek!.used, 5);
		assert.strictEqual(fetchStub.callCount, 0);
	});

	test("fetches fresh data and writes cache when cache is stale", async () => {
		const token = "sk-openai-test";
		const key = tokenKey(token);
		const staleTime = new Date(Date.now() - CACHE_TTL_MS - 1000).toISOString();
		const cacheEntry = {
			fetchedAt: staleTime,
			budget: {
				fiveHour: { used: 1, limit: 20, unit: "usd" },
				oneWeek: null,
			},
		};
		readFileSyncStub.withArgs(cachePath(key), "utf8").returns(JSON.stringify(cacheEntry));
		fetchStub.callsFake(async () => fakeResponse({ data: [] }));

		const budget = await provider.fetchBudget(token);

		assert.strictEqual(budget.fiveHour!.used, 0);
		assert.strictEqual(budget.fiveHour!.limit, null);
		assert.strictEqual(budget.oneWeek!.limit, null);
		assert.ok(mkdirSyncStub.calledOnce, "should ensure cache directory exists");
		assert.ok(writeFileSyncStub.calledOnce, "should write updated cache");
	});
});

// ---------------------------------------------------------------------------
// collectDays unit tests
// ---------------------------------------------------------------------------

suite("collectDays", () => {
	test("returns a single day when start and end are in the same UTC day", () => {
		const start = new Date("2024-01-15T10:00:00Z");
		const end = new Date("2024-01-15T14:00:00Z");
		assert.deepStrictEqual(collectDays(start, end), ["2024-01-15"]);
	});

	test("returns consecutive days spanning a week", () => {
		const start = new Date("2024-01-10T00:00:00Z");
		const end = new Date("2024-01-16T23:59:59Z");
		const days = collectDays(start, end);
		assert.strictEqual(days.length, 7);
		assert.strictEqual(days[0], "2024-01-10");
		assert.strictEqual(days[6], "2024-01-16");
	});
});

// ---------------------------------------------------------------------------
// extractOpenAICost unit tests
// ---------------------------------------------------------------------------

suite("extractOpenAICost", () => {
	test("returns 0 for empty data array", () => {
		const result = extractOpenAICost(
			{ data: [] },
			"2024-01-15",
			new Date("2024-01-15T00:00:00Z"),
			new Date("2024-01-15T23:59:59Z"),
		);
		assert.strictEqual(result, 0);
	});

	test("calculates cost from token counts for a full day", () => {
		const result = extractOpenAICost(
			{ data: [{ n_context_tokens_total: 1000, n_generated_tokens_total: 500 }] },
			"2024-01-15",
			new Date("2024-01-15T00:00:00Z"),
			new Date("2024-01-15T23:59:59Z"),
		);
		assert.ok(result > 0, "cost should be positive");
		assert.ok(result < 0.02, "cost should be small for this token count");
	});

	test("pro-rates cost for a partial day (first 5 hours)", () => {
		const fullDayCost = extractOpenAICost(
			{ data: [{ n_context_tokens_total: 1_000_000, n_generated_tokens_total: 0 }] },
			"2024-01-15",
			new Date("2024-01-15T00:00:00Z"),
			new Date("2024-01-15T23:59:59Z"),
		);
		const fiveHourCost = extractOpenAICost(
			{ data: [{ n_context_tokens_total: 1_000_000, n_generated_tokens_total: 0 }] },
			"2024-01-15",
			new Date("2024-01-15T00:00:00Z"),
			new Date("2024-01-15T05:00:00Z"),
		);
		const ratio = fiveHourCost / fullDayCost;
		assert.ok(ratio > 0.19 && ratio < 0.22, `expected ratio ~5/24 (0.208), got ${ratio}`);
	});

	test("pro-rates a day in progress over its elapsed part", () => {
		// 10:00, so the last 5 hours are half of the day so far.
		const now = new Date("2024-01-15T10:00:00Z");
		const cost = extractOpenAICost(
			{ data: [{ n_context_tokens_total: 1_000_000 }] },
			"2024-01-15",
			new Date("2024-01-15T05:00:00Z"),
			now,
			now,
		);
		assert.ok(Math.abs(cost - 2.5) < 0.001, String(cost));
	});

	test("aggregates cost across multiple entries", () => {
		const twoEntries = extractOpenAICost(
			{ data: [{ n_context_tokens_total: 500, n_generated_tokens_total: 250 }, { n_context_tokens_total: 500, n_generated_tokens_total: 250 }] },
			"2024-01-15",
			new Date("2024-01-15T00:00:00Z"),
			new Date("2024-01-15T23:59:59Z"),
		);
		const oneEntry = extractOpenAICost(
			{ data: [{ n_context_tokens_total: 1000, n_generated_tokens_total: 500 }] },
			"2024-01-15",
			new Date("2024-01-15T00:00:00Z"),
			new Date("2024-01-15T23:59:59Z"),
		);
		assert.ok(Math.abs(twoEntries - oneEntry) < 0.0001, "two half-entries should equal one full entry");
	});
});

// ---------------------------------------------------------------------------
// parseCodexRateLimitsFromRollout unit tests
// ---------------------------------------------------------------------------

suite("parseCodexRateLimitsFromRollout", () => {
	test("extracts 5h and 7d percentage windows from a fresh token_count event", () => {
		// Use a snapshot from 1 hour ago so both windows are still within their periods.
		const snapshotTime = new Date(Date.now() - 60 * 60 * 1000);
		const raw = [
			JSON.stringify({
				type: "event_msg",
				timestamp: snapshotTime.toISOString(),
				payload: {
					type: "token_count",
					rate_limits: {
						primary: { used_percent: 3, window_minutes: 300 },
						secondary: { used_percent: 13, window_minutes: 10080 },
					},
				},
			}),
		].join("\n");

		const budget = parseCodexRateLimitsFromRollout(raw);
		assert.ok(budget !== null);
		assert.ok(budget!.fiveHour !== null, "fiveHour should be present for fresh snapshot");
		assert.ok(budget!.oneWeek !== null, "oneWeek should be present for fresh snapshot");
		assert.strictEqual(budget!.fiveHour!.used, 3);
		assert.strictEqual(budget!.fiveHour!.limit, 100);
		assert.strictEqual(budget!.fiveHour!.unit, "percent");
		const expectedFiveHourReset = new Date(snapshotTime.getTime() + 300 * 60_000);
		assert.ok(Math.abs(budget!.fiveHour!.resetsAt!.getTime() - expectedFiveHourReset.getTime()) < 1000);
		assert.strictEqual(budget!.oneWeek!.used, 13);
		assert.strictEqual(budget!.oneWeek!.limit, 100);
		assert.strictEqual(budget!.oneWeek!.unit, "percent");
		const expectedOneWeekReset = new Date(snapshotTime.getTime() + 10080 * 60_000);
		assert.ok(Math.abs(budget!.oneWeek!.resetsAt!.getTime() - expectedOneWeekReset.getTime()) < 1000);
	});

	test("returns null for 5h window when snapshot is older than half the window duration", () => {
		// Snapshot from 3 hours ago – older than half of 5 hours (2.5h threshold).
		const snapshotTime = new Date(Date.now() - 3 * 60 * 60 * 1000);
		const raw = JSON.stringify({
			type: "event_msg",
			timestamp: snapshotTime.toISOString(),
			payload: {
				type: "token_count",
				rate_limits: {
					primary: { used_percent: 80, window_minutes: 300 },
				},
			},
		});

		const budget = parseCodexRateLimitsFromRollout(raw);
		assert.ok(budget !== null);
		// More than half the 5-hour window has elapsed – stale data must not be shown.
		assert.strictEqual(budget!.fiveHour, null, "fiveHour should be null for snapshot older than half the window");
	});

	test("returns null for 7d window when snapshot is older than half the window duration", () => {
		// Snapshot from 6 days ago – older than half of 7 days (3.5d threshold).
		const snapshotTime = new Date(Date.now() - 6 * 24 * 60 * 60 * 1000);
		const raw = JSON.stringify({
			type: "event_msg",
			timestamp: snapshotTime.toISOString(),
			payload: {
				type: "token_count",
				rate_limits: {
					primary: { used_percent: 5, window_minutes: 300 },
					secondary: { used_percent: 90, window_minutes: 10080 },
				},
			},
		});

		const budget = parseCodexRateLimitsFromRollout(raw);
		assert.ok(budget !== null);
		assert.strictEqual(budget!.fiveHour, null, "fiveHour should be null (6d > 2.5h threshold)");
		assert.strictEqual(budget!.oneWeek, null, "oneWeek should be null (6d > 3.5d threshold)");
	});

	test("returns null for rollout data without rate limit snapshots", () => {
		const raw = "{\"type\":\"event_msg\",\"payload\":{\"type\":\"token_count\"}}\n";
		const budget = parseCodexRateLimitsFromRollout(raw);
		assert.strictEqual(budget, null);
	});

	test("uses fallback timestamp when rollout event has no timestamp", () => {
		// Use a recent fallback so the window is still active.
		const fallback = new Date(Date.now() - 30 * 60 * 1000); // 30 minutes ago
		const raw = "{\"type\":\"event_msg\",\"payload\":{\"type\":\"token_count\",\"rate_limits\":{\"primary\":{\"used_percent\":20,\"window_minutes\":300}}}}\n";

		const budget = parseCodexRateLimitsFromRollout(raw, fallback);

		assert.ok(budget!.fiveHour !== null, "fiveHour should be present for recent fallback");
		const expectedReset = new Date(fallback.getTime() + 300 * 60_000);
		assert.ok(Math.abs(budget!.fiveHour!.resetsAt!.getTime() - expectedReset.getTime()) < 1000);
	});

	test("does not label one window, or a monthly one, as both 5h and 7d", () => {
		const weekly = parseCodexRateLimitsFromRollout(rollout({ primary: { used_percent: 9, window_minutes: 10080 }, secondary: null }));
		assert.strictEqual(weekly!.fiveHour, null);
		assert.strictEqual(weekly!.oneWeek!.used, 9);

		const monthly = parseCodexRateLimitsFromRollout(rollout({ primary: { used_percent: 9, window_minutes: 43200 } }));
		assert.strictEqual(monthly!.fiveHour, null);
		assert.strictEqual(monthly!.oneWeek, null);
	});

	test("goes by resets_at rather than snapshot age when it is known", () => {
		const inSeconds = (minutes: number) => Math.floor(Date.now() / 1000) + minutes * 60;
		const parse = (ageMinutes: number, resets_at: number) => parseCodexRateLimitsFromRollout(
			rollout({ primary: { used_percent: 80, window_minutes: 300, resets_at } }, ageMinutes),
		)!.fiveHour;

		assert.strictEqual(parse(240, inSeconds(30))!.used, 80, "old, but its window is still running");
		assert.strictEqual(parse(60, inSeconds(-10)), null, "recent, but its window has reset");
	});

	test("prefers the general limit over a newer model-specific one", () => {
		const general = rollout({ limit_id: "codex", primary: { used_percent: 30, window_minutes: 300 } });
		const specific = rollout({ limit_id: "codex_other", primary: { used_percent: 1, window_minutes: 300 } });

		assert.strictEqual(parseCodexRateLimitsFromRollout(`${general}\n${specific}`)!.fiveHour!.used, 30);
		assert.strictEqual(parseCodexRateLimitsFromRollout(specific)!.fiveHour!.used, 1);
	});

	test("prefers the rollout resets_at timestamp when present", () => {
		const snapshotTime = new Date(Date.now() - 60 * 60 * 1000);
		const explicitReset = Math.floor((Date.now() + 42 * 60 * 1000) / 1000);
		const raw = JSON.stringify({
			type: "event_msg",
			timestamp: snapshotTime.toISOString(),
			payload: {
				type: "token_count",
				rate_limits: {
					primary: { used_percent: 20, window_minutes: 300, resets_at: explicitReset },
				},
			},
		});

		const budget = parseCodexRateLimitsFromRollout(raw);

		assert.ok(budget?.fiveHour?.resetsAt);
		assert.strictEqual(
			budget!.fiveHour!.resetsAt!.getTime(),
			explicitReset * 1000,
		);
	});
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function rollout(rateLimits: object, ageMinutes = 1): string {
	return JSON.stringify({
		type: "event_msg",
		timestamp: new Date(Date.now() - ageMinutes * 60_000).toISOString(),
		payload: { type: "token_count", rate_limits: rateLimits },
	});
}

function fakeExtension(): Partial<vscode.Extension<unknown>> {
	return { exports: {} };
}

function fakeResponse(body: unknown, status = 200): Response {
	return {
		ok: status >= 200 && status < 300,
		status,
		text: async () => JSON.stringify(body),
		json: async () => body,
	} as unknown as Response;
}
