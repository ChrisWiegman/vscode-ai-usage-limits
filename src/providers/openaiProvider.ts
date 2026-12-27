/**
 * Retrieves Codex/OpenAI usage budgets by reading credentials directly
 * from the storage locations used by the `openai.chatgpt` extension.
 *
 * The openai.chatgpt extension does NOT register a VS Code authentication
 * provider.  It communicates with a local Codex agent daemon (bin/codex) via
 * a Unix IPC socket, and that agent persists credentials in:
 *
 *   `~/.codex/auth.json` (or `$CODEX_HOME/auth.json`)
 *
 * The JSON file contains an `OPENAI_API_KEY` field, which is used directly with
 * OpenAI's API, or the `tokens` of a ChatGPT sign-in, for which Codex
 * itself is asked for the rate limits (see codexRateLimits.ts), with those it
 * records in its session files as a fallback.
 *
 * NOTE: OpenAI's /v1/usage endpoint is a legacy dashboard endpoint that
 * returns data aggregated by UTC calendar day, so the 5-hour figure is
 * pro-rated from the usage of the day(s) it falls on.
 */

import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import { CodexAppServerWindow, findCodexCli, readCodexRateLimits } from "../codexRateLimits";
import { RateLimitError, fetchWithRetry } from "../fetchWithRetry";
import { getRateLimitBackoff, readCache, tokenKey, writeCache, writeRateLimitBackoff } from "../sharedCache";
import { BudgetInfo, ProviderStatus, UsagePeriod } from "../types";

const EXTENSION_ID = "openai.chatgpt";
const API_BASE = "https://api.openai.com";

/** How much of an error response to show. */
const MAX_ERROR_DETAIL = 300;

/** Approximate cost per 1 000 tokens (GPT-4o list pricing). */
const COST_PER_1K_INPUT = 0.005;
const COST_PER_1K_OUTPUT = 0.015;

/** How many session files to search for a rate-limit snapshot, newest first. */
const MAX_ROLLOUT_FILES = 20;

/** Shape of the Codex auth credentials file. */
interface CodexAuth {
	auth_mode?: string;
	OPENAI_API_KEY?: string;
	tokens?: { access_token?: string };
}

interface CodexSessionEvent {
	type?: string;
	timestamp?: string | number;
	payload?: {
		type?: string;
		rate_limits?: CodexRateLimitSnapshot;
	};
}

interface CodexRateLimitSnapshot {
	/** Which limit this is; "codex" (or absent, in older versions) is the general one. */
	limit_id?: string | null;
	primary?: CodexRateLimitWindow | null;
	secondary?: CodexRateLimitWindow | null;
}

interface CodexRateLimitWindow {
	used_percent?: number;
	window_minutes?: number | null;
	resets_at?: number | string | null;
}

/** Shape of the OpenAI usage API response (legacy dashboard endpoint). */
interface OpenAIUsageResponse {
	object?: string;
	data?: Array<{
		aggregation_timestamp?: number;
		n_context_tokens_total?: number;
		n_generated_tokens_total?: number;
	}>;
}

/** Shape of the OpenAI billing subscription response. */
interface OpenAISubscriptionResponse {
	hard_limit_usd?: number;
	soft_limit_usd?: number;
}

