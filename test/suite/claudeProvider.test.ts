import * as assert from "assert";
import * as crypto from "crypto";
import * as vscode from "vscode";
import * as os from "os";
import * as path from "path";
import * as sinon from "sinon";
import { stubForSource } from "./stubs";
import childProcess = require("child_process");
import fs = require("fs");
import refresher = require("../../src/claudeTokenRefresher");
import {
	ClaudeProvider,
	EXPIRED_TOKEN_MESSAGE,
	REJECTED_TOKEN_MESSAGE,
	claudeKeychainService,
	estimateClaudeUsageFromJsonl,
	extractCredential,
	extractToken,
	isExpired,
} from "../../src/providers/claudeProvider";
import { MAX_FETCH_DURATION_MS, RateLimitError } from "../../src/fetchWithRetry";
import { tokenKey, CACHE_TTL_MS, cachePath } from "../../src/sharedCache";
import { PROVIDER_TIMEOUT_MS } from "../../src/types";

const EXTENSION_ID = "anthropic.claude-code";

suite("ClaudeProvider", () => {
	let provider: ClaudeProvider;
	let getExtensionStub: sinon.SinonStub;
	let readFileSyncStub: sinon.SinonStub;
	let readdirAsyncStub: sinon.SinonStub;
	let statAsyncStub: sinon.SinonStub;
	let readFileAsyncStub: sinon.SinonStub;
	let fetchStub: sinon.SinonStub;
	let writeFileSyncStub: sinon.SinonStub;
	let refreshStub: sinon.SinonStub;
	let findCliStub: sinon.SinonStub;
	/** Keychain entries by service; an Error is how `security` fails. Others do not exist. */
	let keychain: Record<string, string | Error>;

	setup(() => {
		provider = new ClaudeProvider();
		getExtensionStub = sinon.stub(vscode.extensions, "getExtension");
		sinon.stub(process, "platform").value("darwin");
		keychain = {};
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		(stubForSource(childProcess, "execFile") as any).callsFake(
			(_cmd: string, args: string[], _opts: unknown, cb: (err: Error | null, stdout: string)=> void) => {
				const entry = keychain[args[args.indexOf("-s") + 1]] ?? securityFailure(44);

				if (typeof entry === "string") cb(null, `${entry}\n`);
				else cb(entry, "");
				return { unref: () => {}, kill: () => {} };
			},
		);
		readFileSyncStub = stubForSource(fs, "readFileSync");
		readdirAsyncStub = stubForSource(fs.promises, "readdir").rejects(new Error("ENOENT"));
		statAsyncStub = stubForSource(fs.promises, "stat").resolves({ mtimeMs: Date.now() });
		readFileAsyncStub = stubForSource(fs.promises, "readFile").rejects(new Error("ENOENT"));
		writeFileSyncStub = stubForSource(fs, "writeFileSync");
		stubForSource(fs, "renameSync");
		stubForSource(fs, "mkdirSync");
		fetchStub = stubForSource(global, "fetch" as keyof typeof global);
		refreshStub = sinon.stub(refresher, "refreshClaudeToken").resolves(false);
		findCliStub = sinon.stub(refresher, "findClaudeCli").returns("/fake/claude");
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
		assert.strictEqual(status.authenticated, false);
	});

	// -------------------------------------------------------------------------
	// getStatus – authentication
	// -------------------------------------------------------------------------

	test("returns not-authenticated when no credentials are found", async () => {
		getExtensionStub.withArgs(EXTENSION_ID).returns(fakeExtension());
		readFileSyncStub.throws(new Error("ENOENT"));

		const status = await provider.getStatus();
		assert.strictEqual(status.available, true);
		assert.strictEqual(status.authenticated, false);
		assert.strictEqual(status.budget, null);
	});

	test("reads OAuth token from credentials file and shows authenticated", async () => {
		getExtensionStub.withArgs(EXTENSION_ID).returns(fakeExtension());
		readFileSyncStub.returns(JSON.stringify({ claudeAiOauth: { accessToken: "sk-ant-oat01-test" } }));
		fetchStub.resolves(fakeResponse({ five_hour: { utilization: 50 }, seven_day: { utilization: 30 } }));

		const status = await provider.getStatus();
		assert.strictEqual(status.available, true);
		assert.strictEqual(status.authenticated, true);
	});

	test("falls back to credential file when the keychain has no entry", async () => {
		getExtensionStub.withArgs(EXTENSION_ID).returns(fakeExtension());
		readFileSyncStub.returns(JSON.stringify({ claudeAiOauth: { accessToken: "sk-ant-oat01-file" } }));
		fetchStub.resolves(fakeResponse({ five_hour: { utilization: 20 }, seven_day: { utilization: 10 } }));

		const status = await provider.getStatus();
		assert.strictEqual(status.authenticated, true);
	});

	test("returns error state when API call fails", async () => {
		getExtensionStub.withArgs(EXTENSION_ID).returns(fakeExtension());
		readFileSyncStub.returns(JSON.stringify({ claudeAiOauth: { accessToken: "sk-ant-oat01-test" } }));
		fetchStub.rejects(new Error("Server error"));

		const status = await provider.getStatus();
		assert.strictEqual(status.authenticated, true);
		assert.ok(status.error !== null, "should have error");
	});

	test("surfaces rate-limit error with message when API is rate-limited", async () => {
		getExtensionStub.withArgs(EXTENSION_ID).returns(fakeExtension());
		readFileSyncStub.returns(JSON.stringify({ claudeAiOauth: { accessToken: "sk-ant-oat01-test" } }));
		const retryAfter = new Date(Date.now() + 60_000);
		fetchStub.rejects(new RateLimitError(retryAfter));

		const status = await provider.getStatus();
		assert.strictEqual(status.available, true);
		assert.strictEqual(status.authenticated, true);
		assert.strictEqual(status.budget, null);
		assert.ok(status.error !== null, "should have error");
		assert.ok(status.error!.toLowerCase().includes("rate limit"), "error should mention rate limit");
	});

	test("surfaces rate-limit error without retry time when no Retry-After header", async () => {
		getExtensionStub.withArgs(EXTENSION_ID).returns(fakeExtension());
		readFileSyncStub.returns(JSON.stringify({ claudeAiOauth: { accessToken: "sk-ant-oat01-test" } }));
		fetchStub.rejects(new RateLimitError(null));

		const status = await provider.getStatus();
		assert.ok(status.error !== null, "should have error");
		assert.ok(status.error!.toLowerCase().includes("rate limit"), "error should mention rate limit");
	});

	// -------------------------------------------------------------------------
	// fetchBudget – usage extraction
	// -------------------------------------------------------------------------

	test("uses Claude OAuth usage endpoint for 5h/7d utilization percentages", async () => {
		fetchStub.onFirstCall().resolves(
			fakeResponse({
				five_hour: { utilization: 94, resets_at: "2026-02-22T23:00:00.000Z" },
				seven_day: { utilization: 67 },
			}),
		);

		const budget = await provider.fetchBudget("sk-ant-oat01-test");
		assert.ok(budget.fiveHour !== null);
		assert.ok(budget.oneWeek !== null);
		assert.strictEqual(budget.fiveHour!.unit, "percent");
		assert.strictEqual(budget.oneWeek!.unit, "percent");
		assert.strictEqual(budget.fiveHour!.used, 94);
		assert.strictEqual(budget.fiveHour!.limit, 100);
		assert.strictEqual(budget.oneWeek!.used, 67);
		assert.strictEqual(fetchStub.callCount, 1);
		assert.deepStrictEqual(budget.fiveHour!.resetsAt, new Date("2026-02-22T23:00:00.000Z"));
		assert.strictEqual(budget.oneWeek!.resetsAt, undefined);
	});

	test("reads the monthly spend of an Enterprise account without 5h/7d windows", async () => {
		fetchStub.resolves(fakeResponse({
			five_hour: null,
			seven_day: null,
			extra_usage: { is_enabled: true, monthly_limit: 50000, used_credits: 12345, utilization: 24.69 },
		}));

		const budget = await provider.fetchBudget("sk-ant-oat01-test");
		assert.strictEqual(budget.fiveHour, null);
		assert.strictEqual(budget.oneWeek, null);
		assert.deepStrictEqual(budget.monthlySpend, { used: 123.45, limit: 500, currency: "USD" });
	});

	const spendCases: Array<[string, unknown, unknown]> = [
		["no limit", { is_enabled: true, monthly_limit: null, used_credits: 250 }, { used: 2.5, limit: null, currency: "USD" }],
		["currency without cents", { is_enabled: true, monthly_limit: 9000, used_credits: 300, currency: "jpy" }, { used: 300, limit: 9000, currency: "JPY" }],
		["credits", { is_enabled: true, monthly_limit: 1000, used_credits: 500, shows_credits: true }, { used: 5, limit: 10, currency: "credits" }],
		["turned off by reaching the limit", { is_enabled: false, monthly_limit: 1000, used_credits: 1000, disabled_reason: "org_spend_cap_reached" }, { used: 10, limit: 10, currency: "USD" }],
		["turned off", { is_enabled: false, monthly_limit: null, used_credits: null }, undefined],
		["turned off with earlier spend", { is_enabled: false, monthly_limit: 1000, used_credits: 200 }, undefined],
		["null", null, undefined],
	];

	for (const [name, extra, expected] of spendCases) {
		test(`monthly spend: ${name}`, async () => {
			fetchStub.resolves(fakeResponse({ five_hour: { utilization: 1 }, extra_usage: extra }));

			assert.deepStrictEqual((await provider.fetchBudget("sk-ant-oat01-test")).monthlySpend, expected);
		});
	}

	test("treats utilization of 1 as 1% not 100% (regression: normalization bug)", async () => {
		fetchStub.resolves(fakeResponse({
			five_hour: { utilization: 1 },
			seven_day: { utilization: 8 },
		}));

		const budget = await provider.fetchBudget("sk-ant-oat01-test");
		assert.ok(budget.fiveHour !== null);
		assert.strictEqual(budget.fiveHour!.used, 1);
		assert.strictEqual(budget.fiveHour!.unit, "percent");
		assert.strictEqual(budget.oneWeek!.used, 8);
	});

	test("treats utilization of 0 as 0% usage", async () => {
		fetchStub.resolves(fakeResponse({
			five_hour: { utilization: 0 },
			seven_day: { utilization: 0 },
		}));

		const budget = await provider.fetchBudget("sk-ant-oat01-test");
		assert.ok(budget.fiveHour !== null);
		assert.strictEqual(budget.fiveHour!.used, 0);
		assert.strictEqual(budget.fiveHour!.unit, "percent");
	});

	test("returns null period when utilization is null", async () => {
		fetchStub.resolves(fakeResponse({
			five_hour: { utilization: null },
			seven_day: { utilization: 42 },
		}));

		const budget = await provider.fetchBudget("sk-ant-oat01-test");
		assert.strictEqual(budget.fiveHour, null);
		assert.ok(budget.oneWeek !== null);
		assert.strictEqual(budget.oneWeek!.used, 42);
	});

	test("returns null periods (no error) when OAuth response has null utilization in both windows", async () => {
		getExtensionStub.withArgs(EXTENSION_ID).returns(fakeExtension());
		readFileSyncStub.returns(JSON.stringify({ claudeAiOauth: { accessToken: "sk-ant-oat01-test" } }));
		fetchStub.resolves(fakeResponse({ five_hour: { utilization: null }, seven_day: { utilization: null } }));

		const status = await provider.getStatus();
		assert.strictEqual(status.authenticated, true);
		assert.strictEqual(status.error, null, "null utilization should not surface as an error");
		assert.ok(status.budget !== null);
		assert.strictEqual(status.budget!.fiveHour, null);
		assert.strictEqual(status.budget!.oneWeek, null);
	});

	test("returns null periods (no error) when OAuth response is in an unexpected format", async () => {
		getExtensionStub.withArgs(EXTENSION_ID).returns(fakeExtension());
		readFileSyncStub.returns(JSON.stringify({ claudeAiOauth: { accessToken: "sk-ant-oat01-test" } }));
		fetchStub.resolves(fakeResponse({ data: [] }));

		const status = await provider.getStatus();
		assert.strictEqual(status.authenticated, true);
		assert.strictEqual(status.error, null, "unrecognised response format should not surface as an error");
		assert.ok(status.budget !== null);
		assert.strictEqual(status.budget!.fiveHour, null);
		assert.strictEqual(status.budget!.oneWeek, null);
	});

	test("estimates API-key costs from local Claude project JSONL, without any request", async () => {
		readdirAsyncStub.resolves([fakeDirent("session.jsonl", false)]);
		readFileAsyncStub.resolves(
			[
				JSON.stringify({
					timestamp: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
					message: {
						role: "assistant",
						usage: { input_tokens: 100_000, output_tokens: 20_000 },
					},
				}),
				JSON.stringify({
					timestamp: new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString(),
					message: {
						role: "assistant",
						usage: { input_tokens: 150_000, output_tokens: 10_000 },
					},
				}),
			].join("\n"),
		);

		const budget = await provider.fetchBudget("sk-ant-api03-test");
		assert.ok(budget.fiveHour !== null);
		assert.ok(budget.oneWeek !== null);
		assert.strictEqual(budget.fiveHour!.unit, "usd");
		assert.strictEqual(budget.oneWeek!.unit, "usd");
		assert.ok(Math.abs(budget.fiveHour!.used - 0.6) < 0.0001);
		assert.ok(Math.abs(budget.oneWeek!.used - 1.2) < 0.0001);
		assert.strictEqual(fetchStub.callCount, 0);
	});

	test("skips session files last written before the 7-day window", async () => {
		readdirAsyncStub.resolves([fakeDirent("old.jsonl", false)]);
		statAsyncStub.resolves({ mtimeMs: Date.now() - 8 * 24 * 60 * 60 * 1000 });

		const budget = await provider.fetchBudget("sk-ant-api03-test");

		assert.strictEqual(budget.oneWeek, null);
		assert.ok(!readFileAsyncStub.getCalls().some((call) => String(call.args[0]).endsWith("old.jsonl")));
	});

	test("reports a rejected OAuth token instead of showing no usage", async () => {
		getExtensionStub.withArgs(EXTENSION_ID).returns(fakeExtension());
		readFileSyncStub.returns(JSON.stringify({ claudeAiOauth: { accessToken: "sk-ant-oat01-revoked" } }));
		fetchStub.resolves(fakeResponse({}, 401));

		const status = await provider.getStatus();

		assert.strictEqual(status.error, REJECTED_TOKEN_MESSAGE);
		assert.strictEqual(writeFileSyncStub.callCount, 0, "a failure is not cached as empty usage");
	});

	test("attempts token renewal once on HTTP 401 and retries when a new token is stored", async () => {
		getExtensionStub.withArgs(EXTENSION_ID).returns({ ...fakeExtension(), extensionPath: "/ext" });
		let creds = { claudeAiOauth: { accessToken: "sk-ant-oat01-stale" } };
		serveCredentials(() => creds);
		refreshStub.callsFake(async (_cli: string, isRenewed: ()=> Promise<boolean>) => {
			creds = { claudeAiOauth: { accessToken: "sk-ant-oat01-fresh" } };
			return isRenewed();
		});
		fetchStub.onFirstCall().resolves(new Response("unauthorized", { status: 401 }));
		fetchStub.onSecondCall().resolves(fakeResponse({ five_hour: { utilization: 18 }, seven_day: { utilization: 40 } }));

		const status = await provider.getStatus();

		assert.strictEqual(refreshStub.callCount, 1);
		assert.strictEqual(status.error, null);
		assert.strictEqual(status.budget?.fiveHour?.used, 18);
		assert.strictEqual(fetchStub.callCount, 2);
	});

	test("cancels unused error bodies and formats HTTP-date Retry-After without appending 's'", async () => {
		const forbidden = new Response("forbidden", { status: 403 });
		fetchStub.onFirstCall().resolves(forbidden);
		const empty = await provider.fetchBudget("sk-ant-oat01-forbidden");
		assert.strictEqual(empty.fiveHour, null);
		assert.ok(forbidden.bodyUsed, "403 body should be cancelled");

		const dateHeader = "Wed, 21 Oct 2026 07:28:00 GMT";
		const unavailable = new Response("unavailable", { status: 503, headers: { "Retry-After": dateHeader } });
		fetchStub.onSecondCall().resolves(unavailable);
		await assert.rejects(
			provider.fetchBudget("sk-ant-oat01-503"),
			new RegExp(`HTTP 503 \\(Retry-After: ${dateHeader}\\)$`),
		);
		assert.ok(unavailable.bodyUsed, "503 body should be cancelled");
	});

	test("preserves last-known cached budget when expired token renewal fails, and reports signed-out if credentials disappear", async () => {
		const token = "sk-ant-oat01-expired";
		getExtensionStub.withArgs(EXTENSION_ID).returns(fakeExtension());
		let creds: unknown = { claudeAiOauth: { accessToken: token, expiresAt: Date.now() - 1_000 } };
		readFileSyncStub.callsFake((file: fs.PathOrFileDescriptor) => {
			if (String(file) === cachePath(tokenKey(token))) {
				return JSON.stringify({
					fetchedAt: new Date(Date.now() - 10 * 60_000).toISOString(),
					budget: { fiveHour: { used: 33, limit: 100, unit: "percent" }, oneWeek: null },
				});
			}
			if (String(file).endsWith(".credentials.json") && creds) return JSON.stringify(creds);
			throw new Error("ENOENT");
		});
		refreshStub.resolves(false);

		const failed = await provider.getStatus();
		assert.strictEqual(failed.error, EXPIRED_TOKEN_MESSAGE);
		assert.strictEqual(failed.budget?.fiveHour?.used, 33);

		const expired = creds;
		refreshStub.callsFake(async (_cli: string, isRenewed: ()=> Promise<boolean>) => {
			creds = { claudeAiOauth: { accessToken: "sk-ant-oat01-new", expiresAt: Date.now() + 3_600_000 } };
			return isRenewed();
		});
		fetchStub.rejects(new Error("offline"));
		const renewedOffline = await provider.getStatus();
		assert.strictEqual(renewedOffline.error, "offline");
		assert.strictEqual(renewedOffline.budget?.fiveHour?.used, 33, "usage cached for the previous token");
		creds = expired;

		refreshStub.callsFake(async (_cli: string, isRenewed: ()=> Promise<boolean>) => {
			creds = undefined;
			return isRenewed();
		});
		const signedOut = await provider.getStatus();
		assert.strictEqual(signedOut.authenticated, false);
		assert.strictEqual(signedOut.error, null);
	});

	test("names the Keychain service the same for composed and decomposed config paths", () => {
		assert.strictEqual(claudeKeychainService(undefined, "/custom/cafe\u0301"), claudeKeychainService(undefined, "/custom/caf\u00e9"));
	});

	test("reads the credentials file from CLAUDE_CONFIG_DIR when set", async () => {
		const saved = process.env.CLAUDE_CONFIG_DIR;
		process.env.CLAUDE_CONFIG_DIR = path.join("/custom", "claude");

		try {
			readFileSyncStub.throws(new Error("ENOENT"));
			readFileSyncStub.withArgs(path.join("/custom", "claude", ".credentials.json"), "utf8")
				.returns(JSON.stringify({ apiKey: "sk-ant-api03-custom" }));

			assert.strictEqual(await provider.resolveToken(), "sk-ant-api03-custom");
		} finally {
			if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR;
			else process.env.CLAUDE_CONFIG_DIR = saved;
		}
	});

	// -------------------------------------------------------------------------
	// getStatus – expired OAuth token
	// -------------------------------------------------------------------------

	/** Serves `creds()` for the credentials file and nothing else (no cache file). */
	function serveCredentials(creds: ()=> unknown): void {
		readFileSyncStub.callsFake((file: fs.PathOrFileDescriptor) => {
			if (String(file).endsWith(".credentials.json")) return JSON.stringify(creds());
			throw new Error("ENOENT");
		});
	}

	test("renews an expired token through Claude Code, then uses the fresh one", async () => {
		getExtensionStub.withArgs(EXTENSION_ID).returns({ ...fakeExtension(), extensionPath: "/ext" });
		let creds = { claudeAiOauth: { accessToken: "sk-ant-oat01-old", expiresAt: Date.now() - 3_600_000 } };
		serveCredentials(() => creds);
		refreshStub.callsFake(async (_cli: string, isRenewed: ()=> Promise<boolean>) => {
			creds = { claudeAiOauth: { accessToken: "sk-ant-oat01-new", expiresAt: Date.now() + 8 * 3_600_000 } };
			return isRenewed();
		});
		fetchStub.resolves(fakeResponse({ five_hour: { utilization: 12 }, seven_day: { utilization: 29 } }));

		const status = await provider.getStatus();

		assert.ok(findCliStub.calledOnceWithExactly("/ext"), "looks inside the Claude Code extension");
		assert.ok(refreshStub.calledOnce && refreshStub.firstCall.args[0] === "/fake/claude");
		assert.strictEqual(status.error, null);
		assert.strictEqual(status.budget!.oneWeek!.used, 29);
		const auth = (fetchStub.firstCall.args[1] as RequestInit).headers as Record<string, string>;
		assert.strictEqual(auth.Authorization, "Bearer sk-ant-oat01-new", "never sends the expired token");
	});

	test("waits for the token that another window is renewing, but not forever", async () => {
		getExtensionStub.withArgs(EXTENSION_ID).returns(fakeExtension());
		let creds = { claudeAiOauth: { accessToken: "sk-ant-oat01-old", expiresAt: Date.now() - 1000 } };
		serveCredentials(() => creds);
		fetchStub.callsFake(async () => fakeResponse({ five_hour: { utilization: 12 }, seven_day: { utilization: 29 } }));
		const clock = sinon.useFakeTimers({ now: Date.now(), toFake: ["Date", "setTimeout", "clearTimeout"] });

		try {
			sinon.stub(refresher, "otherWindowRenewalDeadline").callsFake(() => Date.now() + 10_000);

			const givenUp = provider.getStatus();
			await clock.tickAsync(11_000);
			assert.strictEqual((await givenUp).error, EXPIRED_TOKEN_MESSAGE);
			assert.strictEqual(fetchStub.callCount, 0);

			const pending = provider.getStatus();
			await clock.tickAsync(2_500);
			creds = { claudeAiOauth: { accessToken: "sk-ant-oat01-new", expiresAt: Date.now() + 3_600_000 } };
			await clock.tickAsync(1_000);
			const status = await pending;
			assert.strictEqual(status.error, null);
			assert.strictEqual(status.budget!.oneWeek!.used, 29);
		} finally {
			clock.restore();
		}
	});

	test("says the sign-in expired (no API call, no rate-limit backoff) when renewal fails", async () => {
		getExtensionStub.withArgs(EXTENSION_ID).returns(fakeExtension());
		serveCredentials(() => ({ claudeAiOauth: { accessToken: "sk-ant-oat01-old", expiresAt: Date.now() - 1000 } }));
		refreshStub.resolves(false);

		const status = await provider.getStatus();

		assert.strictEqual(status.authenticated, true);
		assert.strictEqual(status.budget, null);
		assert.strictEqual(status.error, EXPIRED_TOKEN_MESSAGE);
		assert.ok(!status.error!.toLowerCase().includes("rate limit"));
		assert.strictEqual(fetchStub.callCount, 0, "the expired token is not sent");
		assert.strictEqual(writeFileSyncStub.callCount, 0, "no backoff is written");
	});

	test("says the sign-in expired when renewal answers but the token is still expired", async () => {
		getExtensionStub.withArgs(EXTENSION_ID).returns(fakeExtension());
		serveCredentials(() => ({ claudeAiOauth: { accessToken: "sk-ant-oat01-old", expiresAt: Date.now() - 1000 } }));
		refreshStub.resolves(true);

		const status = await provider.getStatus();

		assert.strictEqual(status.error, EXPIRED_TOKEN_MESSAGE);
		assert.strictEqual(fetchStub.callCount, 0);
	});

	test("does not try to renew a valid token, or one without a known expiry", async () => {
		getExtensionStub.withArgs(EXTENSION_ID).returns(fakeExtension());
		fetchStub.resolves(fakeResponse({ five_hour: { utilization: 1 }, seven_day: { utilization: 2 } }));

		serveCredentials(() => ({ claudeAiOauth: { accessToken: "sk-ant-oat01-a", expiresAt: Date.now() + 3_600_000 } }));
		assert.strictEqual((await provider.getStatus()).error, null);
		serveCredentials(() => ({ claudeAiOauth: { accessToken: "sk-ant-oat01-b" } }));
		assert.strictEqual((await provider.getStatus()).error, null);
		serveCredentials(() => ({ apiKey: "sk-ant-api03-c" }));
		await provider.getStatus();

		assert.strictEqual(refreshStub.callCount, 0);
	});

	test("stops looking once the new token is stored, and after two looks when the sign-in is gone", async () => {
		getExtensionStub.withArgs(EXTENSION_ID).returns(fakeExtension());
		const expired = { claudeAiOauth: { accessToken: "sk-ant-oat01-old", expiresAt: Date.now() - 1000 } };
		const looks: boolean[] = [];
		let creds: unknown = expired;
		serveCredentials(() => creds);
		refreshStub.callsFake(async (_cli: string, isRenewed: ()=> Promise<boolean>) => {
			looks.push(await isRenewed());
			creds = {};
			looks.push(await isRenewed(), await isRenewed());
			keychain["Claude Code-credentials"] = securityFailure(36);
			looks.push(await isRenewed());
			keychain = {};
			creds = { claudeAiOauth: { accessToken: "sk-ant-oat01-new", expiresAt: Date.now() + 3_600_000 } };
			looks.push(await isRenewed());
			return true;
		});
		fetchStub.resolves(fakeResponse({ five_hour: { utilization: 12 } }));

		const status = await provider.getStatus();

		assert.deepStrictEqual(looks, [false, false, true, false, true]);
		assert.strictEqual(status.budget?.fiveHour?.used, 12);
	});

	test("leaves time for the usage request, and does not wait long for a token that has not expired", async () => {
		getExtensionStub.withArgs(EXTENSION_ID).returns(fakeExtension());
		const clock = sinon.useFakeTimers({ now: Date.now(), toFake: ["Date"] });

		try {
			let expiresAt = Date.now() - 1000;
			serveCredentials(() => ({ claudeAiOauth: { accessToken: "sk-ant-oat01-old", expiresAt } }));
			await provider.getStatus();
			const forExpired = refreshStub.lastCall.args[2] as number;
			// A last look in the Keychain and the request still have to fit.
			assert.ok(forExpired >= 20_000 && forExpired + 5_000 + MAX_FETCH_DURATION_MS < PROVIDER_TIMEOUT_MS, String(forExpired));

			expiresAt = Date.now() + 3_600_000;
			fetchStub.callsFake(async () => fakeResponse({}, 401));
			assert.strictEqual((await provider.getStatus()).error, REJECTED_TOKEN_MESSAGE);
			assert.ok(refreshStub.lastCall.args[2] <= 10_000);
			assert.strictEqual(refreshStub.callCount, 2);

			fetchStub.callsFake(async () => {
				clock.tick(25_000);
				return fakeResponse({}, 401);
			});
			await provider.getStatus();
			assert.strictEqual(refreshStub.callCount, 2, "too late to start a renewal");
		} finally {
			clock.restore();
		}
	});

	// -------------------------------------------------------------------------
	// resolveCredential – API keys and Keychain failures
	// -------------------------------------------------------------------------

	test("finds an API key in the Keychain or in .claude.json, after any OAuth token, and never sends it", async () => {
		getExtensionStub.withArgs(EXTENSION_ID).returns(fakeExtension());
		const configFile = path.join(os.homedir(), ".claude.json");
		const files: Record<string, unknown> = { [configFile]: { primaryApiKey: "sk-ant-api03-file" } };
		readFileSyncStub.callsFake((file: string) => {
			if (!(file in files)) throw new Error("ENOENT");
			return JSON.stringify(files[file]);
		});

		assert.strictEqual(await provider.resolveToken(), "sk-ant-api03-file");
		keychain["Claude Code"] = "sk-ant-api03-keychain";
		assert.strictEqual(await provider.resolveToken(), "sk-ant-api03-keychain");

		const status = await provider.getStatus();
		assert.strictEqual(status.authenticated, true);
		assert.strictEqual(status.error, null);
		assert.strictEqual(fetchStub.callCount, 0);

		files[path.join(os.homedir(), ".claude", ".credentials.json")] = { claudeAiOauth: { accessToken: "sk-ant-oat01-x" } };
		assert.strictEqual(await provider.resolveToken(), "sk-ant-oat01-x");
	});

	test("looks for the API key of a custom CLAUDE_CONFIG_DIR", async () => {
		const dir = path.join("/custom", "claude");
		sinon.stub(process, "env").value({ ...process.env, CLAUDE_CONFIG_DIR: dir });
		readFileSyncStub.throws(new Error("ENOENT"));
		readFileSyncStub.withArgs(path.join(dir, ".claude.json"), "utf8")
			.returns(JSON.stringify({ primaryApiKey: "sk-ant-api03-file" }));
		keychain["Claude Code"] = "sk-ant-api03-other";

		assert.strictEqual(await provider.resolveToken(), "sk-ant-api03-file");
		keychain[claudeKeychainService("Claude Code", dir)] = "sk-ant-api03-keychain";
		assert.strictEqual(await provider.resolveToken(), "sk-ant-api03-keychain");
	});

	test("does not take an unreadable Keychain for signed out", async () => {
		getExtensionStub.withArgs(EXTENSION_ID).returns(fakeExtension());
		readFileSyncStub.throws(new Error("ENOENT"));

		keychain["Claude Code-credentials"] = Object.assign(new Error("Command failed: security -a name"), { killed: true });
		const slow = await provider.getStatus();
		assert.strictEqual(slow.authenticated, true);
		assert.match(slow.error!, /Keychain: it did not answer in time/);

		keychain["Claude Code-credentials"] = securityFailure(36);
		const locked = await provider.getStatus();
		assert.match(locked.error!, /Keychain: error 36/);
		assert.strictEqual(locked.accountKey, undefined, "so that the last known usage stays");

		readFileSyncStub.resetBehavior();
		serveCredentials(() => ({ claudeAiOauth: { accessToken: "sk-ant-oat01-file" } }));
		fetchStub.resolves(fakeResponse({ five_hour: { utilization: 3 } }));
		assert.strictEqual((await provider.getStatus()).budget?.fiveHour?.used, 3, "a token that still works");
	});

	/** What the files can still hold from before the sign-in that is in the Keychain. */
	const leftovers: Array<[string, string, unknown]> = [
		["API key", ".claude.json", { primaryApiKey: "sk-ant-api03-left" }],
		["expired token", ".credentials.json", { claudeAiOauth: { accessToken: "sk-ant-oat01-left", expiresAt: 1 } }],
		["API key as credentials", ".credentials.json", { apiKey: "sk-ant-api03-left" }],
	];

	for (const [name, file, contents] of leftovers) {
		const serveLeftover = () => readFileSyncStub.callsFake((requested: string) => {
			if (path.basename(requested) === file) return JSON.stringify(contents);
			throw new Error("ENOENT");
		});

		test(`reports an unreadable Keychain rather than using a leftover ${name}`, async () => {
			getExtensionStub.withArgs(EXTENSION_ID).returns(fakeExtension());
			serveLeftover();
			keychain["Claude Code-credentials"] = securityFailure(36);

			const status = await provider.getStatus();

			assert.match(status.error!, /Keychain: error 36/);
			assert.strictEqual(status.budget, null);
			assert.strictEqual(refreshStub.callCount, 0, "nothing to renew");
		});

		test(`does not take a leftover ${name} for the end of a renewal while the Keychain is unreadable`, async () => {
			getExtensionStub.withArgs(EXTENSION_ID).returns(fakeExtension());
			serveLeftover();
			const oauth = (accessToken: string, expiresAt: number) => JSON.stringify({ claudeAiOauth: { accessToken, expiresAt } });
			keychain["Claude Code-credentials"] = oauth("sk-ant-oat01-old", 1);
			const looks: boolean[] = [];
			refreshStub.callsFake(async (_cli: string, isRenewed: ()=> Promise<boolean>) => {
				keychain["Claude Code-credentials"] = securityFailure(36);
				looks.push(await isRenewed(), await isRenewed(), await isRenewed());
				keychain["Claude Code-credentials"] = oauth("sk-ant-oat01-new", Date.now() + 3_600_000);
				looks.push(await isRenewed());
				return true;
			});
			fetchStub.callsFake(async () => fakeResponse({ five_hour: { utilization: 12 } }));

			assert.strictEqual((await provider.getStatus()).budget?.fiveHour?.used, 12);
			assert.deepStrictEqual(looks, [false, false, false, true]);

			keychain["Claude Code-credentials"] = oauth("sk-ant-oat01-old", 1);
			refreshStub.callsFake(async (_cli: string, isRenewed: ()=> Promise<boolean>) => {
				keychain["Claude Code-credentials"] = securityFailure(36);
				return isRenewed();
			});
			assert.match((await provider.getStatus()).error!, /Keychain: error 36/, "still unreadable in the end");
		});
	}

	test("reports it when only the Keychain entry of the API key is unreadable", async () => {
		getExtensionStub.withArgs(EXTENSION_ID).returns(fakeExtension());
		readFileSyncStub.returns(JSON.stringify({ primaryApiKey: "sk-ant-api03-left" }));
		keychain["Claude Code"] = securityFailure(36);

		assert.match((await provider.getStatus()).error!, /Keychain: error 36/);
	});

	test("stores a backoff for a nonsensical Retry-After", async () => {
		fetchStub.resolves(new Response(null, { status: 429, headers: { "Retry-After": "99999999999999" } }));
		await assert.rejects(provider.fetchBudget("sk-ant-oat01-test"), RateLimitError);
		assert.ok(JSON.parse(writeFileSyncStub.firstCall.args[1] as string).backoffUntil);
	});

	// -------------------------------------------------------------------------
	// getStatus – accounts
	// -------------------------------------------------------------------------

	test("tells accounts apart, but not the tokens of one account", async () => {
		getExtensionStub.withArgs(EXTENSION_ID).returns(fakeExtension());
		let token = "sk-ant-oat01-a1";
		let expiresAt = Date.now() + 3_600_000;
		let accountUuid: string | undefined;
		readFileSyncStub.callsFake((file: string) => {
			if (file.endsWith(".credentials.json")) return JSON.stringify({ claudeAiOauth: { accessToken: token, expiresAt } });
			if (file.endsWith(".claude.json") && accountUuid) return JSON.stringify({ oauthAccount: { accountUuid } });
			throw new Error("ENOENT");
		});
		fetchStub.callsFake(async () => fakeResponse({ five_hour: { utilization: 3 } }));
		const account = async () => (await provider.getStatus()).accountKey;

		const first = await account();
		assert.ok(first && !first.includes("sk-ant"));
		expiresAt = Date.now() - 1000;
		refreshStub.callsFake(async (_cli: string, isRenewed: ()=> Promise<boolean>) => {
			token = "sk-ant-oat01-a2";
			expiresAt = Date.now() + 3_600_000;
			return isRenewed();
		});
		assert.strictEqual(await account(), first, "renewed here");
		token = "sk-ant-oat01-b1";
		assert.notStrictEqual(await account(), first, "another sign-in");

		accountUuid = "uuid-a";
		const known = await account();
		token = "sk-ant-oat01-b2";
		assert.strictEqual(await account(), known, "renewed by Claude Code");
		accountUuid = "uuid-b";
		fetchStub.rejects(new Error("offline"));
		const failed = await provider.getStatus();
		assert.ok(failed.error && failed.accountKey !== known);
	});

	// -------------------------------------------------------------------------
	// fetchBudget – failures
	// -------------------------------------------------------------------------

	test("explains answers that are not usage data", async () => {
		for (const body of ["<!DOCTYPE html><p>Sign in</p>", "null"]) {
			fetchStub.resolves(new Response(body));
			await assert.rejects(provider.fetchBudget("sk-ant-oat01-test"), /^Error: api\.anthropic\.com sent an unexpected answer/);
		}
		assert.strictEqual(writeFileSyncStub.callCount, 0);
	});

	test("asks again at the next poll after a rate limit without Retry-After", async () => {
		fetchStub.rejects(new RateLimitError(null));
		await assert.rejects(provider.fetchBudget("sk-ant-oat01-test"));

		const { backoffUntil } = JSON.parse(writeFileSyncStub.firstCall.args[1] as string) as { backoffUntil: string };
		const wait = new Date(backoffUntil).getTime() - Date.now();
		assert.ok(wait > 4 * 60_000 && wait < 5 * 60_000 - 10_000, String(wait));
	});

	// -------------------------------------------------------------------------
	// fetchBudget – shared cache
	// -------------------------------------------------------------------------

	test("returns cached budget without hitting the network when cache is fresh", async () => {
		const token = "sk-ant-oat01-test";
		const key = tokenKey(token);
		const cacheEntry = {
			fetchedAt: new Date().toISOString(),
			budget: {
				fiveHour: { used: 42, limit: 100, unit: "percent" },
				oneWeek: { used: 77, limit: 100, unit: "percent" },
			},
		};
		readFileSyncStub.withArgs(cachePath(key), "utf8").returns(JSON.stringify(cacheEntry));

		const budget = await provider.fetchBudget(token);

		assert.ok(budget.fiveHour !== null);
		assert.strictEqual(budget.fiveHour!.used, 42);
		assert.strictEqual(budget.oneWeek!.used, 77);
		assert.strictEqual(fetchStub.callCount, 0, "should not call the network");
	});

	test("returns the cached usage along with the error while rate-limited, as after a window reload", async () => {
		const token = "sk-ant-oat01-test";
		getExtensionStub.withArgs(EXTENSION_ID).returns(fakeExtension());
		readFileSyncStub.returns(JSON.stringify({ claudeAiOauth: { accessToken: token } }));
		const entry = (minutesAgo: number) => JSON.stringify({
			fetchedAt: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
			budget: { fiveHour: { used: 42, limit: 100, unit: "percent" }, oneWeek: null },
			backoffUntil: new Date(Date.now() + 60_000).toISOString(),
		});

		readFileSyncStub.withArgs(cachePath(tokenKey(token)), "utf8").returns(entry(20));
		const status = await provider.getStatus();
		assert.ok(status.error!.includes("rate limit"));
		assert.strictEqual(status.budget!.fiveHour!.used, 42);

		readFileSyncStub.withArgs(cachePath(tokenKey(token)), "utf8").returns(entry(61));
		assert.strictEqual((await provider.getStatus()).budget, null, "too old");
		assert.strictEqual(fetchStub.callCount, 0);
	});

	test("fetches fresh data and writes cache when cache is stale", async () => {
		const token = "sk-ant-oat01-test";
		const key = tokenKey(token);
		const staleTime = new Date(Date.now() - CACHE_TTL_MS - 1000).toISOString();
		const cacheEntry = {
			fetchedAt: staleTime,
			budget: { fiveHour: { used: 1, limit: 100, unit: "percent" }, oneWeek: null },
		};
		readFileSyncStub.withArgs(cachePath(key), "utf8").returns(JSON.stringify(cacheEntry));
		fetchStub.resolves(fakeResponse({ five_hour: { utilization: 55 }, seven_day: { utilization: 30 } }));

		const budget = await provider.fetchBudget(token);

		assert.strictEqual(budget.fiveHour!.used, 55);
		assert.ok(fetchStub.callCount > 0, "should call the network");
		assert.ok(writeFileSyncStub.calledOnce, "should write updated cache");
	});
});

