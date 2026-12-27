import * as assert from "assert";
import * as sinon from "sinon";
import * as vscode from "vscode";
import * as extensionModule from "../../src/extension";
import refresher = require("../../src/claudeTokenRefresher");
import sharedCache = require("../../src/sharedCache");
import { StatusBarManager } from "../../src/statusBarManager";
import { AntigravityProvider } from "../../src/providers/antigravityProvider";
import { ClaudeProvider } from "../../src/providers/claudeProvider";
import { OpenAIProvider } from "../../src/providers/openaiProvider";
import { ProviderStatus } from "../../src/types";

const noop = (): void => undefined;

suite("extension activation", () => {
	let sandbox: sinon.SinonSandbox;
	let fakeClock: sinon.SinonFakeTimers;
	let output: FakeOutputChannel;
	let commandHandlers: Map<string, ()=> unknown>;
	let claudeStatus: ProviderStatus;
	let openaiStatus: ProviderStatus;
	let getClaudeStatusStub: sinon.SinonStub;
	let getOpenAIStatusStub: sinon.SinonStub;
	let geminiStatus: ProviderStatus;
	let geminiEnabled: boolean;
	let getGeminiStatusStub: sinon.SinonStub;
	let updateGeminiStub: sinon.SinonStub;
	let updateClaudeStub: sinon.SinonStub;
	let updateOpenAIStub: sinon.SinonStub;
	let setRefreshInfoStub: sinon.SinonStub;
	let onDidChangeFn: (()=> void) | undefined;
	let onDidChangeSessionsFn: (()=> void) | undefined;
	let onDidChangeConfigurationFn: ((event: vscode.ConfigurationChangeEvent)=> unknown) | undefined;
	let onDidChangeWindowStateFn: ((state: { focused: boolean })=> void) | undefined;

	setup(() => {
		sandbox = sinon.createSandbox();
		fakeClock = sinon.useFakeTimers({
			now: new Date("2026-04-11T14:00:00.000Z"),
			shouldAdvanceTime: false,
		});

		output = new FakeOutputChannel();
		commandHandlers = new Map<string, ()=> unknown>();

		claudeStatus = {
			available: true,
			authenticated: true,
			budget: { fiveHour: { used: 12, limit: 100, unit: "percent" }, oneWeek: null },
			error: null,
		};
		openaiStatus = {
			available: true,
			authenticated: true,
			budget: { fiveHour: null, oneWeek: { used: 5, limit: 20, unit: "usd" } },
			error: null,
		};

		geminiStatus = {
			available: true,
			authenticated: true,
			budget: { fiveHour: { used: 5, limit: 100, unit: "percent" }, oneWeek: null },
			error: null,
		};
		geminiEnabled = true;

		sandbox.stub(vscode.window, "createOutputChannel").callsFake(() => output as unknown as vscode.LogOutputChannel);
		sandbox.stub(vscode.window, "createStatusBarItem").returns(new FakeStatusBarItem() as unknown as vscode.StatusBarItem);
		sandbox.stub(vscode.commands, "registerCommand").callsFake((command, callback) => {
			commandHandlers.set(command, callback as ()=> unknown);
			return { dispose: noop };
		});
		sandbox.stub(vscode.env, "openExternal").resolves(true);
		// These events are getters, so stubbing them as methods has no effect.
		onDidChangeFn = undefined;
		onDidChangeSessionsFn = undefined;
		sandbox.stub(vscode.extensions, "onDidChange").get(() => (fn: ()=> void) => {
			onDidChangeFn = fn;
			return { dispose: noop };
		});
		sandbox.stub(vscode.authentication, "onDidChangeSessions").get(() => (fn: ()=> void) => {
			onDidChangeSessionsFn = fn;
			return { dispose: noop };
		});

		sandbox.stub(vscode.window, "onDidChangeWindowState").get(() => (fn: (state: { focused: boolean })=> void) => {
			onDidChangeWindowStateFn = fn;
			return { dispose: noop };
		});

		sandbox.stub(vscode.workspace, "onDidChangeConfiguration").get(() => (fn: typeof onDidChangeConfigurationFn) => {
			onDidChangeConfigurationFn = fn;
			return { dispose: noop };
		});

		sandbox.stub(AntigravityProvider.prototype, "isEnabled").callsFake(() => geminiEnabled);
		getGeminiStatusStub = sandbox.stub(AntigravityProvider.prototype, "getStatus").callsFake(async () => geminiStatus);
		updateGeminiStub = sandbox.stub(StatusBarManager.prototype, "updateGemini");
		getClaudeStatusStub = sandbox.stub(ClaudeProvider.prototype, "getStatus").callsFake(async () => claudeStatus);
		getOpenAIStatusStub = sandbox.stub(OpenAIProvider.prototype, "getStatus").callsFake(async () => openaiStatus);
		updateClaudeStub = sandbox.stub(StatusBarManager.prototype, "updateClaude");
		updateOpenAIStub = sandbox.stub(StatusBarManager.prototype, "updateOpenAI");
		setRefreshInfoStub = sandbox.stub(StatusBarManager.prototype, "setRefreshInfo");
	});

	teardown(() => {
		fakeClock.restore();
		sandbox.restore();
	});

	test("registers commands and refreshes statuses during activation", async () => {
		const context = fakeContext();

		await extensionModule.activate(context);

		assert.ok(commandHandlers.has("ai-limits.showOutput"));
		assert.ok(commandHandlers.has("ai-limits.openClaudeSettings"));
		assert.ok(commandHandlers.has("ai-limits.openOpenAISettings"));
		assert.strictEqual(getClaudeStatusStub.callCount, 1);
		assert.strictEqual(getOpenAIStatusStub.callCount, 1);
		// call 1 = loading state shown immediately; call 2 = after refresh completes
		assert.strictEqual(updateClaudeStub.callCount, 2);
		assert.strictEqual(updateOpenAIStub.callCount, 2);
		assert.deepStrictEqual(updateClaudeStub.lastCall.args[0], claudeStatus);
		assert.deepStrictEqual(updateOpenAIStub.lastCall.args[0], openaiStatus);
		assert.strictEqual(setRefreshInfoStub.callCount, 1);
		assert.ok(context.subscriptions.length >= 5, "expected output, status bar, commands, timer, and listeners");
	});

	test("opens the correct external URLs and shows output channel from commands", async () => {
		await extensionModule.activate(fakeContext());

		await commandHandlers.get("ai-limits.openClaudeSettings")?.();
		await commandHandlers.get("ai-limits.openOpenAISettings")?.();
		commandHandlers.get("ai-limits.showOutput")?.();

		const openExternalStub = vscode.env.openExternal as sinon.SinonStub;
		assert.strictEqual(openExternalStub.callCount, 2);
		assert.strictEqual(openExternalStub.firstCall.firstArg.toString(), "https://claude.ai/settings/usage");
		assert.strictEqual(openExternalStub.secondCall.firstArg.toString(), "https://chatgpt.com/codex/settings/usage");
		assert.strictEqual(output.showCallCount, 1);
	});

	test("logs provider errors, including rejected refreshes, to the output channel", async () => {
		claudeStatus = { available: true, authenticated: true, budget: null, error: "rate limited" };
		getOpenAIStatusStub.restore();
		getOpenAIStatusStub = sandbox.stub(OpenAIProvider.prototype, "getStatus").rejects(new Error("boom"));

		await extensionModule.activate(fakeContext());

		assert.ok(output.lines.some((line) => line.includes("Claude error: rate limited")), output.lines.join("\n"));
		assert.ok(output.lines.some((line) => line.includes("Codex error: boom")), output.lines.join("\n"));
		// call 1 = loading state; call 2 = after refresh with actual error
		assert.strictEqual(updateOpenAIStub.callCount, 2);
		assert.strictEqual(updateOpenAIStub.lastCall.args[0].error, "boom");
		assert.strictEqual(updateOpenAIStub.lastCall.args[0].authenticated, true, "an error is not a missing login");
	});

	test("records refresh timing during activation", async () => {
		await extensionModule.activate(fakeContext());
		assert.strictEqual(setRefreshInfoStub.callCount, 1);
		const [last, next] = setRefreshInfoStub.firstCall.args as [Date, Date];
		assert.strictEqual(next.getTime() - last.getTime(), 5 * 60 * 1000);
	});

	test("runs the periodic refresh and clears the timer on dispose", async () => {
		const context = fakeContext();

		await extensionModule.activate(context);
		await fakeClock.tickAsync(5 * 60 * 1000);

		assert.strictEqual(getClaudeStatusStub.callCount, 2);
		assert.strictEqual(getOpenAIStatusStub.callCount, 2);

		for (const subscription of context.subscriptions) {
			if (typeof (subscription as { dispose?: unknown }).dispose === "function") {
				(subscription as { dispose(): void }).dispose();
			}
		}

		await fakeClock.tickAsync(5 * 60 * 1000);
		assert.strictEqual(getClaudeStatusStub.callCount, 2, "timer should not fire after disposal");
		assert.strictEqual(getOpenAIStatusStub.callCount, 2, "timer should not fire after disposal");
	});

	test("schedules a startup retry when Claude companion extension is not yet registered", async () => {
		claudeStatus = { available: false, authenticated: false, budget: null, error: null };

		const context = fakeContext();
		await extensionModule.activate(context);

		assert.strictEqual(getClaudeStatusStub.callCount, 1);

		await fakeClock.tickAsync(10_000);

		assert.strictEqual(getClaudeStatusStub.callCount, 2, "retry should fire after 10s");
		assert.strictEqual(getOpenAIStatusStub.callCount, 2, "retry fires for both providers");
	});

	test("schedules a startup retry when Codex companion extension is not yet registered", async () => {
		openaiStatus = { available: false, authenticated: false, budget: null, error: null };

		const context = fakeContext();
		await extensionModule.activate(context);

		assert.strictEqual(getOpenAIStatusStub.callCount, 1);

		await fakeClock.tickAsync(10_000);

		assert.strictEqual(getOpenAIStatusStub.callCount, 2, "retry should fire after 10s");
		assert.strictEqual(getClaudeStatusStub.callCount, 2, "retry fires for both providers");
	});

	test("does not schedule a startup retry when both providers are available", async () => {
		// Both claudeStatus and openaiStatus default to available: true in setup.
		await extensionModule.activate(fakeContext());

		assert.strictEqual(getClaudeStatusStub.callCount, 1);

		await fakeClock.tickAsync(10_000);

		assert.strictEqual(getClaudeStatusStub.callCount, 1, "no retry when both extensions were found");
		assert.strictEqual(getOpenAIStatusStub.callCount, 1, "no retry when both extensions were found");
	});

	test("retries at startup for a missing Antigravity extension unless Gemini is turned off", async () => {
		geminiEnabled = false;
		geminiStatus = { available: false, authenticated: false, budget: null, error: null };
		await extensionModule.activate(fakeContext());
		await fakeClock.tickAsync(10_000);
		assert.strictEqual(getGeminiStatusStub.callCount, 1);
		assert.ok(!output.lines.some((line) => line.includes("Gemini")), output.lines.join("\n"));

		geminiEnabled = true;
		await extensionModule.activate(fakeContext());
		await fakeClock.tickAsync(10_000);
		assert.strictEqual(getGeminiStatusStub.callCount, 3);
	});

	test("shows Gemini on activation, like the other providers", async () => {
		await extensionModule.activate(fakeContext());

		// call 1 = loading state shown immediately; call 2 = after refresh completes
		assert.strictEqual(updateGeminiStub.callCount, 2);
		assert.deepStrictEqual(updateGeminiStub.lastCall.args[0], geminiStatus);
	});

	test("shows Gemini as soon as its setting is turned back on", async () => {
		geminiEnabled = false;
		geminiStatus = { available: false, authenticated: false, budget: null, error: null };
		await extensionModule.activate(fakeContext());

		await onDidChangeConfigurationFn!({ affectsConfiguration: () => false });
		assert.strictEqual(getGeminiStatusStub.callCount, 1);

		geminiEnabled = true;
		geminiStatus = claudeStatus;
		await onDidChangeConfigurationFn!({ affectsConfiguration: (section) => section === "ai-limits.antigravity.enabled" });
		assert.deepStrictEqual(updateGeminiStub.lastCall.args[0], geminiStatus);
	});

	test("offers the usage pages of the shown providers only", async () => {
		geminiEnabled = true;
		geminiStatus = claudeStatus;
		openaiStatus = { available: false, authenticated: false, budget: null, error: null };
		await extensionModule.activate(fakeContext());

		const pick = sandbox.stub(vscode.window, "showQuickPick").callsFake(async (items) => (await items)[1]);
		const execute = sandbox.stub(vscode.commands, "executeCommand").resolves();
		await commandHandlers.get("ai-limits.openSettings")!();

		const labels = (pick.firstCall.args[0] as unknown as vscode.QuickPickItem[]).map((item) => item.label);
		assert.deepStrictEqual(labels, ["Claude", "Gemini"]);
		assert.strictEqual(execute.firstCall.firstArg, "ai-limits.openGeminiSettings");
	});

	test("refreshes on auth-session changes, but not extension changes, once all companions are present", async () => {
		await extensionModule.activate(fakeContext());

		onDidChangeFn!();
		await fakeClock.tickAsync(5_000);
		assert.strictEqual(getClaudeStatusStub.callCount, 1);

		onDidChangeSessionsFn!();
		await fakeClock.tickAsync(5_000);
		assert.strictEqual(getClaudeStatusStub.callCount, 2);
	});

	test("shows a provider without waiting for a slow one, which times out as an error", async () => {
		getClaudeStatusStub.callsFake(() => new Promise(noop));

		const activation = extensionModule.activate(fakeContext());
		await fakeClock.tickAsync(0);
		assert.deepStrictEqual(updateOpenAIStub.lastCall.args[0], openaiStatus);
		assert.strictEqual(updateClaudeStub.callCount, 1, "still loading");

		await fakeClock.tickAsync(60_000);
		await activation;
		const status = updateClaudeStub.lastCall.args[0] as ProviderStatus;
		assert.strictEqual(status.error, "Claude usage timed out after 60s");
		assert.strictEqual(status.authenticated, true);
	});

	test("checks for a sign-in when the window gets focus, only while signed out", async () => {
		openaiStatus = { available: true, authenticated: false, budget: null, error: null };
		await extensionModule.activate(fakeContext());

		onDidChangeWindowStateFn!({ focused: false });
		await fakeClock.tickAsync(5_000);
		assert.strictEqual(getOpenAIStatusStub.callCount, 1);

		openaiStatus = { ...openaiStatus, authenticated: true };
		onDidChangeWindowStateFn!({ focused: true });
		await fakeClock.tickAsync(5_000);
		assert.strictEqual(getOpenAIStatusStub.callCount, 2);

		onDidChangeWindowStateFn!({ focused: true });
		await fakeClock.tickAsync(5_000);
		assert.strictEqual(getOpenAIStatusStub.callCount, 2, "signed in now");
	});

	test("checks for an Antigravity sign-in when the window gets focus", async () => {
		geminiStatus = { available: true, authenticated: false, budget: null, error: null };
		await extensionModule.activate(fakeContext());

		geminiStatus = claudeStatus;
		onDidChangeWindowStateFn!({ focused: true });
		await fakeClock.tickAsync(5_000);
		assert.strictEqual(getGeminiStatusStub.callCount, 2);
		assert.deepStrictEqual(updateGeminiStub.lastCall.args[0], claudeStatus);
	});

	test("catches up on focus after the computer slept, and polls 5 minutes after that", async () => {
		await extensionModule.activate(fakeContext());

		// The clock moves on, but timers do not.
		fakeClock.setSystemTime(Date.now() + 60 * 60 * 1000);
		onDidChangeWindowStateFn!({ focused: true });
		await fakeClock.tickAsync(0);
		assert.strictEqual(getClaudeStatusStub.callCount, 2);
		const next = setRefreshInfoStub.lastCall.args[1] as Date;
		assert.strictEqual(next.getTime() - Date.now(), 5 * 60 * 1000);

		await fakeClock.tickAsync(5 * 60 * 1000 - 1);
		assert.strictEqual(getClaudeStatusStub.callCount, 2);
		await fakeClock.tickAsync(1);
		assert.strictEqual(getClaudeStatusStub.callCount, 3);
	});

	test("Refresh Now clears cache and token cooldown after an in-flight refresh settles", async () => {
		let answer: (status: ProviderStatus)=> void = noop;
		getClaudeStatusStub.onFirstCall().callsFake(() => new Promise((resolve) => {
			answer = resolve;
		}));
		const clearCacheStub = sandbox.stub(sharedCache, "clearCache");
		const resetCooldownStub = sandbox.stub(refresher, "resetRefreshCooldown");
		const activation = extensionModule.activate(fakeContext());
		await fakeClock.tickAsync(0);

		const manual = commandHandlers.get("ai-limits.refresh")!();
		await fakeClock.tickAsync(0);
		assert.strictEqual(clearCacheStub.callCount, 0, "waits for in-flight refresh before clearing cache");
		answer(claudeStatus);
		await activation;
		await manual;

		assert.strictEqual(clearCacheStub.callCount, 1);
		assert.strictEqual(resetCooldownStub.callCount, 1);
		assert.strictEqual(getClaudeStatusStub.callCount, 2);
	});

	test("ignores a refresh that finishes after deactivation", async () => {
		let answer: (status: ProviderStatus)=> void = noop;
		getClaudeStatusStub.callsFake(() => new Promise((resolve) => {
			answer = resolve;
		}));
		const context = fakeContext();
		const activation = extensionModule.activate(context);
		await fakeClock.tickAsync(0);

		for (const subscription of context.subscriptions) subscription.dispose();
		const lineCount = output.lines.length;
		answer(claudeStatus);
		await activation;

		assert.strictEqual(updateClaudeStub.callCount, 1, "only the loading state");
		assert.strictEqual(output.lines.length, lineCount);
		await fakeClock.tickAsync(5 * 60 * 1000);
		assert.strictEqual(getClaudeStatusStub.callCount, 1);
	});

	test("cancels the startup retry on dispose", async () => {
		claudeStatus = { available: false, authenticated: false, budget: null, error: null };

		const context = fakeContext();
		await extensionModule.activate(context);

		for (const subscription of context.subscriptions) {
			if (typeof (subscription as { dispose?: unknown }).dispose === "function") {
				(subscription as { dispose(): void }).dispose();
			}
		}

		await fakeClock.tickAsync(10_000);

		assert.strictEqual(getClaudeStatusStub.callCount, 1, "retry should not fire after disposal");
	});

	test("cancels the debounce timer on dispose so it does not update disposed status bar items", async () => {
		// Extension changes only matter while a companion is missing.
		openaiStatus = { available: false, authenticated: false, budget: null, error: null };
		const context = fakeContext();
		await extensionModule.activate(context);

		// Simulate an extension change event that starts the 5-second debounce window.
		onDidChangeFn!();

		// Dispose all subscriptions immediately — simulates deactivation or host
		// reload while a debounce is still pending.
		for (const subscription of context.subscriptions) {
			if (typeof (subscription as { dispose?: unknown }).dispose === "function") {
				(subscription as { dispose(): void }).dispose();
			}
		}

		// Advance past the 5-second debounce window; the cancelled timer must not fire.
		await fakeClock.tickAsync(5_000);

		assert.strictEqual(getClaudeStatusStub.callCount, 1, "debounce must not fire after dispose");
		assert.strictEqual(getOpenAIStatusStub.callCount, 1, "debounce must not fire after dispose");
	});
});

function fakeContext(): vscode.ExtensionContext {
	return {
		subscriptions: [],
	} as unknown as vscode.ExtensionContext;
}

class FakeOutputChannel {
	readonly lines: string[] = [];
	showCallCount = 0;

	appendLine(value: string): void {
		this.lines.push(value);
	}

	show(): void {
		this.showCallCount += 1;
	}

	dispose = noop;
}

class FakeStatusBarItem {
	text = "";
	tooltip: string | vscode.MarkdownString = "";
	command: string | vscode.Command | undefined;

	show = noop;
	hide = noop;
	dispose = noop;
}