export class OpenAIProvider {
	async getStatus(): Promise<ProviderStatus> {
		const extension = vscode.extensions.getExtension(EXTENSION_ID);

		if (!extension) {
			return notAvailable();
		}

		const token = this.resolveToken();

		if (token === undefined) {
			return { available: true, authenticated: false, budget: null, error: null };
		}

		try {
			const budget = await this.fetchBudget(token, findCodexCli(extension.extensionPath));

			return { available: true, authenticated: true, budget, error: null };
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);

			return { available: true, authenticated: true, budget: null, error: message };
		}
	}

	/**
   * Reads the API key from the auth credentials file in the Codex home
   * directory (`~/.codex/` or `$CODEX_HOME/`).
   * Returns undefined if the file is absent or contains no usable key.
   */
	resolveToken(): string | undefined {
		const codexHome = process.env.CODEX_HOME ?? path.join(os.homedir(), ".codex");
		const authFile = path.join(codexHome, "auth.json");

		try {
			const raw = fs.readFileSync(authFile, "utf8");
			const auth = JSON.parse(raw) as CodexAuth;

			// A ChatGPT sign-in can leave an API key in the file that Codex does not use.
			if (auth?.auth_mode === "chatgpt" && auth.tokens?.access_token) return auth.tokens.access_token;

			if (auth?.OPENAI_API_KEY) return auth.OPENAI_API_KEY;

			if (auth?.tokens?.access_token) return auth.tokens.access_token;
		} catch {
			// File absent or parse error.
		}

		return undefined;
	}

	/** `cliPath` is the `codex` CLI to ask for the limits of a ChatGPT sign-in, if there is one. */
	async fetchBudget(accessToken: string, cliPath?: string): Promise<BudgetInfo> {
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
			const budget = await this.fetchFreshBudget(accessToken, cliPath);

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

	private async fetchFreshBudget(accessToken: string, cliPath: string | undefined): Promise<BudgetInfo> {
		// JWT tokens (Codex OAuth auth_mode) are not valid OpenAI Platform API
		// keys. Codex itself knows the limits that go with them.
		if (isJwt(accessToken)) {
			return this.fetchChatGptBudget(cliPath);
		}

		const now = new Date();
		const fiveHoursAgo = new Date(now.getTime() - 5 * 60 * 60 * 1000);
		const oneWeekAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);

		const subscription = await this.fetchSubscription(accessToken);
		const usageByDay = await this.fetchUsageByDay(accessToken, collectDays(oneWeekAgo, now));

		if (usageByDay === null) return { fiveHour: null, oneWeek: null };

		const costSince = (start: Date): number => {
			let total = 0;

			for (const [day, data] of usageByDay) total += extractOpenAICost(data, day, start, now, now);

			return total;
		};

		return {
			fiveHour: { used: costSince(fiveHoursAgo), limit: subscription?.softLimit ?? null, unit: "usd" },
			oneWeek: { used: costSince(oneWeekAgo), limit: subscription?.hardLimit ?? null, unit: "usd" },
		};
	}

	private async fetchChatGptBudget(cliPath: string | undefined): Promise<BudgetInfo> {
		let failure: unknown;

		if (cliPath) {
			try {
				const limits = await readCodexRateLimits(cliPath);

				return toBudget([limits.primary, limits.secondary].map(fromAppServer), new Date());
			} catch (err) {
				failure = err;
			}
		}

		const recorded = this.readBudgetFromCodexSessions();

		if (recorded && (recorded.fiveHour || recorded.oneWeek)) return recorded;

		if (failure) throw failure;

		// Without a CLI to ask, no recorded limits means Codex has not been used
		// here yet. Report 0% rather than null so the status bar shows
		// "5h: 0% 7d: 0%" the same way Claude does for unused windows.
		return recorded ?? zeroPercentBudget();
	}

	private readBudgetFromCodexSessions(): BudgetInfo | null {
		const codexHome = process.env.CODEX_HOME ?? path.join(os.homedir(), ".codex");
		const sessionsRoot = path.join(codexHome, "sessions");

		// A session has no snapshot until its first response, so the newest file
		// alone is not enough: right after starting one, it would hide the usage.
		for (const { file, mtimeMs } of findRolloutFiles(sessionsRoot).slice(0, MAX_ROLLOUT_FILES)) {
			try {
				const raw = fs.readFileSync(file, "utf8");
				const budget = parseCodexRateLimitsFromRollout(raw, new Date(mtimeMs));

				if (budget) return budget;
			} catch {
				// Unreadable – try the next one.
			}
		}

		return null;
	}

	/** Usage per calendar day, or null when the key has no access to the usage API. */
	private async fetchUsageByDay(
		token: string,
		days: string[],
	): Promise<Map<string, OpenAIUsageResponse> | null> {
		const usage = new Map<string, OpenAIUsageResponse>();

		for (const dateStr of days) {
			const url = `${API_BASE}/v1/usage?date=${dateStr}`;
			const response = await fetchWithRetry(url, { headers: buildHeaders(token) });

			if (!response.ok) {
				// 401/403/404 means the key lacks usage API access – treat as
				// unavailable rather than an error.
				if ([401, 403, 404].includes(response.status)) {
					return null;
				}

				const detail = (await response.text()).slice(0, MAX_ERROR_DETAIL);

				throw new Error(`OpenAI API ${response.status}: ${detail}`);
			}

			usage.set(dateStr, (await response.json()) as OpenAIUsageResponse);
		}

		return usage;
	}

	private async fetchSubscription(
		token: string,
	): Promise<{ softLimit: number | null; hardLimit: number | null } | null> {
		try {
			const url = `${API_BASE}/v1/dashboard/billing/subscription`;
			const response = await fetchWithRetry(url, { headers: buildHeaders(token) });

			if (!response.ok) return null;

			const data = (await response.json()) as OpenAISubscriptionResponse;

			return {
				softLimit: data.soft_limit_usd ?? null,
				hardLimit: data.hard_limit_usd ?? null,
			};
		} catch {
			return null;
		}
	}
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function notAvailable(): ProviderStatus {
	return { available: false, authenticated: false, budget: null, error: null };
}

