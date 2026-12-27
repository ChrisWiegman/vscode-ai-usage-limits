import * as vscode from "vscode";
import { BudgetInfo, MonthlySpend, ProviderStatus, UsagePeriod } from "./types";

const DOLLAR = "$";
const CLAUDE_ICON = "✳";
const CODEX_ICON = "◎";

/** How long the last known usage stays on display while fetching it fails. */
const LAST_KNOWN_MAX_AGE_MS = 60 * 60 * 1000;

export class StatusBarManager implements vscode.Disposable {
	private readonly item: vscode.StatusBarItem;
	private readonly errorCommand: string;
	private readonly claudeCommand: string;
	private readonly openaiCommand: string;
	private readonly bothCommand: string;
	private lastRefreshed: Date | undefined;
	private nextRefreshAt: Date | undefined;
	private claudeStatus: ProviderStatus | null = null;
	private openaiStatus: ProviderStatus | null = null;

	constructor(errorCommand: string, claudeCommand: string, openaiCommand: string, bothCommand: string) {
		this.errorCommand = errorCommand;
		this.claudeCommand = claudeCommand;
		this.openaiCommand = openaiCommand;
		this.bothCommand = bothCommand;

		this.item = vscode.window.createStatusBarItem(
			"ai-limits",
			vscode.StatusBarAlignment.Right,
			100,
		);
		this.item.name = "AI Usage Limits";
	}

	setRefreshInfo(last: Date, next: Date): void {
		this.lastRefreshed = last;
		this.nextRefreshAt = next;
	}

	updateClaude(status: ProviderStatus): void {
		this.claudeStatus = withLastKnownBudget(status, this.claudeStatus);

		this.render();
	}

	updateOpenAI(status: ProviderStatus): void {
		this.openaiStatus = withLastKnownBudget(status, this.openaiStatus);

		this.render();
	}

	private render(): void {
		const claudeAvailable = this.claudeStatus !== null && this.claudeStatus.available;
		const openaiAvailable = this.openaiStatus !== null && this.openaiStatus.available;

		if (!claudeAvailable && !openaiAvailable) {
			this.item.hide();

			return;
		}

		const parts: string[] = [];

		if (claudeAvailable) {
			parts.push(this.buildText(CLAUDE_ICON, this.claudeStatus!));
		}

		if (openaiAvailable) {
			parts.push(this.buildText(CODEX_ICON, this.openaiStatus!));
		}

		this.item.text = parts.join("  ");
		this.item.tooltip = this.buildCombinedTooltip(claudeAvailable, openaiAvailable);
		this.item.command = this.resolveCommand(claudeAvailable, openaiAvailable);

		this.item.show();
	}

	private resolveCommand(claudeAvailable: boolean, openaiAvailable: boolean): string {
		const claudeHasError = claudeAvailable && Boolean(this.claudeStatus?.error);
		const openaiHasError = openaiAvailable && Boolean(this.openaiStatus?.error);

		if (claudeHasError || openaiHasError) {
			return this.errorCommand;
		}

		if (claudeAvailable && !openaiAvailable) {
			return this.claudeCommand;
		}

		if (!claudeAvailable && openaiAvailable) {
			return this.openaiCommand;
		}

		return this.bothCommand;
	}

	private buildCombinedTooltip(claudeAvailable: boolean, openaiAvailable: boolean): vscode.MarkdownString {
		if (claudeAvailable && !openaiAvailable) {
			return this.buildTooltip("Claude", this.claudeStatus!);
		}

		if (!claudeAvailable && openaiAvailable) {
			return this.buildTooltip("Codex", this.openaiStatus!);
		}

		const claudeMd = this.buildTooltip("Claude", this.claudeStatus!);
		const openaiMd = this.buildTooltip("Codex", this.openaiStatus!);
		const combined = new vscode.MarkdownString();

		combined.isTrusted = false;

		combined.appendMarkdown(claudeMd.value + "\n\n---\n\n" + openaiMd.value);

		return combined;
	}

