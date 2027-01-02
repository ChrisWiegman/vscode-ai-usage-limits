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
 * itself is asked for the rate limits (see codexRateLimits.ts). Without a CLI to
 * ask, those that it recorded in its session files are used.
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
import { RateLimitError, fetchWithRetry, readJsonObject } from "../fetchWithRetry";
import { DEFAULT_BACKOFF_MS, getRateLimitBackoff, readCache, readLastKnown, tokenKey, writeCache, writeRateLimitBackoff } from "../sharedCache";
import { BudgetInfo, ProviderStatus, UsagePeriod } from "../types";
import { hasNotStarted } from "../usageWindow";

const EXTENSION_ID = "openai.chatgpt";
const API_BASE = "https://api.openai.com";

/** How much of an error response to show. */
const MAX_ERROR_DETAIL = 300;

/** Shown when OpenAI says that the stored API key is not valid. */
const REJECTED_KEY_MESSAGE = "OpenAI rejected the API key. It may have been revoked: sign in to Codex again with a valid key.";

/** Approximate cost per 1 000 tokens (GPT-4o list pricing). */
const COST_PER_1K_INPUT = 0.005;
const COST_PER_1K_OUTPUT = 0.015;

/** How many session files to search for a rate-limit snapshot, newest first. */
const MAX_ROLLOUT_FILES = 20;

/** Maximum concurrent daily requests to OpenAI's legacy usage endpoint. */
const USAGE_FETCH_CONCURRENCY = 4;

/** Shape of the Codex auth credentials file. */
interface CodexAuth {
	auth_mode?: string;
	OPENAI_API_KEY?: string;
	tokens?: { access_token?: string; account_id?: string };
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

export class OpenAIProvider {
	async getStatus(): Promise<ProviderStatus> {
		const extension = vscode.extensions.getExtension(EXTENSION_ID);

		if (!extension) {
			return notAvailable();
		}

		const auth = readCodexAuth();
		const token = selectToken(auth);

		if (token === undefined) {
			return { available: true, authenticated: false, budget: null, error: null };
		}

		const accountKey = codexAccountKey(token, auth?.tokens?.account_id);

		try {
			const budget = await this.fetchBudget(token, findCodexCli(extension.extensionPath));

			return { available: true, authenticated: true, budget, error: null, accountKey };
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);

			return { available: true, authenticated: true, budget: readLastKnown(tokenKey(token)), error: message, accountKey };
		}
	}

