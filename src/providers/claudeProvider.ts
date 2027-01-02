/**
 * Retrieves Claude/Anthropic usage budgets by reading credentials directly
 * from the storage locations used by the `anthropic.claude-code` extension.
 *
 * The claude-code extension does NOT register a VS Code authentication
 * provider.  It stores credentials in these places (tried in order):
 *  1. macOS Keychain – service "Claude Code-credentials", account = $USER
 *     The value is a JSON blob with a `claudeAiOauth.accessToken` field
 *     (OAuth token) or, once, an `apiKey` field (direct Anthropic API key).
 *  2. File fallback  – ~/.claude/.credentials.json (same JSON structure), or
 *     the same file in $CLAUDE_CONFIG_DIR.
 *  3. macOS Keychain – service "Claude Code", account = $USER
 *     The value is an Anthropic API key and nothing else.
 *  4. File fallback  – the `primaryApiKey` field in ~/.claude.json, or in
 *     $CLAUDE_CONFIG_DIR/.claude.json.
 *
 * With $CLAUDE_CONFIG_DIR set, both services have a suffix (see
 * claudeKeychainService).
 *
 * An OAuth token is then used as a Bearer token to call Anthropic's usage API.
 * For an API key there is no such API: its costs are estimated from the usage
 * that Claude Code records in its session files.
 *
 * An expired OAuth token is renewed through Claude Code first (see
 * claudeTokenRefresher.ts); if it cannot be, the status says so instead of
 * calling the API with it.
 */

import { execFile } from "child_process";
import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import { claudeConfigDir, claudeConfigFile } from "../claudePaths";
import { ClaudeUsage, estimateClaudeCost } from "../claudePricing";
import {
	RENEWAL_CHECK_INTERVAL_MS,
	findClaudeCli,
	otherWindowRenewalDeadline,
	refreshClaudeToken,
} from "../claudeTokenRefresher";
import { MAX_FETCH_DURATION_MS, RateLimitError, fetchWithRetry, readJsonObject } from "../fetchWithRetry";
import { DEFAULT_BACKOFF_MS, getRateLimitBackoff, readCache, readLastKnown, tokenKey, writeCache, writeRateLimitBackoff } from "../sharedCache";
import { BudgetInfo, MonthlySpend, PROVIDER_TIMEOUT_MS, ProviderStatus, UsagePeriod } from "../types";

const EXTENSION_ID = "anthropic.claude-code";
const API_BASE = "https://api.anthropic.com";
const OAUTH_BETA = "oauth-2025-04-20";

/** The macOS Keychain service name used by claude-code. */
const KEYCHAIN_SERVICE = "Claude Code-credentials";

/** The one for the API key of an account without an OAuth token. */
const API_KEY_KEYCHAIN_SERVICE = "Claude Code";

/** How `security` exits when there is no such entry. */
const KEYCHAIN_NOT_FOUND = 44;

/** Long enough to answer when macOS asks for permission or for the password. */
const KEYCHAIN_TIMEOUT_MS = 15_000;

/** The same while waiting for a renewal, right after the Keychain did answer. */
const KEYCHAIN_POLL_TIMEOUT_MS = 5_000;

/** Shape of the JSON blob stored in the Keychain / credentials file. */
interface ClaudeCredentials {
	claudeAiOauth?: { accessToken?: string; expiresAt?: number };
	apiKey?: string;
}

/** What is of use here in Claude Code's global configuration file. */
interface ClaudeConfig {
	primaryApiKey?: unknown;
	oauthAccount?: { accountUuid?: string; organizationUuid?: string } | null;
}

/** A stored token, with when it expires (epoch ms) when the store says so. */
export interface StoredCredential {
	token: string;
	expiresAt?: number;
}

/** Shown when the stored OAuth token expired and could not be renewed. */
export const EXPIRED_TOKEN_MESSAGE =
	"Claude Code sign-in expired and could not be renewed automatically. Send a message in Claude Code to renew it.";

/** Shown when the usage endpoint does not accept the stored OAuth token. */
export const REJECTED_TOKEN_MESSAGE =
	"Claude rejected the stored sign-in. Send a message in Claude Code to renew it, or sign in there again.";

class RejectedTokenError extends Error {
	constructor() {
		super(REJECTED_TOKEN_MESSAGE);
		this.name = "RejectedTokenError";
	}
}

