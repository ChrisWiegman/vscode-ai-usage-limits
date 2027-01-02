import * as assert from "assert";
import * as vscode from "vscode";
import * as sinon from "sinon";
import { StatusBarManager } from "../../src/statusBarManager";
import { ProviderStatus } from "../../src/types";

suite("StatusBarManager", () => {
	let manager: StatusBarManager;
	let item: FakeStatusBarItem;
	let createStub: sinon.SinonStub;

	setup(() => {
		item = new FakeStatusBarItem();
		createStub = sinon.stub(vscode.window, "createStatusBarItem").returns(item as unknown as vscode.StatusBarItem);

		manager = new StatusBarManager(
			"ai-limits.showOutput",
			"ai-limits.openClaudeSettings",
			"ai-limits.openOpenAISettings",
			"ai-limits.openSettings",
			"ai-limits.openGeminiSettings",
		);
	});

	teardown(() => {
		createStub.restore();
		manager.dispose();
	});

	// -------------------------------------------------------------------------
	// updateClaude
	// -------------------------------------------------------------------------

	test("hides item when both extensions are not available", () => {
		manager.updateClaude(notAvailable());
		manager.updateOpenAI(notAvailable());
		assert.ok(item.hidden, "item should be hidden");
	});

	test("hides item when Claude is not available and OpenAI has not reported yet", () => {
		manager.updateClaude(notAvailable());
		assert.ok(item.hidden, "item should be hidden");
	});

	test("shows login prompt when Claude is not authenticated", () => {
		manager.updateClaude({ available: true, authenticated: false, budget: null, error: null });
		assert.ok(!item.hidden);
		assert.ok(item.text.includes("Please log in"), `expected "Please log in" in "${item.text}"`);
		assert.ok(!item.text.includes("Claude"), `did not expect full label in "${item.text}"`);
		assert.strictEqual(item.command, "ai-limits.openClaudeSettings");
	});

	test("shows error state when Claude has an error", () => {
		manager.updateClaude({ available: true, authenticated: true, budget: null, error: "timeout" });
		assert.ok(!item.hidden);
		assert.ok(item.text.includes("error"), `expected "error" in "${item.text}"`);
		assert.ok(!item.text.includes("Claude"), `did not expect full label in "${item.text}"`);
		assert.strictEqual(item.command, "ai-limits.showOutput");
	});

	test("shows budget amounts when Claude is fully loaded", () => {
		manager.updateClaude({
			available: true,
			authenticated: true,
			error: null,
			budget: {
				fiveHour: { used: 0.1234, limit: null },
				oneWeek: { used: 1.5678, limit: 10 },
			},
		});
		assert.ok(!item.hidden);
		assert.ok(item.text.includes("5h: $0.12"), `"5h" cost in "${item.text}"`);
		assert.ok(item.text.includes("7d: $1.57"), `"7d" cost in "${item.text}"`);
		assert.ok(!item.text.includes("Claude"), `did not expect full label in "${item.text}"`);
		assert.strictEqual(item.command, "ai-limits.openClaudeSettings");
	});

	test("shows loading spinner when budget is null but authenticated", () => {
		manager.updateClaude({ available: true, authenticated: true, budget: null, error: null });
		assert.ok(!item.hidden);
		assert.ok(item.text.includes("..."), `expected compact loading state in "${item.text}"`);
		assert.ok(!item.text.includes("Claude"), `did not expect full label in "${item.text}"`);
	});

	test("shows no-usage-yet state when both budget windows are missing", () => {
		manager.updateClaude({
			available: true,
			authenticated: true,
			budget: { fiveHour: null, oneWeek: null },
			error: null,
		});
		assert.ok(!item.hidden);
		assert.ok(item.text.includes("No usage yet"), `expected "No usage yet" in "${item.text}"`);
		assert.ok(!item.text.includes("Claude"), `did not expect full label in "${item.text}"`);
		const tooltip = tooltipValue(item.tooltip);
		assert.ok(tooltip.includes("No usage has been recorded yet"), `unexpected tooltip: ${tooltip}`);
	});

	// -------------------------------------------------------------------------
	// updateOpenAI
	// -------------------------------------------------------------------------

	test("hides item when OpenAI is not available and Claude has not reported yet", () => {
		manager.updateOpenAI(notAvailable());
		assert.ok(item.hidden, "item should be hidden");
	});

	test("shows budget amounts when OpenAI is fully loaded", () => {
		manager.updateOpenAI({
			available: true,
			authenticated: true,
			error: null,
			budget: {
				fiveHour: { used: 0.05, limit: null },
				oneWeek: { used: 3.0, limit: 20 },
			},
		});
		assert.ok(!item.hidden);
		assert.ok(item.text.includes("5h: $0.05"), `5h cost in "${item.text}"`);
		assert.ok(item.text.includes("7d: $3.00"), `7d cost in "${item.text}"`);
		assert.ok(!item.text.includes("Codex"), `did not expect full label in "${item.text}"`);
		assert.strictEqual(item.command, "ai-limits.openOpenAISettings");
	});

	test("shows percent format when periods are rate-limit percentages", () => {
		manager.updateOpenAI({
			available: true,
			authenticated: true,
			error: null,
			budget: {
				fiveHour: { used: 3, limit: 100, unit: "percent" },
				oneWeek: { used: 13, limit: 100, unit: "percent" },
			},
		});
		assert.ok(item.text.includes("5h: 3%"), `5h percent in "${item.text}"`);
		assert.ok(item.text.includes("7d: 13%"), `7d percent in "${item.text}"`);
		assert.ok(!item.text.includes("Codex"), `did not expect full label in "${item.text}"`);
	});

	test("shows whichever budget window is available without falling back to no-usage", () => {
		manager.updateOpenAI({
			available: true,
			authenticated: true,
			error: null,
			budget: {
				fiveHour: null,
				oneWeek: { used: 13, limit: 100, unit: "percent" },
			},
		});
		assert.ok(!item.hidden);
		assert.ok(!item.text.includes("No usage yet"), `did not expect no-usage in "${item.text}"`);
		assert.ok(!item.text.includes("5h:"), `did not expect 5h window in "${item.text}"`);
		assert.ok(item.text.includes("7d: 13%"), `expected 7d window in "${item.text}"`);
	});

	test("tooltip shows reset time when resetsAt is provided", () => {
		const resetsAt = new Date(Date.now() + 2 * 60 * 60 * 1000 + 15 * 60 * 1000); // 2h 15m from now
		manager.updateClaude({
			available: true,
			authenticated: true,
			error: null,
			budget: {
				fiveHour: { used: 45, limit: 100, unit: "percent", resetsAt },
				oneWeek: { used: 10, limit: 100, unit: "percent" },
			},
		});
		const tooltip = tooltipValue(item.tooltip);
		assert.ok(tooltip.includes("Resets:"), `expected "Resets:" in tooltip: ${tooltip}`);
		assert.ok(tooltip.includes("in 2h"), `expected relative time in tooltip: ${tooltip}`);
	});

	test("tooltip shows 'soon' instead of 'in 0m' when reset is less than 30 seconds away", () => {
		const resetsAt = new Date(Date.now() + 10_000);
		manager.updateClaude({
			available: true,
			authenticated: true,
			error: null,
			budget: {
				fiveHour: { used: 90, limit: 100, unit: "percent", resetsAt },
				oneWeek: null,
			},
		});
		const tooltip = tooltipValue(item.tooltip);
		assert.ok(tooltip.includes("(soon)"), tooltip);
		assert.ok(!tooltip.includes("in 0m"), tooltip);
	});

	test("tooltip escapes HTML angle brackets and pipes in error messages", () => {
		manager.updateClaude({
			available: true,
			authenticated: true,
			budget: null,
			error: "<html>502 | Bad Gateway</html>",
		});
		const tooltip = tooltipValue(item.tooltip);
		assert.ok(tooltip.includes("\\<html\\>502 \\| Bad Gateway\\</html\\>"), tooltip);
	});

	test("tooltip omits reset time when resetsAt is absent", () => {
		manager.updateClaude({
			available: true,
			authenticated: true,
			error: null,
			budget: {
				fiveHour: { used: 45, limit: 100, unit: "percent" },
				oneWeek: { used: 10, limit: 100, unit: "percent" },
			},
		});
		const tooltip = tooltipValue(item.tooltip);
		assert.ok(!tooltip.includes("Resets:"), `unexpected "Resets:" in tooltip: ${tooltip}`);
	});

	test("tooltips remain untrusted markdown", () => {
		manager.updateClaude({
			available: true,
			authenticated: true,
			error: null,
			budget: {
				fiveHour: { used: 0.5, limit: 10 },
				oneWeek: null,
			},
		});
		assert.ok(item.tooltip instanceof vscode.MarkdownString);
		assert.strictEqual((item.tooltip as vscode.MarkdownString).isTrusted, false);
	});

	// -------------------------------------------------------------------------
	// errors after a successful refresh
	// -------------------------------------------------------------------------

	function percentStatus(fetchedAt: Date, fiveHourReset: Date): ProviderStatus {
		return {
			available: true,
			authenticated: true,
			error: null,
			budget: {
				fiveHour: { used: 40, limit: 100, unit: "percent", resetsAt: fiveHourReset },
				oneWeek: { used: 7, limit: 100, unit: "percent" },
				fetchedAt,
			},
		};
	}

	const failure: ProviderStatus = { available: true, authenticated: true, budget: null, error: "rate limited" };
	const minutesFromNow = (minutes: number) => new Date(Date.now() + minutes * 60_000);

	test("keeps showing the last known usage, marked, when a refresh fails", () => {
		manager.updateClaude(percentStatus(minutesFromNow(-10), minutesFromNow(60)));
		manager.updateClaude(failure);
		manager.updateClaude(failure);

		assert.strictEqual(item.text, "✳ 5h: 40% 7d: 7% ⚠");
		assert.strictEqual(item.command, "ai-limits.showOutput");
		const tooltip = tooltipValue(item.tooltip);
		assert.ok(tooltip.includes("rate limited") && tooltip.includes("last known usage"), tooltip);
	});

	test("does not show the usage of one account for another, also after a failure without an account", () => {
		const usage = { ...percentStatus(minutesFromNow(-10), minutesFromNow(60)), accountKey: "a" };

		manager.updateClaude(usage);
		manager.updateClaude({ ...failure, accountKey: "a" });
		assert.strictEqual(item.text, "✳ 5h: 40% 7d: 7% ⚠");
		manager.updateClaude(failure);
		assert.strictEqual(item.text, "✳ 5h: 40% 7d: 7% ⚠", "such as a timeout");
		manager.updateClaude({ ...failure, accountKey: "b" });
		assert.strictEqual(item.text, "✳ error");
	});

	test("shows the monthly spend of an account without windows, also after a failed refresh", () => {
		manager.updateClaude({
			available: true,
			authenticated: true,
			error: null,
			budget: {
				fiveHour: null,
				oneWeek: null,
				monthlySpend: { used: 1310, limit: 2000, currency: "USD" },
				fetchedAt: minutesFromNow(-1),
			},
		});
		assert.strictEqual(item.text, "✳ mo: 66%");
		const tooltip = tooltipValue(item.tooltip).replace(/\\/g, "");
		assert.ok(tooltip.includes("$1,310.00 of $2,000.00 (65.5%), $690.00 left"), tooltip);
		assert.ok(!tooltip.includes("unavailable"), tooltip);

		manager.updateClaude(failure);
		assert.strictEqual(item.text, "✳ mo: 66% ⚠");
	});

	test("shows the amount when there is no limit, and leaves out unused extra usage next to the windows", () => {
		const status = percentStatus(minutesFromNow(-1), minutesFromNow(60));
		const update = (used: number) => manager.updateClaude({
			...status,
			budget: { ...status.budget!, monthlySpend: { used, limit: null, currency: "USD" } },
		});

		update(12.5);
		assert.strictEqual(item.text, "✳ 5h: 40% 7d: 7% mo: $12.50");
		update(0);
		assert.strictEqual(item.text, "✳ 5h: 40% 7d: 7%");
	});

	test("does not keep a window that has reset, or usage older than an hour", () => {
		manager.updateClaude(percentStatus(minutesFromNow(-10), minutesFromNow(-1)));
		manager.updateClaude(failure);
		assert.strictEqual(item.text, "✳ 7d: 7% ⚠");

		manager.updateClaude(percentStatus(minutesFromNow(-61), minutesFromNow(60)));
		manager.updateClaude(failure);
		assert.strictEqual(item.text, "✳ error");
	});

	test("tooltip gives the time the data was fetched, not when it was read from the cache", () => {
		manager.setRefreshInfo(new Date(2026, 0, 1, 15, 4), new Date(2026, 0, 1, 15, 9));
		manager.updateClaude(percentStatus(new Date(2026, 0, 1, 15, 1), minutesFromNow(60)));
		const tooltip = tooltipValue(item.tooltip);
		assert.ok(tooltip.includes("Updated: Jan 1 at 3:01 PM · Next refresh: 3:09 PM"), tooltip);
	});

	// -------------------------------------------------------------------------
	// combined rendering
	// -------------------------------------------------------------------------

	test("shows both providers when both are available", () => {
		manager.updateClaude({
			available: true,
			authenticated: true,
			error: null,
			budget: { fiveHour: { used: 10, limit: 100, unit: "percent" }, oneWeek: null },
		});
		manager.updateOpenAI({
			available: true,
			authenticated: true,
			error: null,
			budget: { fiveHour: null, oneWeek: { used: 5, limit: 20, unit: "usd" } },
		});
		assert.ok(!item.hidden);
		assert.ok(item.text.includes("5h: 10%"), `expected Claude 5h in "${item.text}"`);
		assert.ok(item.text.includes("7d: $5.00"), `expected OpenAI 7d in "${item.text}"`);
	});

	test("shows only OpenAI when Claude becomes unavailable", () => {
		manager.updateClaude({ available: false, authenticated: false, budget: null, error: null });
		manager.updateOpenAI({
			available: true,
			authenticated: true,
			error: null,
			budget: { fiveHour: { used: 3, limit: 100, unit: "percent" }, oneWeek: null },
		});
		assert.ok(!item.hidden);
		assert.ok(item.text.includes("5h: 3%"), `expected OpenAI data in "${item.text}"`);
	});

	test("shows Gemini alone with its own command, and after the others with the menu", () => {
		const gemini = percentStatus(minutesFromNow(-1), minutesFromNow(60));

		manager.updateClaude(notAvailable());
		manager.updateOpenAI(notAvailable());
		manager.updateGemini(gemini);
		assert.strictEqual(item.text, "✦ 5h: 40% 7d: 7%");
		assert.strictEqual(item.command, "ai-limits.openGeminiSettings");

		manager.updateClaude(gemini);
		manager.updateOpenAI(gemini);
		assert.strictEqual(item.text, "✳ 5h: 40% 7d: 7%  ◎ 5h: 40% 7d: 7%  ✦ 5h: 40% 7d: 7%");
		assert.strictEqual(item.command, "ai-limits.openSettings");
		const headings = tooltipValue(item.tooltip).match(/### \w+/g);
		assert.deepStrictEqual(headings, ["### Claude", "### Codex", "### Gemini"]);

		manager.updateGemini(failure);
		assert.strictEqual(item.command, "ai-limits.showOutput");
	});

	// -------------------------------------------------------------------------
	// dispose
	// -------------------------------------------------------------------------

	test("dispose calls dispose on the status bar item", () => {
		manager.dispose();
		assert.ok(item.disposed, "item should be disposed");
	});
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function notAvailable(): ProviderStatus {
	return { available: false, authenticated: false, budget: null, error: null };
}

function tooltipValue(tooltip: string | vscode.MarkdownString): string {
	if (typeof tooltip === "string") return tooltip;
	return tooltip.value;
}

class FakeStatusBarItem {
	text = "";
	tooltip: string | vscode.MarkdownString = "";
	command: string | vscode.Command | undefined;
	hidden = true;
	disposed = false;

	show() {
		this.hidden = false;
	}
	hide() {
		this.hidden = true;
	}
	dispose() {
		this.disposed = true;
	}
}
