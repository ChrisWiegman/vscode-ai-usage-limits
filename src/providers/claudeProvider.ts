/**
 * Retrieves Claude/Anthropic usage budgets by reading credentials directly
 * from the storage locations used by the `anthropic.claude-code` extension.
 *
 * The claude-code extension does NOT register a VS Code authentication
 * provider.  It stores credentials in two places (tried in order):
 *  1. macOS Keychain – service "Claude Code-credentials", account = $USER
 *     The value is a JSON blob with a `claudeAiOauth.accessToken` field
 *     (OAuth token) or an `apiKey` field (direct Anthropic API key).
 *  2. File fallback  – ~/.claude/.credentials.json (same JSON structure), or
 *     the same file in $CLAUDE_CONFIG_DIR.
 *
 * The resolved token is then used as a Bearer token (OAuth) or x-api-key
 * header (API key starting with "sk-ant-api") to call Anthropic's usage API.
 *
 * An expired OAuth token is renewed through Claude Code first (see
 * claudeTokenRefresher.ts); if it cannot be, the status says so instead of
 * calling the API with it.
 */

import { execFile } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import { claudeConfigDir } from "../claudePaths";
import { findClaudeCli, refreshClaudeToken } from "../claudeTokenRefresher";
import { RateLimitError, fetchWithRetry } from "../fetchWithRetry";
import { getRateLimitBackoff, readCache, tokenKey, writeCache, writeRateLimitBackoff } from "../sharedCache";
import { BudgetInfo, ProviderStatus, UsagePeriod } from "../types";

const EXTENSION_ID = "anthropic.claude-code";
const API_BASE = "https://api.anthropic.com";
const ANTHROPIC_VERSION = "2023-06-01";
const OAUTH_BETA = "oauth-2025-04-20";

/** The macOS Keychain service name used by claude-code. */
const KEYCHAIN_SERVICE = "Claude Code-credentials";

/** Shape of the JSON blob stored in the Keychain / credentials file. */
interface ClaudeCredentials {
	claudeAiOauth?: { accessToken?: string; expiresAt?: number };
	apiKey?: string;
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

/** A token this close to expiry is treated as expired. */
const EXPIRY_MARGIN_MS = 60_000;

/** Shape of the Anthropic usage API response we care about. */
interface AnthropicUsageResponse {
	data?: Array<{
		input_tokens?: number;
		output_tokens?: number;
		cost?: number;
	}>;
	total_cost?: number;
}

interface ClaudeOAuthUsageWindow {
	utilization?: number | null;
	resets_at?: string;
}

interface ClaudeOAuthUsageResponse {
	five_hour?: ClaudeOAuthUsageWindow;
	seven_day?: ClaudeOAuthUsageWindow;
}

interface ClaudeProjectUsage {
	input_tokens?: number;
	output_tokens?: number;
	cache_creation_input_tokens?: number;
	cache_read_input_tokens?: number;
}

interface ClaudeProjectEvent {
	timestamp?: string;
	requestId?: string;
	message?: {
		id?: string;
		role?: string;
		usage?: ClaudeProjectUsage;
	};
}

export class ClaudeProvider {
	async getStatus(): Promise<ProviderStatus> {
		const extension = vscode.extensions.getExtension(EXTENSION_ID);

		if (!extension) {
			return notAvailable();
		}

		let credential = await this.resolveCredential();

		if (credential === undefined) {
			return { available: true, authenticated: false, budget: null, error: null };
		}

		// An expired token is rejected by the usage endpoint (often as HTTP 429,
		// which reads as an endless rate limit): renew it first, and never send it.
		if (isExpired(credential)) {
			if (await refreshClaudeToken(findClaudeCli(extension.extensionPath))) {
				credential = await this.resolveCredential();
			}

			if (credential === undefined || isExpired(credential)) {
				return { available: true, authenticated: true, budget: null, error: EXPIRED_TOKEN_MESSAGE };
			}
		}

		try {
			const budget = await this.fetchBudget(credential.token);

			return { available: true, authenticated: true, budget, error: null };
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);

			return { available: true, authenticated: true, budget: null, error: message };
		}
	}

	/**
   * Reads the stored token from the macOS Keychain or the credential file.
   * Returns undefined if no credential is found.
   *
   * Uses async execFile (not execFileSync) so the VS Code extension host event loop
   * is never blocked — a blocked loop prevents all timers from firing.
   */
	async resolveToken(): Promise<string | undefined> {
		return (await this.resolveCredential())?.token;
	}