/** The Keychain did not answer, or did not give access. */
class KeychainError extends Error {
	constructor(reason: string) {
		super(`Could not read the Claude sign-in from the macOS Keychain: ${reason}. Unlock the Keychain and allow access if macOS asks for it.`);
		this.name = "KeychainError";
	}
}

/** A token this close to expiry is treated as expired. */
const EXPIRY_MARGIN_MS = 60_000;

/** When a renewal has to be over, counted from the start, to leave time for a last
 *  look in the store and for the usage request (and 5s to spare). */
const RENEWAL_DEADLINE_MS = PROVIDER_TIMEOUT_MS - MAX_FETCH_DURATION_MS - KEYCHAIN_POLL_TIMEOUT_MS - 5_000;

/** How long to wait for a new token when the rejected one has not expired yet. */
const REJECTED_RENEWAL_TIMEOUT_MS = 10_000;

interface ClaudeOAuthUsageWindow {
	utilization?: number | null;
	resets_at?: string;
}

/**
 * Usage billed by amount. For Enterprise accounts without 5h/7d windows this is
 * the only meter. The endpoint is undocumented; the fields and their units are
 * those that the Claude Code extension's own usage view relies on.
 */
interface ClaudeOAuthExtraUsage {
	is_enabled?: boolean;
	/** In minor units (cents); null when there is no limit. */
	monthly_limit?: number | null;
	/** In minor units (cents). */
	used_credits?: number | null;
	currency?: string | null;
	/** The amounts are hundredths of a credit rather than money. */
	shows_credits?: boolean;
	spend_limit_reached?: boolean;
	disabled_reason?: string | null;
}

interface ClaudeOAuthUsageResponse {
	five_hour?: ClaudeOAuthUsageWindow | null;
	seven_day?: ClaudeOAuthUsageWindow | null;
	extra_usage?: ClaudeOAuthExtraUsage | null;
}

interface ClaudeProjectEvent {
	timestamp?: string;
	requestId?: string;
	message?: {
		id?: string;
		model?: string;
		role?: string;
		usage?: ClaudeUsage;
	};
}

export class ClaudeProvider {
	/** The accounts of renewed tokens (both hashed), for when Claude Code has none on record. */
	private readonly renewedAccounts = new Map<string, string>();

	async getStatus(): Promise<ProviderStatus> {
		const extension = vscode.extensions.getExtension(EXTENSION_ID);

		if (!extension) {
			return notAvailable();
		}

		try {
			return await this.readStatus(extension.extensionPath);
		} catch (err) {
			if (!(err instanceof KeychainError)) throw err;

			// Not known to be signed out, nor which account it is.
			return { available: true, authenticated: true, budget: null, error: err.message };
		}
	}

	/** Throws a {@link KeychainError} when there may be a sign-in that cannot be read. */
	private async readStatus(extensionPath: string): Promise<ProviderStatus> {
		const renewBy = Date.now() + RENEWAL_DEADLINE_MS;
		const stored = await this.resolveCredential();

		if (stored === undefined) return signedOut();

		const storedAccount = this.accountKey(stored.token);

		/** A status with `err`, for when `credential` could not be used. */
		const failed = (err: unknown, credential: StoredCredential): ProviderStatus => {
			const accountKey = this.accountKey(credential.token);

			// Usage is cached per token, so a new one has none of its own yet.
			const budget = readLastKnown(tokenKey(credential.token))
				?? (accountKey === storedAccount ? readLastKnown(tokenKey(stored.token)) : null);

			return {
				available: true,
				authenticated: true,
				budget,
				error: err instanceof Error ? err.message : String(err),
				accountKey,
			};
		};

		const fetchStatus = async ({ token }: StoredCredential): Promise<ProviderStatus> => {
			const budget = await this.fetchBudget(token);

			return { available: true, authenticated: true, budget, error: null, accountKey: this.accountKey(token) };
		};

		let deadline = renewBy;

		// An expired token is rejected by the usage endpoint (often as HTTP 429,
		// which reads as an endless rate limit): renew it first, and never send it.
		if (!isExpired(stored)) {
			try {
				return await fetchStatus(stored);
			} catch (err) {
				// By its expiry there is nothing to renew, so it is not worth a long wait.
				deadline = Date.now() + REJECTED_RENEWAL_TIMEOUT_MS;

				if (!(err instanceof RejectedTokenError) || deadline > renewBy) return failed(err, stored);
			}
		}

		const renewed = await this.renewCredential(stored, extensionPath, deadline);

		if (renewed === undefined) return signedOut();

		if (isExpired(renewed)) return failed(new Error(EXPIRED_TOKEN_MESSAGE), renewed);

		if (renewed.token === stored.token && !isExpired(stored)) return failed(new RejectedTokenError(), stored);

		try {
			return await fetchStatus(renewed);
		} catch (err) {
			return failed(err, renewed);
		}
	}

