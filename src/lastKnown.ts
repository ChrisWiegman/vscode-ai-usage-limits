import { BudgetInfo, UsagePeriod } from "./types";

/** How long the last known usage stays on display while fetching it fails. */
const LAST_KNOWN_MAX_AGE_MS = 60 * 60 * 1000;

/**
 * What can still be shown of `last` when fetching new usage fails, or null.
 * Leaves out windows that have reset since.
 */
export function lastKnownBudget(last: BudgetInfo | null | undefined): BudgetInfo | null {
	if (!last?.fetchedAt) return null;

	const now = Date.now();
	const age = now - last.fetchedAt.getTime();

	if (!(age >= 0 && age <= LAST_KNOWN_MAX_AGE_MS)) return null;

	const current = (period: UsagePeriod | null): UsagePeriod | null =>
		period?.resetsAt && period.resetsAt.getTime() <= now ? null : period;
	const budget = { ...last, fiveHour: current(last.fiveHour), oneWeek: current(last.oneWeek) };

	return isUsable(budget) ? budget : null;
}

/** Whether there is anything to show. */
export function isUsable(budget: BudgetInfo): boolean {
	return hasWindows(budget) || budget.monthlySpend !== undefined;
}

export function hasWindows(budget: BudgetInfo): boolean {
	return budget.fiveHour !== null || budget.oneWeek !== null;
}