	/** Like {@link resolveToken}, with the token's expiry when the store has it. */
	async resolveCredential(): Promise<StoredCredential | undefined> {
		// 1. macOS Keychain (async to keep the event loop free)
		if (process.platform === "darwin") {
			try {
				const account = process.env.USER ?? os.userInfo().username;
				const raw = await new Promise<string>((resolve, reject) => {
					const child = execFile(
						"security",
						["find-generic-password", "-a", account, "-w", "-s", KEYCHAIN_SERVICE],
						{ encoding: "utf8", timeout: 2_000, killSignal: "SIGKILL" },
						(error, stdout) => {
							if (error) reject(error);
							else resolve(stdout.trim());
						},
					);

					child.unref();
				});

				const credential = extractCredential(raw);

				if (credential) return credential;
			} catch {
				// Keychain entry not found or access denied – fall through.
			}
		}

		// 2. File-based fallback
		const credFile = path.join(claudeConfigDir(), ".credentials.json");

		try {
			const raw = fs.readFileSync(credFile, "utf8");
			const credential = extractCredential(raw);

			if (credential) return credential;
		} catch {
			// File absent or unreadable – fall through.
		}

		return undefined;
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
				const until = err.retryAfter ?? new Date(Date.now() + 5 * 60 * 1000);

				writeRateLimitBackoff(key, until);
			}

