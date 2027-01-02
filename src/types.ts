/**
 * Usage data for a single time window (e.g. last 5 hours or last 7 days).
 */
export interface UsagePeriod {
	/** Value used during this window (USD or percent depending on `unit`). */
	used: number;
	/** Budget limit for this window, or null if no limit is set. */
	limit: number | null;
	/** Display unit for `used`/`limit`. */
	unit?: "usd" | "percent";
	/** When this usage window resets, if known. */
	resetsAt?: Date;
}

/**
 * Spending so far this month, on accounts billed by usage (such as Claude
 * Enterprise) or with paid extra usage turned on.
 */
export interface MonthlySpend {
	/** Amount spent, in whole units of `currency` (dollars, not cents). */
	used: number;
	/** The spending limit in the same unit, or null if none is set. */
	limit: number | null;
	/** ISO 4217 code, or "credits" for accounts that are billed in credits. */
	currency: string;
}

/**
 * Budget information returned by a provider.
 */
export interface BudgetInfo {
	fiveHour: UsagePeriod | null;
	oneWeek: UsagePeriod | null;
	/** Absent when the account has no monthly spending to report. */
	monthlySpend?: MonthlySpend;
	/** When this data was fetched from its source (not when it was read from the cache). */
	fetchedAt?: Date;
}

/** Upper bound for getting one provider's status. Has to leave room for renewing
 *  an expired Claude token before the usage request itself. */
export const PROVIDER_TIMEOUT_MS = 60_000;

/**
 * The full status of a single AI service provider.
 */
export interface ProviderStatus {
	/** Whether the companion extension is installed. */
	available: boolean;
	/** Whether a valid auth session was found. */
	authenticated: boolean;
	/** Fetched budget data, or null while loading / on error. When `error` is also set, this is the last known data. */
	budget: BudgetInfo | null;
	/** Human-readable error message, or null when healthy. */
	error: string | null;
	/** Tells accounts apart, as a hash. Absent when it is not known which account this is about. */
	accountKey?: string;
}