	/**
   * Reads the API key from the auth credentials file in the Codex home
   * directory (`~/.codex/` or `$CODEX_HOME/`).
   * Returns undefined if the file is absent or contains no usable key.
   */
	resolveToken(): string | undefined {
		return selectToken(readCodexAuth());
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

			return { fetchedAt: new Date(), ...budget };
		} catch (err) {
			if (err instanceof RateLimitError) {
				const until = err.retryAfter ?? new Date(Date.now() + DEFAULT_BACKOFF_MS);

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

		const usageByDay = await this.fetchUsageByDay(accessToken, collectDays(oneWeekAgo, now));

		if (usageByDay === null) return { fiveHour: null, oneWeek: null };

		const costSince = (start: Date): number => {
			let total = 0;

			for (const [day, data] of usageByDay) total += extractOpenAICost(data, day, start, now, now);

			return total;
		};

		return {
			fiveHour: { used: costSince(fiveHoursAgo), limit: null, unit: "usd" },
			oneWeek: { used: costSince(oneWeekAgo), limit: null, unit: "usd" },
		};
	}

	private async fetchChatGptBudget(cliPath: string | undefined): Promise<BudgetInfo> {
		// When this fails, the limits in the session files are no substitute: they can
		// be older than the last known usage, or from another account.
		if (cliPath) {
			const limits = await readCodexRateLimits(cliPath);

			return toBudget([limits.primary, limits.secondary].map(fromAppServer));
		}

		// No recorded limits means Codex has not been used here yet. Report 0%
		// rather than null so the status bar shows "5h: 0% 7d: 0%" the same way
		// Claude does for unused windows.
		return (await this.readBudgetFromCodexSessions()) ?? zeroPercentBudget();
	}

	private async readBudgetFromCodexSessions(): Promise<BudgetInfo | null> {
		const codexHome = codexHomeDir();
		const sessionsRoot = path.join(codexHome, "sessions");

		// Newest snapshot of a model-specific limit, used only without a general one.
		let otherLimit: BudgetInfo | null = null;

		// A session has no snapshot until its first response, so the newest file
		// alone is not enough: right after starting one, it would hide the usage.
		for (const { file, mtimeMs } of (await findRolloutFiles(sessionsRoot)).slice(0, MAX_ROLLOUT_FILES)) {
			try {
				const raw = await fs.promises.readFile(file, "utf8");
				const snapshot = findRateLimitSnapshot(raw, new Date(mtimeMs));

				if (snapshot?.isGeneral) return snapshot.budget;

				otherLimit ??= snapshot?.budget ?? null;
			} catch {
				// Unreadable – try the next one.
			}
		}

		return otherLimit;
	}

	/** Usage per calendar day, or null when the key has no access to the usage API. */
	private async fetchUsageByDay(
		token: string,
		days: string[],
	): Promise<Map<string, OpenAIUsageResponse> | null> {
		const usage = new Map<string, OpenAIUsageResponse>();

		for (let i = 0; i < days.length; i += USAGE_FETCH_CONCURRENCY) {
			const batch = days.slice(i, i + USAGE_FETCH_CONCURRENCY);
			const results = await Promise.all(
				batch.map(async (dateStr): Promise<[string, OpenAIUsageResponse | null]> => {
					const url = `${API_BASE}/v1/usage?date=${dateStr}`;
					const response = await fetchWithRetry(url, { headers: buildHeaders(token) });

					if (!response.ok) {
						if (response.status === 401 && await isInvalidKeyAnswer(response)) {
							throw new Error(REJECTED_KEY_MESSAGE);
						}

						// 401/403/404 otherwise means the key lacks usage API access – treat as
						// unavailable rather than an error.
						if ([401, 403, 404].includes(response.status)) {
							await response.body?.cancel().catch(() => undefined);

							return [dateStr, null];
						}

						throw new Error(`OpenAI API returned HTTP ${response.status}${await readErrorDetail(response)}`);
					}

					return [dateStr, await readJsonObject<OpenAIUsageResponse>(response, url)];
				}),
			);

			for (const [dateStr, data] of results) {
				if (data === null) return null;

				usage.set(dateStr, data);
			}
		}

		return usage;
	}
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function notAvailable(): ProviderStatus {
	return { available: false, authenticated: false, budget: null, error: null };
}

/** Codex's own directory: `$CODEX_HOME`, or `~/.codex`. Like Codex, takes an empty value as unset. */
function codexHomeDir(): string {
	return process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
}

function readCodexAuth(): CodexAuth | null {
	try {
		return JSON.parse(fs.readFileSync(path.join(codexHomeDir(), "auth.json"), "utf8")) as CodexAuth | null;
	} catch {
		// File absent or parse error.
		return null;
	}
}

function selectToken(auth: CodexAuth | null): string | undefined {
	// A ChatGPT sign-in can leave an API key in the file that Codex does not use.
	if (auth?.auth_mode === "chatgpt" && auth.tokens?.access_token) return auth.tokens.access_token;

	return auth?.OPENAI_API_KEY || auth?.tokens?.access_token || undefined;
}

/**
 * Tells accounts apart, without giving away the token. ChatGPT tokens are renewed
 * now and then, but the workspace and the user in them stay the same.
 */
function codexAccountKey(token: string, accountId: string | undefined): string {
	if (!isJwt(token)) return tokenKey(token);

	let user: string | undefined;

	try {
		const claims = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString()) as { sub?: string } | null;

		user = claims?.sub;
	} catch {
		// Not readable – go by the workspace alone.
	}

	return tokenKey(accountId || user ? `${accountId ?? ""}:${user ?? ""}` : token);
}

/** What OpenAI says about an error, or "" when that is not meant for people. */
async function readErrorDetail(response: Response): Promise<string> {
	const message = (await readError(response))?.message;

	return typeof message === "string" && message ? `: ${message.slice(0, MAX_ERROR_DETAIL)}` : "";
}

/** As opposed to a valid key without access to the usage API, which is a 401 as well. */
async function isInvalidKeyAnswer(response: Response): Promise<boolean> {
	return (await readError(response))?.code === "invalid_api_key";
}

async function readError(response: Response): Promise<{ code?: unknown; message?: unknown } | undefined> {
	try {
		return ((await response.json()) as { error?: { code?: unknown; message?: unknown } } | null)?.error;
	} catch {
		// Not JSON, or not received in time.
		return undefined;
	}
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
		const inputCost = ((entry?.n_context_tokens_total ?? 0) / 1000) * COST_PER_1K_INPUT;
		const outputCost = ((entry?.n_generated_tokens_total ?? 0) / 1000) * COST_PER_1K_OUTPUT;

		dayCost += inputCost + outputCost;
	}

	return dayCost * ratio;
}

/** All session files under `root`, most recently written first. */
async function findRolloutFiles(root: string): Promise<Array<{ file: string; mtimeMs: number }>> {
	const stack: string[] = [root];
	const files: Array<{ file: string; mtimeMs: number }> = [];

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
				continue;
			}

			if (!entry.isFile() || !entry.name.endsWith(".jsonl")) {
				continue;
			}

			try {
				files.push({ file: fullPath, mtimeMs: (await fs.promises.stat(fullPath)).mtimeMs });
			} catch {
				// Removed since it was listed.
			}
		}
	}

	return files.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

export function parseCodexRateLimitsFromRollout(raw: string, fallbackTimestamp?: Date): BudgetInfo | null {
	return findRateLimitSnapshot(raw, fallbackTimestamp)?.budget ?? null;
}

/** The newest limits in a session file, preferably the general ones. */
function findRateLimitSnapshot(
	raw: string,
	fallbackTimestamp?: Date,
): { budget: BudgetInfo; isGeneral: boolean } | null {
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

			const takenAt = parseEventTimestamp(event.timestamp) ?? fallbackTimestamp;
			const budget = { ...toBudget(windows, takenAt), ...(takenAt && { fetchedAt: takenAt }) };

			if (!snapshot.limit_id || snapshot.limit_id === "codex") return { budget, isGeneral: true };

			otherLimit ??= budget;
		} catch {
			// Ignore malformed lines and keep searching backward.
		}
	}

	return otherLimit && { budget: otherLimit, isGeneral: false };
}

function fromAppServer(window: CodexAppServerWindow | null | undefined): CodexRateLimitWindow | null {
	if (!window) return null;

	const { usedPercent, windowDurationMins, resetsAt } = window;
	const resetTime = parseResetTimestamp(resetsAt);
	const notStarted = resetTime && usedPercent !== undefined && typeof windowDurationMins === "number"
		&& hasNotStarted(usedPercent, resetTime, windowDurationMins);

	return { used_percent: usedPercent, window_minutes: windowDurationMins, resets_at: notStarted ? null : resetsAt };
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