			throw err;
		}
	}

	private async fetchFreshBudget(accessToken: string): Promise<BudgetInfo> {
		const isOAuthToken = accessToken.startsWith("sk-ant-oat");

		// OAuth tokens surface percentage utilization via a dedicated endpoint.
		// If that endpoint is unavailable we return no data — the JSONL cost
		// estimates are meaningless for subscription users who see percentages.
		if (isOAuthToken) {
			return (await this.fetchOAuthUsage(accessToken)) ?? { fiveHour: null, oneWeek: null };
		}

		const now = new Date();
		const fiveHoursAgo = new Date(now.getTime() - 5 * 60 * 60 * 1000);
		const oneWeekAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);

		const [fiveHour, oneWeek] = await Promise.all([
			this.fetchPeriod(accessToken, fiveHoursAgo, now),
			this.fetchPeriod(accessToken, oneWeekAgo, now),
		]);

		if (fiveHour === null && oneWeek === null) {
			const fallback = await this.readBudgetFromClaudeProjects(fiveHoursAgo, oneWeekAgo, now);

			if (fallback) return fallback;
		}

		return { fiveHour, oneWeek };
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
			if (response.status === 401) {
				throw new Error(REJECTED_TOKEN_MESSAGE);
			}

			if (response.status === 403) {
				// Token is not authorized for this endpoint — not an error.
				return null;
			}

			const retryAfter = response.headers.get("Retry-After");
			const detail = retryAfter ? ` (Retry-After: ${retryAfter}s)` : "";

			throw new Error(`Anthropic API returned HTTP ${response.status}${detail}`);
		}

		const data = (await response.json()) as ClaudeOAuthUsageResponse;
		const fiveHour = extractOAuthUsagePeriod(data.five_hour);
		const oneWeek = extractOAuthUsagePeriod(data.seven_day);

		return { fiveHour, oneWeek };
	}

	private async readBudgetFromClaudeProjects(
		fiveHoursAgo: Date,
		oneWeekAgo: Date,
		now: Date,
	): Promise<BudgetInfo | null> {
		const projectRoot = path.join(claudeConfigDir(), "projects");

		if (!fs.existsSync(projectRoot)) return null;

		const files = collectJsonlFiles(projectRoot, oneWeekAgo);

		if (files.length === 0) return null;

		let fiveHourCost = 0;
		let oneWeekCost = 0;
		let sawUsage = false;

		// Shared by all files: a resumed session repeats earlier messages in its own.
		const seen = new Set<string>();

		for (const file of files) {
			// A week of sessions can be a lot of data; let other work run in between.
			await new Promise((resolve) => setImmediate(resolve));

			let raw: string;

			try {
				raw = fs.readFileSync(file, "utf8");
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

	private async fetchPeriod(
		token: string,
		start: Date,
		end: Date,
	): Promise<UsagePeriod | null> {
		const params = new URLSearchParams({
			start_time: start.toISOString(),
			end_time: end.toISOString(),
		});

		const url = `${API_BASE}/v1/usage?${params.toString()}`;
		const response = await fetchWithRetry(url, { headers: buildHeaders(token) });

		if (!response.ok) {
			// Non-success responses other than 429 (which fetchWithRetry converts to
			// a thrown RateLimitError) fall through to the local-file fallback.
			return null;
		}

		const data = (await response.json()) as AnthropicUsageResponse;

		return { used: extractAnthropicCost(data), limit: null };
	}
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function notAvailable(): ProviderStatus {
	return { available: false, authenticated: false, budget: null, error: null };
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

function buildHeaders(token: string): Record<string, string> {
	// Direct API keys look like "sk-ant-api03-…"; OAuth tokens "sk-ant-oat01-…"
	const isApiKey = token.startsWith("sk-ant-api");

	return {
		"Content-Type": "application/json",
		"anthropic-version": ANTHROPIC_VERSION,
		...(isApiKey
			? { "x-api-key": token }
			: { Authorization: `Bearer ${token}` }),
	};
}

function extractAnthropicCost(data: AnthropicUsageResponse): number {
	if (typeof data.total_cost === "number") {
		return data.total_cost;
	}

	if (Array.isArray(data.data)) {
		return data.data.reduce((sum, entry) => {
			if (typeof entry.cost === "number") {
				return sum + entry.cost;
			}

			// Estimate from token counts (Claude 3.5 Sonnet list pricing).
			const inputCost = ((entry.input_tokens ?? 0) / 1_000_000) * 3.0;
			const outputCost = ((entry.output_tokens ?? 0) / 1_000_000) * 15.0;

			return sum + inputCost + outputCost;
		}, 0);
	}

	return 0;
}

function extractOAuthUsagePeriod(window: ClaudeOAuthUsageWindow | undefined): UsagePeriod | null {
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

/** Session files under `root` written since `since` (older ones hold no usage of interest). */
function collectJsonlFiles(root: string, since: Date): string[] {
	const files: string[] = [];
	const stack: string[] = [root];

	while (stack.length > 0) {
		const current = stack.pop()!;
		const entries: fs.Dirent[] = (() => {
			try {
				return fs.readdirSync(current, { withFileTypes: true });
			} catch {
				return [];
			}
		})();

		if (entries.length === 0) continue;

		for (const entry of entries) {
			const fullPath = path.join(current, entry.name);

			if (entry.isDirectory()) {
				stack.push(fullPath);
			} else if (entry.isFile() && entry.name.endsWith(".jsonl") && modifiedSince(fullPath, since)) {
				files.push(fullPath);
			}
		}
	}

	return files;
}

function modifiedSince(file: string, since: Date): boolean {
	try {
		return fs.statSync(file).mtimeMs >= since.getTime();
	} catch {
		return true;
	}
}

/**
 * Sums the estimated cost of the responses in a session file. Claude Code writes
 * one line per content block, each with the usage of the whole response, so
 * responses already in `seen` are skipped (and new ones added to it).
 */
export function estimateClaudeUsageFromJsonl(
	raw: string,
	fiveHourStart: Date,
	oneWeekStart: Date,
	end: Date,
	seen = new Set<string>(),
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

		if (event.message.id) {
			const id = `${event.message.id}:${event.requestId ?? ""}`;

			if (seen.has(id)) continue;

			seen.add(id);
		}

		const usage = event.message.usage;
		const cost = estimateClaudeCostFromUsage(usage);

		if (cost <= 0) continue;

		sawUsage = true;
		oneWeek += cost;

		if (ts >= fiveHourStart) {
			fiveHour += cost;
		}
	}

	return { fiveHour, oneWeek, sawUsage };
}

function estimateClaudeCostFromUsage(usage: ClaudeProjectUsage): number {
	const inputTokens = usage.input_tokens ?? 0;
	const outputTokens = usage.output_tokens ?? 0;
	const cacheCreateTokens = usage.cache_creation_input_tokens ?? 0;
	const cacheReadTokens = usage.cache_read_input_tokens ?? 0;

	// Approximate Claude Sonnet list pricing.
	const inputCost = (inputTokens / 1_000_000) * 3.0;
	const outputCost = (outputTokens / 1_000_000) * 15.0;
	const cacheCreateCost = (cacheCreateTokens / 1_000_000) * 3.75;
	const cacheReadCost = (cacheReadTokens / 1_000_000) * 0.30;

	return inputCost + outputCost + cacheCreateCost + cacheReadCost;
}