	/**
	 * Has Claude Code renew the stored credential, or waits for another window that
	 * is already doing so. Resolves to what is stored then, which can still be `stale`.
	 */
	private async renewCredential(
		stale: StoredCredential,
		extensionPath: string,
		deadline: number,
	): Promise<StoredCredential | undefined> {
		const account = this.accountKey(stale.token);
		let current: StoredCredential | undefined = stale;
		let failure: unknown;

		const isRenewed = async (): Promise<boolean> => {
			const previous = current;

			try {
				current = await this.resolveCredential(KEYCHAIN_POLL_TIMEOUT_MS);
				failure = undefined;
			} catch (err) {
				failure = err;

				return false;
			}

			if (current && isOAuthToken(current.token)) {
				return !isExpired(current) && (current.token !== stale.token || isExpired(stale));
			}

			// Signed out, or a file that was read while it was being written.
			return current?.token === previous?.token;
		};

		if (!await refreshClaudeToken(findClaudeCli(extensionPath), isRenewed, deadline - Date.now())) {
			const waitUntil = Math.min(otherWindowRenewalDeadline() ?? 0, deadline);

			while (!await isRenewed() && Date.now() < waitUntil) {
				await new Promise((resolve) => setTimeout(resolve, RENEWAL_CHECK_INTERVAL_MS));
			}
		}

		if (failure !== undefined) throw failure;

		if (current && isOAuthToken(current.token)) this.renewedAccounts.set(tokenKey(current.token), account);

		return current;
	}

	/**
	 * Tells accounts apart, without giving away the token. Tokens change with every
	 * renewal, so the account that Claude Code has on record comes first.
	 */
	private accountKey(token: string): string {
		const { accountUuid, organizationUuid } = (isOAuthToken(token) && readClaudeConfig().oauthAccount) || {};

		if (accountUuid) return tokenKey(`${accountUuid}:${organizationUuid ?? ""}`);

		return this.renewedAccounts.get(tokenKey(token)) ?? tokenKey(token);
	}

	/**
   * Reads the stored token from the macOS Keychain or the credential file.
   * Returns undefined if no credential is found.
   */
	async resolveToken(): Promise<string | undefined> {
		return (await this.resolveCredential())?.token;
	}

	/**
	 * Like {@link resolveToken}, with the token's expiry when the store has it.
	 * Throws a {@link KeychainError} when the Keychain cannot be read, unless the
	 * credentials file has a token that still works. Anything else in the files
	 * may be left over from before the sign-in that is in the Keychain.
	 */
	async resolveCredential(keychainTimeoutMs = KEYCHAIN_TIMEOUT_MS): Promise<StoredCredential | undefined> {
		let raw: string | undefined;

		try {
			raw = await readKeychain(claudeKeychainService(), keychainTimeoutMs);
		} catch (err) {
			const fallback = readCredentialsFile();

			if (fallback && isOAuthToken(fallback.token) && !isExpired(fallback)) return fallback;

			throw err;
		}

		return extractCredential(raw ?? "")
			?? readCredentialsFile()
			?? extractApiKey(await readKeychain(claudeKeychainService(API_KEY_KEYCHAIN_SERVICE), keychainTimeoutMs))
			?? extractApiKey(readClaudeConfig().primaryApiKey);
	}