function zeroPercentBudget(): BudgetInfo {
	return {
		fiveHour: { used: 0, limit: 100, unit: "percent" },
		oneWeek: { used: 0, limit: 100, unit: "percent" },
	};
}

/** Returns true when the token is a JWT (Codex OAuth) rather than an API key. */
function isJwt(token: string): boolean {
	return token.startsWith("eyJ");
}

function buildHeaders(token: string): Record<string, string> {
	return {
		"Content-Type": "application/json",
		Authorization: `Bearer ${token}`,
	};
}

/**
 * Returns an array of YYYY-MM-DD date strings covering all calendar days that
 * overlap with [start, end).
 */
export function collectDays(start: Date, end: Date): string[] {
	const days: string[] = [];
	const cursor = new Date(start);

	cursor.setUTCHours(0, 0, 0, 0);

	const endDay = new Date(end);

	endDay.setUTCHours(0, 0, 0, 0);

	while (cursor <= endDay) {
		days.push(cursor.toISOString().slice(0, 10));
		cursor.setUTCDate(cursor.getUTCDate() + 1);
	}

	return days;
}

/**
 * Converts an OpenAI usage response to an approximate USD cost.
 * For partial days the cost is pro-rated by the fraction of that day that
 * falls within [periodStart, periodEnd]. Of a day still in progress at `now`,
 * only the elapsed part counts as the whole: that is when its usage happened.
 */
export function extractOpenAICost(
	data: OpenAIUsageResponse,
	dateStr: string,
	periodStart: Date,
	periodEnd: Date,
	now = new Date(),
): number {
	if (!Array.isArray(data.data) || data.data.length === 0) {
		return 0;
	}

	const dayStart = new Date(`${dateStr}T00:00:00.000Z`);
	const dayEnd = new Date(`${dateStr}T23:59:59.999Z`);

	const overlapStart = periodStart > dayStart ? periodStart : dayStart;
	const overlapEnd = periodEnd < dayEnd ? periodEnd : dayEnd;
	const elapsedEnd = now < dayEnd ? now : dayEnd;
	const elapsedMs = elapsedEnd.getTime() - dayStart.getTime();
	const overlapMs = overlapEnd.getTime() - overlapStart.getTime();

	if (elapsedMs <= 0 || overlapMs <= 0) return 0;

	const ratio = Math.min(1, overlapMs / elapsedMs);

	let dayCost = 0;

	for (const entry of data.data) {
		const inputCost = ((entry.n_context_tokens_total ?? 0) / 1000) * COST_PER_1K_INPUT;
		const outputCost = ((entry.n_generated_tokens_total ?? 0) / 1000) * COST_PER_1K_OUTPUT;

		dayCost += inputCost + outputCost;
	}

	return dayCost * ratio;
}

/** All session files under `root`, most recently written first. */
function findRolloutFiles(root: string): Array<{ file: string; mtimeMs: number }> {
	if (!fs.existsSync(root)) return [];

	const stack: string[] = [root];

	const files: Array<{ file: string; mtimeMs: number }> = [];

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
				continue;
			}

			if (!entry.isFile() || !entry.name.endsWith(".jsonl")) {
				continue;
			}

			try {
				files.push({ file: fullPath, mtimeMs: fs.statSync(fullPath).mtimeMs });
			} catch {
				// Removed since it was listed.
			}
		}
	}

	return files.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

