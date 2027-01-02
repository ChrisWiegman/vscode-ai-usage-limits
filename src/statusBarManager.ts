import * as vscode from "vscode";
import { hasWindows, isUsable, lastKnownBudget } from "./lastKnown";
import { MonthlySpend, ProviderStatus, UsagePeriod } from "./types";

const DOLLAR = "$";
const CLAUDE_ICON = "✳";
const CODEX_ICON = "◎";
const GEMINI_ICON = "✦";

/** A provider that is on display. */
interface Shown {
	icon: string;
	label: string;
	command: string;
	status: ProviderStatus;
}

export class StatusBarManager implements vscode.Disposable {
	private readonly item: vscode.StatusBarItem;
	private readonly errorCommand: string;
	private readonly claudeCommand: string;
	private readonly openaiCommand: string;
	private readonly severalCommand: string;
	private readonly geminiCommand: string;
	private lastRefreshed: Date | undefined;
	private nextRefreshAt: Date | undefined;
	private claudeStatus: ProviderStatus | null = null;
	private openaiStatus: ProviderStatus | null = null;
	private geminiStatus: ProviderStatus | null = null;

	/** `severalCommand` is used while more than one provider is shown. */
	constructor(
		errorCommand: string,
		claudeCommand: string,
		openaiCommand: string,
		severalCommand: string,
		geminiCommand: string,
	) {
		this.errorCommand = errorCommand;
		this.claudeCommand = claudeCommand;
		this.openaiCommand = openaiCommand;
		this.severalCommand = severalCommand;
		this.geminiCommand = geminiCommand;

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

	updateGemini(status: ProviderStatus): void {
		this.geminiStatus = withLastKnownBudget(status, this.geminiStatus);

		this.render();
	}

	private render(): void {
		const shown = this.shownProviders();

		if (shown.length === 0) {
			this.item.hide();

			return;
		}

		this.item.text = shown.map(({ icon, status }) => this.buildText(icon, status)).join("  ");
		this.item.tooltip = this.buildCombinedTooltip(shown);
		this.item.command = this.resolveCommand(shown);

		this.item.show();
	}

	private shownProviders(): Shown[] {
		const all = [
			{ icon: CLAUDE_ICON, label: "Claude", command: this.claudeCommand, status: this.claudeStatus },
			{ icon: CODEX_ICON, label: "Codex", command: this.openaiCommand, status: this.openaiStatus },
			{ icon: GEMINI_ICON, label: "Gemini", command: this.geminiCommand, status: this.geminiStatus },
		];

		return all.filter((provider): provider is Shown => provider.status?.available === true);
	}

	private resolveCommand(shown: Shown[]): string {
		if (shown.some(({ status }) => status.error)) {
			return this.errorCommand;
		}

		return shown.length === 1 ? shown[0].command : this.severalCommand;
	}

	private buildCombinedTooltip(shown: Shown[]): vscode.MarkdownString {
		const combined = new vscode.MarkdownString();

		combined.isTrusted = false;
		combined.appendMarkdown(
			shown.map(({ label, status }) => this.buildTooltip(label, status).value).join("\n\n---\n\n"),
		);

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

		if (!isUsable(status.budget)) {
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

		if (!isUsable(status.budget)) {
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
 * such as a rate limit does not hide it. Never that of another account.
 */
function withLastKnownBudget(status: ProviderStatus, previous: ProviderStatus | null): ProviderStatus {
	if (!status.error || status.budget || !previous) return status;

	// A failure such as a timeout does not say which account it is about.
	const accountKey = status.accountKey ?? previous.accountKey;

	if (accountKey !== previous.accountKey && previous.accountKey !== undefined) return status;

	return { ...status, accountKey, budget: lastKnownBudget(previous.budget) };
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
	return text.replace(/[\\`*_{}[\]()#+\-.!<>|]/g, "\\$&");
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function formatResetTime(resetsAt: Date | undefined): string {
	if (!resetsAt) return "";

	const now = Date.now();
	const diff = resetsAt.getTime() - now;
	const totalMinutes = Math.round(diff / 60_000);

	let relative: string;

	if (totalMinutes <= 0) {
		relative = "soon";
	} else {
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