	private buildText(icon: string, status: ProviderStatus): string {
		if (!status.authenticated) {
			return `${icon} Please log in`;
		}

		if (status.error && !status.budget) {
			return `${icon} error`;
		}

		if (!status.budget) {
			return `${icon} ...`;
		}

		if (!hasUsableBudget(status)) {
			return `${icon} No usage yet`;
		}

		const parts: string[] = [icon];

		if (status.budget.fiveHour !== null) {
			parts.push(`5h: ${this.formatCompact(status.budget.fiveHour)}`);
		}

		if (status.budget.oneWeek !== null) {
			parts.push(`7d: ${this.formatCompact(status.budget.oneWeek)}`);
		}

		const spend = status.budget.monthlySpend;

		// Next to the 5h/7d windows, extra usage only matters once there is some.
		if (spend && (spend.used > 0 || !hasWindows(status.budget))) {
			parts.push(`mo: ${formatSpendCompact(spend)}`);
		}

		if (status.error) {
			parts.push("⚠");
		}

		return parts.join(" ");
	}

	private buildTooltip(label: string, status: ProviderStatus): vscode.MarkdownString {
		const md = new vscode.MarkdownString();

		md.isTrusted = false;

		if (!status.authenticated) {
			md.appendMarkdown(`**${label}**: Please log in via the companion extension.`);
			return md;
		}

		if (status.error) {
			md.appendMarkdown(`**${label} error:** ${escapeMarkdown(status.error)}`);

			if (!status.budget) return md;

			md.appendMarkdown("\n\nShowing the last known usage.\n\n");
		}

		if (!status.budget) {
			md.appendMarkdown(`**${label}**: Fetching usage…`);
			return md;
		}

		if (!hasUsableBudget(status)) {
			md.appendMarkdown(`**${label}**: No usage has been recorded yet.\n\n`);
			md.appendMarkdown(formatRefreshInfo(status.budget.fetchedAt ?? this.lastRefreshed, this.nextRefreshAt));

			return md;
		}

		md.appendMarkdown(`### ${label} Usage\n\n`);

		const spend = status.budget.monthlySpend;

		if (spend) {
			md.appendMarkdown(`**Monthly spend:** ${escapeMarkdown(formatSpendDetailed(spend))}\n\n`);
		}

		// Accounts billed only by amount do not have the windows at all.
		const showMissingWindows = !spend || hasWindows(status.budget);

		if (status.budget.fiveHour !== null) {
			const value = this.formatDetailed(status.budget.fiveHour);
			const reset = formatResetTime(status.budget.fiveHour.resetsAt);

			md.appendMarkdown(`**Last 5 hours:** ${value}\n\n${reset}`);
		} else if (showMissingWindows) {
			md.appendMarkdown("**Last 5 hours:** unavailable\n\n");
		}

		if (status.budget.oneWeek !== null) {
			const value = this.formatDetailed(status.budget.oneWeek);
			const reset = formatResetTime(status.budget.oneWeek.resetsAt);

			md.appendMarkdown(`**Last 7 days:** ${value}\n\n${reset}`);
		} else if (showMissingWindows) {
			md.appendMarkdown("**Last 7 days:** unavailable\n\n");
		}

		md.appendMarkdown(formatRefreshInfo(status.budget.fetchedAt ?? this.lastRefreshed, this.nextRefreshAt));

		return md;
	}

	private formatCompact(period: UsagePeriod): string {
		if (period.unit === "percent") {
			return `${period.used.toFixed(0)}%`;
		}

		return `${DOLLAR}${period.used.toFixed(2)}`;
	}

	private formatDetailed(period: UsagePeriod): string {
		if (period.unit === "percent") {
			const limit = period.limit !== null ? `/${period.limit.toFixed(0)}%` : "";

			return `${period.used.toFixed(1)}%${limit}`;
		}

		const limit = period.limit !== null ? `/${DOLLAR}${period.limit.toFixed(2)}` : "";

		return `${DOLLAR}${period.used.toFixed(4)}${limit}`;
	}

	dispose(): void {
		this.item.dispose();
	}
}