	async fetchBudget(accessToken: string): Promise<BudgetInfo> {
		const key = tokenKey(accessToken);

		const backoffUntil = getRateLimitBackoff(key);

		if (backoffUntil !== null) {
			throw new RateLimitError(backoffUntil);
		}

		const cached = readCache(key);

		if (cached !== null) {
			return cached;
		}

		try {
			const budget = await this.fetchFreshBudget(accessToken);

			writeCache(key, budget);

			return { ...budget, fetchedAt: new Date() };
		} catch (err) {
			if (err instanceof RateLimitError) {
				const until = err.retryAfter ?? new Date(Date.now() + DEFAULT_BACKOFF_MS);

				writeRateLimitBackoff(key, until);
			}

			throw err;
		}
	}

	private async fetchFreshBudget(accessToken: string): Promise<BudgetInfo> {
		// OAuth tokens surface percentage utilization via a dedicated endpoint.
		// If that endpoint is unavailable we return no data — the JSONL cost
		// estimates are meaningless for subscription users who see percentages.
		if (isOAuthToken(accessToken)) {
			return (await this.fetchOAuthUsage(accessToken)) ?? { fiveHour: null, oneWeek: null };
		}

		const now = new Date();
		const fiveHoursAgo = new Date(now.getTime() - 5 * 60 * 60 * 1000);
		const oneWeekAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);