// ---------------------------------------------------------------------------
// extractToken unit tests
// ---------------------------------------------------------------------------

suite("claudeKeychainService", () => {
	test("uses the base service name when CLAUDE_CONFIG_DIR is unset or empty", () => {
		assert.strictEqual(claudeKeychainService(), "Claude Code-credentials");
		assert.strictEqual(claudeKeychainService(undefined, ""), "Claude Code-credentials");
	});

	test("appends the 8-char SHA-256 suffix when CLAUDE_CONFIG_DIR is set", () => {
		const dir = "/custom/claude";
		const expectedHash = crypto.createHash("sha256").update(dir).digest("hex").slice(0, 8);

		assert.strictEqual(claudeKeychainService(undefined, dir), `Claude Code-credentials-${expectedHash}`);
		assert.strictEqual(claudeKeychainService("Claude Code", dir), `Claude Code-${expectedHash}`);
	});
});

suite("extractToken", () => {
	test("extracts OAuth token from claudeAiOauth field", () => {
		const raw = JSON.stringify({ claudeAiOauth: { accessToken: "sk-ant-oat01-abc" } });
		assert.strictEqual(extractToken(raw), "sk-ant-oat01-abc");
	});

	test("extracts direct apiKey field", () => {
		const raw = JSON.stringify({ apiKey: "sk-ant-api03-xyz" });
		assert.strictEqual(extractToken(raw), "sk-ant-api03-xyz");
	});

	test("prefers OAuth token over apiKey", () => {
		const raw = JSON.stringify({ claudeAiOauth: { accessToken: "oauth-token" }, apiKey: "api-key" });
		assert.strictEqual(extractToken(raw), "oauth-token");
	});

	test("returns undefined for invalid JSON", () => {
		assert.strictEqual(extractToken("not-json"), undefined);
	});

	test("returns undefined when no token fields present", () => {
		assert.strictEqual(extractToken(JSON.stringify({ foo: "bar" })), undefined);
	});

	test("returns undefined for empty object", () => {
		assert.strictEqual(extractToken("{}"), undefined);
	});
});