/**
 * On an error, carries over the usage shown before, so that a passing failure
 * such as a rate limit does not hide it. Leaves out windows that have reset.
 */
function withLastKnownBudget(status: ProviderStatus, previous: ProviderStatus | null): ProviderStatus {
	const last = previous?.budget;

	if (!status.error || status.budget || !last?.fetchedAt) return status;

	const now = Date.now();

	if (now - last.fetchedAt.getTime() > LAST_KNOWN_MAX_AGE_MS) return status;

	const current = (period: UsagePeriod | null): UsagePeriod | null =>
		period?.resetsAt && period.resetsAt.getTime() <= now ? null : period;
	const budget: BudgetInfo = {
		fiveHour: current(last.fiveHour),
		oneWeek: current(last.oneWeek),
		...(last.monthlySpend && { monthlySpend: last.monthlySpend }),
		fetchedAt: last.fetchedAt,
	};
	const carried = { ...status, budget };

	return hasUsableBudget(carried) ? carried : status;
}

/** Clock times rather than "5m ago": the tooltip is not rebuilt when it is opened. */
function formatRefreshInfo(last: Date | undefined, next: Date | undefined): string {
	if (!last) return "";

	const isToday = last.toDateString() === new Date().toDateString();
	const nextText = next ? ` · Next refresh: ${formatClock(next)}` : "";

	return `*Updated: ${isToday ? formatClock(last) : formatDateTime(last)}${nextText}*\n\n`;
}

function formatDateTime(date: Date): string {
	return `${MONTHS[date.getMonth()]} ${date.getDate()} at ${formatClock(date)}`;
}

function formatClock(date: Date): string {
	const hours = date.getHours();
	const minutes = date.getMinutes().toString().padStart(2, "0");

	return `${hours % 12 || 12}:${minutes} ${hours >= 12 ? "PM" : "AM"}`;
}

function hasUsableBudget(status: ProviderStatus): boolean {
	return Boolean(status.budget && (hasWindows(status.budget) || status.budget.monthlySpend));
}

function hasWindows(budget: BudgetInfo): boolean {
	return budget.fiveHour !== null || budget.oneWeek !== null;
}

function formatSpendCompact(spend: MonthlySpend): string {
	return spend.limit === null ? formatAmount(spend.used, spend.currency) : `${spendPercent(spend.used, spend.limit).toFixed(0)}%`;
}

function formatSpendDetailed({ used, limit, currency }: MonthlySpend): string {
	if (limit === null) return `${formatAmount(used, currency)} (no limit)`;

	const left = formatAmount(Math.max(0, limit - used), currency);

	return `${formatAmount(used, currency)} of ${formatAmount(limit, currency)} (${spendPercent(used, limit).toFixed(1)}%), ${left} left`;
}

function spendPercent(used: number, limit: number): number {
	return limit > 0 ? (used / limit) * 100 : 100;
}

function formatAmount(amount: number, currency: string): string {
	return currency === "credits"
		? `${amount.toLocaleString("en-US", { maximumFractionDigits: 2 })} credits`
		: amount.toLocaleString("en-US", { style: "currency", currency });
}

function escapeMarkdown(text: string): string {
	return text.replace(/[\\`*_{}[\]()#+\-.!]/g, "\\$&");
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function formatResetTime(resetsAt: Date | undefined): string {
	if (!resetsAt) return "";

	const now = Date.now();
	const diff = resetsAt.getTime() - now;

	let relative: string;

	if (diff <= 0) {
		relative = "soon";
	} else {
		const totalMinutes = Math.round(diff / 60_000);
		const days = Math.floor(totalMinutes / 1440);
		const hours = Math.floor((totalMinutes % 1440) / 60);
		const minutes = totalMinutes % 60;

		if (days > 0) {
			relative = `in ${days}d ${hours}h`;
		} else if (hours > 0) {
			relative = `in ${hours}h ${minutes}m`;
		} else {
			relative = `in ${minutes}m`;
		}
	}

	return `**Resets:** ${formatDateTime(resetsAt)} (${relative})\n\n`;
}