export function parseCodexRateLimitsFromRollout(raw: string, fallbackTimestamp?: Date): BudgetInfo | null {
	const lines = raw.split("\n").filter(Boolean);

	// Newest snapshot of a model-specific limit, used only without a general one.
	let otherLimit: BudgetInfo | null = null;

	for (let index = lines.length - 1; index >= 0; index--) {
		try {
			const event = JSON.parse(lines[index]) as CodexSessionEvent;

			if (event.type !== "event_msg" || event.payload?.type !== "token_count") {
				continue;
			}

			const snapshot = event.payload.rate_limits;

			if (!snapshot) continue;

			const windows = [snapshot.primary, snapshot.secondary];

			if (!windows.some((window) => typeof window?.window_minutes === "number")) continue;

			const budget = toBudget(windows, parseEventTimestamp(event.timestamp) ?? fallbackTimestamp);

			if (!snapshot.limit_id || snapshot.limit_id === "codex") return budget;

			otherLimit ??= budget;
		} catch {
			// Ignore malformed lines and keep searching backward.
		}
	}

	return otherLimit;
}

function fromAppServer(window: CodexAppServerWindow | null | undefined): CodexRateLimitWindow | null {
	return window
		? { used_percent: window.usedPercent, window_minutes: window.windowDurationMins, resets_at: window.resetsAt }
		: null;
}

function toBudget(windows: Array<CodexRateLimitWindow | null | undefined>, takenAt?: Date): BudgetInfo {
	const present = windows.filter((window): window is CodexRateLimitWindow => Boolean(window));

	return {
		fiveHour: toPercentPeriod(pickRateLimitWindow(present, 300), takenAt),
		oneWeek: toPercentPeriod(pickRateLimitWindow(present, 10080), takenAt),
	};
}

/**
 * Returns the window that lasts about `targetMinutes`, or null. Plans can have
 * just one window, or others (such as monthly), which must not be mislabelled.
 */
function pickRateLimitWindow(
	windows: CodexRateLimitWindow[],
	targetMinutes: number,
): CodexRateLimitWindow | null {
	return windows.find((window) =>
		typeof window.window_minutes === "number"
		&& Math.abs(window.window_minutes - targetMinutes) <= targetMinutes * 0.1,
	) ?? null;
}

function toPercentPeriod(
	window: CodexRateLimitWindow | null,
	snapshotTimestamp?: Date,
): UsagePeriod | null {
	if (!window || typeof window.used_percent !== "number") {
		return null;
	}

	const period: UsagePeriod = { used: window.used_percent, limit: 100, unit: "percent" };
	const resetsAt = parseResetTimestamp(window.resets_at);

	// Codex says when the window resets: until then the snapshot belongs to the
	// current window, however old it is; after that it says nothing about it.
	if (resetsAt) {
		return resetsAt.getTime() > Date.now() ? { ...period, resetsAt } : null;
	}

	// Without a reset time, go by the snapshot's age. Once less than half of the
	// window it was taken in can still be relevant, return null so the status bar
	// shows no data rather than a misleading stale percentage.
	if (snapshotTimestamp && typeof window.window_minutes === "number") {
		const windowMs = window.window_minutes * 60_000;

		if (Date.now() - snapshotTimestamp.getTime() >= windowMs / 2) {
			return null;
		}

		return { ...period, resetsAt: new Date(snapshotTimestamp.getTime() + windowMs) };
	}

	return period;
}

function parseEventTimestamp(value: string | number | undefined): Date | undefined {
	if (value === undefined) return undefined;

	const date = new Date(value);

	if (Number.isNaN(date.getTime())) {
		return undefined;
	}

	return date;
}

function parseResetTimestamp(value: string | number | null | undefined): Date | undefined {
	if (value === undefined || value === null) return undefined;

	const date = typeof value === "number"
		? new Date(value * 1000)
		: new Date(value);

	if (Number.isNaN(date.getTime())) {
		return undefined;
	}

	return date;
}