suite("extractCredential / isExpired", () => {
	test("reads expiresAt alongside the OAuth token", () => {
		assert.deepStrictEqual(
			extractCredential(JSON.stringify({ claudeAiOauth: { accessToken: "t", expiresAt: 123 } })),
			{ token: "t", expiresAt: 123 },
		);
		assert.deepStrictEqual(extractCredential(JSON.stringify({ claudeAiOauth: { accessToken: "t" } })), { token: "t" });
		assert.deepStrictEqual(extractCredential(JSON.stringify({ apiKey: "k" })), { token: "k" });
		assert.strictEqual(extractCredential("nope"), undefined);
	});

	test("expired includes a one-minute margin; unknown expiry is never expired", () => {
		const now = 1_000_000_000_000;
		assert.strictEqual(isExpired({ token: "t", expiresAt: now - 1 }, now), true);
		assert.strictEqual(isExpired({ token: "t", expiresAt: now + 30_000 }, now), true);
		assert.strictEqual(isExpired({ token: "t", expiresAt: now + 120_000 }, now), false);
		assert.strictEqual(isExpired({ token: "t" }, now), false);
	});
});

suite("estimateClaudeUsageFromJsonl", () => {
	test("sums assistant usage in 5h and 7d windows", () => {
		const end = new Date("2026-02-22T12:00:00.000Z");
		const fiveHourStart = new Date("2026-02-22T07:00:00.000Z");
		const oneWeekStart = new Date("2026-02-15T12:00:00.000Z");

		const raw = [
			JSON.stringify({
				timestamp: "2026-02-22T11:00:00.000Z",
				message: {
					role: "assistant",
					usage: { input_tokens: 100_000, output_tokens: 20_000 },
				},
			}),
			JSON.stringify({
				timestamp: "2026-02-20T11:00:00.000Z",
				message: {
					role: "assistant",
					usage: { input_tokens: 50_000, output_tokens: 10_000 },
				},
			}),
			JSON.stringify({
				timestamp: "2026-02-22T10:00:00.000Z",
				message: {
					role: "user",
					usage: { input_tokens: 999_999, output_tokens: 999_999 },
				},
			}),
			JSON.stringify({
				timestamp: "2026-02-10T11:00:00.000Z",
				message: {
					role: "assistant",
					usage: { input_tokens: 999_999, output_tokens: 999_999 },
				},
			}),
			"not-json",
		].join("\n");

		const result = estimateClaudeUsageFromJsonl(raw, fiveHourStart, oneWeekStart, end);
		assert.ok(result.sawUsage);
		assert.ok(Math.abs(result.fiveHour - 0.6) < 0.0001);
		assert.ok(Math.abs(result.oneWeek - 0.9) < 0.0001);
	});

	test("counts a response once, though it has one line per content block and may be in several files", () => {
		const end = new Date("2026-02-22T12:00:00.000Z");
		const start = new Date("2026-02-15T12:00:00.000Z");
		const line = (id: string, outputTokens = 0) => JSON.stringify({
			timestamp: "2026-02-22T11:00:00.000Z",
			requestId: `req_${id}`,
			message: { id: `msg_${id}`, role: "assistant", usage: { input_tokens: 1_000_000, output_tokens: outputTokens } },
		});
		const seen = new Map<string, { cost: number; inFiveHour: boolean }>();

		const first = estimateClaudeUsageFromJsonl([line("a"), line("a"), line("b")].join("\n"), start, start, end, seen);
		const resumed = estimateClaudeUsageFromJsonl(line("a"), start, start, end, seen);

		assert.ok(Math.abs(first.oneWeek - 6) < 0.0001);
		assert.strictEqual(resumed.oneWeek, 0);
	});

	test("keeps the highest token total across streamed blocks for the same response ID", () => {
		const end = new Date("2026-02-22T12:00:00.000Z");
		const start = new Date("2026-02-22T07:00:00.000Z");
		const block = (inputTokens: number, outputTokens: number) => JSON.stringify({
			timestamp: "2026-02-22T11:00:00.000Z",
			requestId: "req_stream",
			message: {
				id: "msg_stream",
				role: "assistant",
				usage: { input_tokens: inputTokens, output_tokens: outputTokens },
			},
		});

		// Block 1: zero cost; Block 2: partial output; Block 3: final output (100k in = $0.30, 20k out = $0.30)
		const raw = [block(0, 0), block(100_000, 100), block(100_000, 20_000)].join("\n");
		const result = estimateClaudeUsageFromJsonl(raw, start, start, end);

		assert.strictEqual(result.sawUsage, true);
		assert.ok(Math.abs(result.fiveHour - 0.6) < 0.0001, `expected 0.6, got ${result.fiveHour}`);
		assert.ok(Math.abs(result.oneWeek - 0.6) < 0.0001, `expected 0.6, got ${result.oneWeek}`);
	});

	test("returns sawUsage=false when no valid assistant usage exists", () => {
		const end = new Date("2026-02-22T12:00:00.000Z");
		const fiveHourStart = new Date("2026-02-22T07:00:00.000Z");
		const oneWeekStart = new Date("2026-02-15T12:00:00.000Z");
		const raw = JSON.stringify({
			timestamp: "2026-02-22T11:00:00.000Z",
			message: { role: "assistant", usage: { input_tokens: 0, output_tokens: 0 } },
		});

		const result = estimateClaudeUsageFromJsonl(raw, fiveHourStart, oneWeekStart, end);
		assert.strictEqual(result.sawUsage, false);
		assert.strictEqual(result.fiveHour, 0);
		assert.strictEqual(result.oneWeek, 0);
	});
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function fakeExtension(): Partial<vscode.Extension<unknown>> {
	return { exports: {} };
}

/** How execFile reports that `security` exited with `code`. */
function securityFailure(code: number): Error {
	return Object.assign(new Error("Command failed: security"), { code });
}

function fakeResponse(body: unknown, status = 200): Response {
	return {
		ok: status >= 200 && status < 300,
		status,
		text: async () => JSON.stringify(body),
		json: async () => body,
	} as unknown as Response;
}

function fakeDirent(name: string, isDirectory: boolean): fs.Dirent {
	return {
		name,
		isDirectory: () => isDirectory,
		isFile: () => !isDirectory,
	} as fs.Dirent;
}