		// There is no usage API for API keys, so estimate from what Claude Code
		// recorded locally.
		return (await this.readBudgetFromClaudeProjects(fiveHoursAgo, oneWeekAgo, now)) ?? { fiveHour: null, oneWeek: null };
	}

	private async fetchOAuthUsage(accessToken: string): Promise<BudgetInfo | null> {
		// Claude Code OAuth tokens can access a dedicated endpoint that returns
		// the same 5h/7d utilization percentages shown in Claude.
		const url = `${API_BASE}/api/oauth/usage`;
		const response = await fetchWithRetry(url, {
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${accessToken}`,
				"anthropic-beta": OAUTH_BETA,
			},
		});

		if (!response.ok) {
			await response.body?.cancel().catch(() => undefined);

			if (response.status === 401) {
				throw new RejectedTokenError();
			}

			if (response.status === 403) {
				// Token is not authorized for this endpoint — not an error.
				return null;
			}

			const retryAfter = response.headers?.get("Retry-After")?.trim();
			const detail = retryAfter
				? ` (Retry-After: ${/^\d+$/.test(retryAfter) ? `${retryAfter}s` : retryAfter})`
				: "";

			throw new Error(`Anthropic API returned HTTP ${response.status}${detail}`);
		}

		const data = await readJsonObject<ClaudeOAuthUsageResponse>(response, url);
		const fiveHour = extractOAuthUsagePeriod(data.five_hour);
		const oneWeek = extractOAuthUsagePeriod(data.seven_day);

		const monthlySpend = extractMonthlySpend(data.extra_usage);

		return { fiveHour, oneWeek, ...(monthlySpend && { monthlySpend }) };
	}

	private async readBudgetFromClaudeProjects(
		fiveHoursAgo: Date,
		oneWeekAgo: Date,
		now: Date,
	): Promise<BudgetInfo | null> {
		const projectRoot = path.join(claudeConfigDir(), "projects");
		const files = await collectJsonlFiles(projectRoot, oneWeekAgo);

		if (files.length === 0) return null;

		let fiveHourCost = 0;
		let oneWeekCost = 0;
		let sawUsage = false;

		// Shared by all files: a resumed session repeats earlier messages in its own.
		const seen = new Map<string, { cost: number; inFiveHour: boolean }>();

		for (const file of files) {
			let raw: string;

			try {
				raw = await fs.promises.readFile(file, "utf8");
			} catch {
				continue;
			}

			const parsed = estimateClaudeUsageFromJsonl(raw, fiveHoursAgo, oneWeekAgo, now, seen);

			fiveHourCost += parsed.fiveHour;
			oneWeekCost += parsed.oneWeek;
			sawUsage ||= parsed.sawUsage;
		}

		if (!sawUsage) return null;

		return {
			fiveHour: { used: fiveHourCost, limit: null, unit: "usd" },
			oneWeek: { used: oneWeekCost, limit: null, unit: "usd" },
		};
	}
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function notAvailable(): ProviderStatus {
	return { available: false, authenticated: false, budget: null, error: null };
}

function signedOut(): ProviderStatus {
	return { available: true, authenticated: false, budget: null, error: null };
}

/** True for a subscription's token. Anything else is an API key, which is never sent anywhere. */
function isOAuthToken(token: string): boolean {
	return token.startsWith("sk-ant-oat");
}

/**
 * Reads a macOS Keychain entry; undefined when there is none, as on other systems. Throws a
 * {@link KeychainError} when that is not known.
 *
 * Uses async execFile (not execFileSync) so the VS Code extension host event loop
 * is never blocked — a blocked loop prevents all timers from firing.
 */
async function readKeychain(service: string, timeout: number): Promise<string | undefined> {
	if (process.platform !== "darwin") return undefined;

	return new Promise((resolve, reject) => {
		const child = execFile(
			"security",
			["find-generic-password", "-a", process.env.USER ?? os.userInfo().username, "-w", "-s", service],
			{ encoding: "utf8", timeout, killSignal: "SIGKILL" },
			(error, stdout) => {
				if (!error) resolve(stdout.trim());
				else if (error.code === KEYCHAIN_NOT_FOUND) resolve(undefined);
				else reject(new KeychainError(error.killed ? "it did not answer in time" : `error ${error.code ?? "unknown"}`));
			},
		);

		child.unref();
	});
}

function readCredentialsFile(): StoredCredential | undefined {
	try {
		return extractCredential(fs.readFileSync(path.join(claudeConfigDir(), ".credentials.json"), "utf8"));
	} catch {
		// File absent or unreadable.
		return undefined;
	}
}

function readClaudeConfig(): ClaudeConfig {
	try {
		return (JSON.parse(fs.readFileSync(claudeConfigFile(), "utf8")) as ClaudeConfig | null) ?? {};
	} catch {
		// File absent, unreadable or not valid JSON.
		return {};
	}
}

/** An API key that is stored by itself. Not one that would be taken for an OAuth token, and sent. */
function extractApiKey(value: unknown): StoredCredential | undefined {
	const key = typeof value === "string" ? value.trim() : "";

	return key && !isOAuthToken(key) ? { token: key } : undefined;
}

/**
 * Returns the macOS Keychain service name used by Claude Code.
 * When `CLAUDE_CONFIG_DIR` is set, Claude Code appends the first 8 hex chars
 * of the path's SHA-256 digest so separate config directories do not collide.
 * It normalizes the path to NFC first, which matters for accented characters.
 */
export function claudeKeychainService(service = KEYCHAIN_SERVICE, configDir = process.env.CLAUDE_CONFIG_DIR): string {
	if (!configDir) return service;

	const suffix = crypto.createHash("sha256").update(configDir.normalize("NFC")).digest("hex").slice(0, 8);

	return `${service}-${suffix}`;
}

/**
 * Parses a JSON credential blob and returns the access token or API key.
 * Exported for testing.
 */
export function extractToken(raw: string): string | undefined {
	return extractCredential(raw)?.token;
}

/** {@link extractToken} plus the OAuth token's `expiresAt` (epoch ms), when present. */
export function extractCredential(raw: string): StoredCredential | undefined {
	try {
		const creds = JSON.parse(raw) as ClaudeCredentials;
		const oauthToken = creds?.claudeAiOauth?.accessToken;

		if (oauthToken) {
			const expiresAt = creds.claudeAiOauth?.expiresAt;

			return typeof expiresAt === "number" && Number.isFinite(expiresAt)
				? { token: oauthToken, expiresAt }
				: { token: oauthToken };
		}

		if (creds?.apiKey) return { token: creds.apiKey };
	} catch {
		// Not valid JSON – ignore.
	}

	return undefined;
}

/** True when the store says the token has expired (or is about to). Unknown expiry is not expired. */
export function isExpired(credential: StoredCredential, now = Date.now()): boolean {
	return credential.expiresAt !== undefined && credential.expiresAt - EXPIRY_MARGIN_MS <= now;
}

function extractOAuthUsagePeriod(window: ClaudeOAuthUsageWindow | null | undefined): UsagePeriod | null {
	if (!window || typeof window.utilization !== "number") {
		return null;
	}

	const period: UsagePeriod = { used: window.utilization, limit: 100, unit: "percent" };

	if (window.resets_at) {
		const resetsAt = new Date(window.resets_at);

		if (!Number.isNaN(resetsAt.getTime())) {
			period.resetsAt = resetsAt;
		}
	}

	return period;
}

/** Currencies without a minor unit: their amounts are not in hundredths. */
const ZERO_DECIMAL_CURRENCIES = new Set(["JPY", "KRW", "VND"]);

function extractMonthlySpend(extra: ClaudeOAuthExtraUsage | null | undefined): MonthlySpend | undefined {
	if (!extra || typeof extra.used_credits !== "number") return undefined;

	const limit = typeof extra.monthly_limit === "number" ? extra.monthly_limit : null;

	// Reaching the limit can turn extra usage off, which is no time to hide it.
	const limitReached = limit !== null &&
		(extra.spend_limit_reached === true || extra.disabled_reason === "org_spend_cap_reached");

	if (!extra.is_enabled && !limitReached) return undefined;

	const currency = extra.shows_credits ? "credits" : (extra.currency ?? "USD").toUpperCase();

	if (currency !== "credits" && !/^[A-Z]{3}$/.test(currency)) return undefined;

	const divisor = ZERO_DECIMAL_CURRENCIES.has(currency) ? 1 : 100;

	return { used: extra.used_credits / divisor, limit: limit === null ? null : limit / divisor, currency };
}

/** Session files under `root` written since `since` (older ones hold no usage of interest). */
async function collectJsonlFiles(root: string, since: Date): Promise<string[]> {
	const files: string[] = [];
	const stack: string[] = [root];

	while (stack.length > 0) {
		const current = stack.pop()!;
		let entries: fs.Dirent[];

		try {
			entries = await fs.promises.readdir(current, { withFileTypes: true });
		} catch {
			continue;
		}

		for (const entry of entries) {
			const fullPath = path.join(current, entry.name);

			if (entry.isDirectory()) {
				stack.push(fullPath);
			} else if (entry.isFile() && entry.name.endsWith(".jsonl") && await modifiedSince(fullPath, since)) {
				files.push(fullPath);
			}
		}
	}

	return files;
}

async function modifiedSince(file: string, since: Date): Promise<boolean> {
	try {
		return (await fs.promises.stat(file)).mtimeMs >= since.getTime();
	} catch {
		return true;
	}
}

/**
 * Sums the estimated cost of the responses in a session file. Claude Code writes
 * one line per content block as a response streams, so earlier blocks can have
 * partial or zero output tokens while later blocks carry the final totals.
 * Keeping the highest cost per response ID handles both multi-block streaming
 * and resumed sessions repeated across files.
 */
export function estimateClaudeUsageFromJsonl(
	raw: string,
	fiveHourStart: Date,
	oneWeekStart: Date,
	end: Date,
	seen = new Map<string, { cost: number; inFiveHour: boolean }>(),
): { fiveHour: number; oneWeek: number; sawUsage: boolean } {
	const lines = raw.split("\n").filter(Boolean);

	let fiveHour = 0;
	let oneWeek = 0;
	let sawUsage = false;

	for (const line of lines) {
		let event: ClaudeProjectEvent;

		try {
			event = JSON.parse(line) as ClaudeProjectEvent;
		} catch {
			continue;
		}

		if (event.message?.role !== "assistant" || !event.message.usage || !event.timestamp) {
			continue;
		}

		const ts = new Date(event.timestamp);

		if (Number.isNaN(ts.getTime()) || ts > end || ts < oneWeekStart) {
			continue;
		}

		const cost = estimateClaudeCost(event.message.usage, event.message.model);

		if (cost <= 0) continue;

		const inFiveHour = ts >= fiveHourStart;

		if (event.message.id) {
			const id = `${event.message.id}:${event.requestId ?? ""}`;
			const previous = seen.get(id);

			if (previous) {
				if (cost <= previous.cost) continue;

				const delta = cost - previous.cost;

				sawUsage = true;
				oneWeek += delta;

				if (inFiveHour) {
					fiveHour += previous.inFiveHour ? delta : cost;
				}

				seen.set(id, { cost, inFiveHour: previous.inFiveHour || inFiveHour });
				continue;
			}

			seen.set(id, { cost, inFiveHour });
		}

		sawUsage = true;
		oneWeek += cost;

		if (inFiveHour) {
			fiveHour += cost;
		}
	}

	return { fiveHour, oneWeek, sawUsage };
}
