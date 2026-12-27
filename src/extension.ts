import * as vscode from "vscode";
import { resetRefreshCooldown } from "./claudeTokenRefresher";
import { ANTIGRAVITY_SETTING, AntigravityProvider } from "./providers/antigravityProvider";
import { ClaudeProvider } from "./providers/claudeProvider";
import { OpenAIProvider } from "./providers/openaiProvider";
import { clearCache } from "./sharedCache";
import { StatusBarManager } from "./statusBarManager";
import { ProviderStatus } from "./types";

/** How often (ms) to poll for updated budget information. */
const REFRESH_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes

/** A poll this late did not just get delayed: the computer was asleep. */
const POLL_OVERDUE_MS = 10_000;

/** Upper bound for one provider's status. Has to leave room for renewing an
 *  expired Claude token (up to 30s) before the usage request itself. */
const PROVIDER_TIMEOUT_MS = 60_000;

const SHOW_OUTPUT_COMMAND = "ai-limits.showOutput";
const OPEN_CLAUDE_SETTINGS_COMMAND = "ai-limits.openClaudeSettings";
const OPEN_OPENAI_SETTINGS_COMMAND = "ai-limits.openOpenAISettings";
const OPEN_GEMINI_SETTINGS_COMMAND = "ai-limits.openGeminiSettings";
const OPEN_SETTINGS_COMMAND = "ai-limits.openSettings";
const REFRESH_COMMAND = "ai-limits.refresh";
const CLAUDE_SETTINGS_URL = "https://claude.ai/settings/usage";
const OPENAI_SETTINGS_URL = "https://chatgpt.com/codex/settings/usage";

/** Contributed by the Antigravity extension. Its usage page is in there, not on the web. */
const ANTIGRAVITY_SETTINGS_COMMAND = "antigravity.openSettings";

export async function activate(context: vscode.ExtensionContext): Promise<void> {
	// Create the output channel first so any early error can be logged.
	const output = vscode.window.createOutputChannel("AI Limits");

	context.subscriptions.push(output);
	output.appendLine(`[${new Date().toLocaleTimeString()}] AI Limits activating…`);

	let statusBar: StatusBarManager;

	try {
		statusBar = new StatusBarManager(
			SHOW_OUTPUT_COMMAND,
			OPEN_CLAUDE_SETTINGS_COMMAND,
			OPEN_OPENAI_SETTINGS_COMMAND,
			OPEN_SETTINGS_COMMAND,
			OPEN_GEMINI_SETTINGS_COMMAND,
		);
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);

		output.appendLine(`[${new Date().toLocaleTimeString()}] FATAL: Could not create status bar items: ${msg}`);
		output.show();
		return;
	}

	context.subscriptions.push(statusBar);

	const claude = new ClaudeProvider();
	const openai = new OpenAIProvider();
	const gemini = new AntigravityProvider();

	// Which providers are on display, for the menu of usage pages.
	const shown = { claude: true, openai: true, gemini: gemini.isEnabled() };

	// In-flight guard: if a refresh is already running, callers join the existing
	// promise rather than starting a duplicate set of API calls.
	let activeRefreshPromise: Promise<boolean> | undefined;

	try {
		context.subscriptions.push(
			vscode.commands.registerCommand(SHOW_OUTPUT_COMMAND, () => output.show()),
			vscode.commands.registerCommand(OPEN_CLAUDE_SETTINGS_COMMAND, () =>
				vscode.env.openExternal(vscode.Uri.parse(CLAUDE_SETTINGS_URL)),
			),
			vscode.commands.registerCommand(OPEN_OPENAI_SETTINGS_COMMAND, () =>
				vscode.env.openExternal(vscode.Uri.parse(OPENAI_SETTINGS_URL)),
			),
			vscode.commands.registerCommand(OPEN_GEMINI_SETTINGS_COMMAND, () =>
				vscode.commands.executeCommand(ANTIGRAVITY_SETTINGS_COMMAND),
			),
			vscode.commands.registerCommand(OPEN_SETTINGS_COMMAND, async () => {
				const items = [
					{ label: "Claude", description: "Open Claude usage settings", command: OPEN_CLAUDE_SETTINGS_COMMAND, shown: shown.claude },
					{ label: "Codex", description: "Open Codex usage settings", command: OPEN_OPENAI_SETTINGS_COMMAND, shown: shown.openai },
					{ label: "Gemini", description: "Open Antigravity settings", command: OPEN_GEMINI_SETTINGS_COMMAND, shown: shown.gemini },
				].filter((item) => item.shown);
				const choice = await vscode.window.showQuickPick(items, { placeHolder: "Open usage settings for…" });

				if (choice) {
					await vscode.commands.executeCommand(choice.command);
				}
			}),
			vscode.commands.registerCommand(REFRESH_COMMAND, async () => {
				// Wait for an in-flight refresh to settle before clearing so it cannot
				// write back to the cache or backoff right before the manual fetch.
				await activeRefreshPromise;
				clearCache();
				resetRefreshCooldown();
				await refresh();
			}),
		);
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);

		output.appendLine(`[${new Date().toLocaleTimeString()}] FATAL: Could not register commands: ${msg}`);
		output.show();
		return;
	}

	output.appendLine(`[${new Date().toLocaleTimeString()}] AI Limits activated`);

	// Show items immediately in loading state so the status bar is populated before
	// the first async refresh completes (which can take up to PROVIDER_TIMEOUT_MS).
	const loadingStatus = { available: true, authenticated: true, budget: null, error: null };

	statusBar.updateClaude(loadingStatus);
	statusBar.updateOpenAI(loadingStatus);

	if (gemini.isEnabled()) statusBar.updateGemini(loadingStatus);

	// Once all companion extensions are confirmed present, extension-list changes
	// are irrelevant — only auth-session changes warrant a refresh.
	let allCompanionsAvailable = false;

	// Whether an installed companion still needs signing in to.
	let signedOut = false;

	// Set on deactivation. A refresh that is still in flight then must not touch
	// the disposed status bar item or output channel.
	let disposed = false;
	let nextPollAt = new Date(Date.now() + REFRESH_INTERVAL_MS);

	// Returns true if any companion extension was not yet registered (retry needed).
	async function refresh(): Promise<boolean> {
		if (disposed) return false;

		if (activeRefreshPromise !== undefined) {
			return activeRefreshPromise;
		}

		activeRefreshPromise = (async (): Promise<boolean> => {
			output.appendLine(`[${new Date().toLocaleTimeString()}] refresh: starting`);

			statusBar.setRefreshInfo(new Date(), nextPollAt);

			// Each provider is shown as soon as it answers, so a slow one does not
			// hold back the others.
			const [claudeStatus, openaiStatus, geminiStatus] = await Promise.all([
				statusOf(claude, "Claude").then((status) => {
					if (!disposed) statusBar.updateClaude(status);

					return status;
				}),
				statusOf(openai, "Codex").then((status) => {
					if (!disposed) statusBar.updateOpenAI(status);

					return status;
				}),
				statusOf(gemini, "Gemini").then((status) => {
					if (!disposed) statusBar.updateGemini(status);

					return status;
				}),
			]);

			if (disposed) return false;

			shown.claude = claudeStatus.available;
			shown.openai = openaiStatus.available;
			shown.gemini = geminiStatus.available;

			// Turned off, Gemini is neither missing nor worth a line in the log.
			const geminiEnabled = gemini.isEnabled();
			const timestamp = new Date().toLocaleTimeString();

			output.appendLine(`[${timestamp}] Claude: available=${claudeStatus.available} authenticated=${claudeStatus.authenticated} budget=${JSON.stringify(claudeStatus.budget)} error=${claudeStatus.error ?? "none"}`);
			output.appendLine(`[${timestamp}] Codex:  available=${openaiStatus.available} authenticated=${openaiStatus.authenticated} budget=${JSON.stringify(openaiStatus.budget)} error=${openaiStatus.error ?? "none"}`);

			if (claudeStatus.error) {
				output.appendLine(`[${timestamp}] Claude error: ${claudeStatus.error}`);
			} else if (!claudeStatus.available) {
				output.appendLine(`[${timestamp}] Claude Code extension not found — status bar item hidden`);
			} else if (!claudeStatus.authenticated) {
				output.appendLine(`[${timestamp}] Claude Code: no credentials found — please log in`);
			}

			if (openaiStatus.error) {
				output.appendLine(`[${timestamp}] Codex error: ${openaiStatus.error}`);
			} else if (!openaiStatus.available) {
				output.appendLine(`[${timestamp}] Codex (openai.chatgpt) extension not found — status bar item hidden`);
			} else if (!openaiStatus.authenticated) {
				output.appendLine(`[${timestamp}] Codex: no credentials found — please log in`);
			}

			if (geminiEnabled) {
				output.appendLine(`[${timestamp}] Gemini: available=${geminiStatus.available} authenticated=${geminiStatus.authenticated} budget=${JSON.stringify(geminiStatus.budget)} error=${geminiStatus.error ?? "none"}`);

				if (geminiStatus.error) {
					output.appendLine(`[${timestamp}] Gemini error: ${geminiStatus.error}`);
				} else if (!geminiStatus.available) {
					output.appendLine(`[${timestamp}] Gemini (google.google-antigravity) extension not found — status bar item hidden`);
				} else if (!geminiStatus.authenticated) {
					output.appendLine(`[${timestamp}] Gemini: not signed in to Antigravity — please log in`);
				}
			}

			const anyUnavailable = !claudeStatus.available || !openaiStatus.available
				|| (geminiEnabled && !geminiStatus.available);

			allCompanionsAvailable = !anyUnavailable;
			signedOut = [claudeStatus, openaiStatus, geminiStatus].some((status) => status.available && !status.authenticated);

			return anyUnavailable;
		})();

		try {
			return await activeRefreshPromise;
		} finally {
			activeRefreshPromise = undefined;
		}
	}

	// Debounced refresh for event-driven triggers to avoid back-to-back API
	// bursts (e.g. the extension's own installation fires onDidChange).
	let debounceTimer: ReturnType<typeof setTimeout> | undefined;

	// Cancel any pending debounce on deactivation.  Without this, a timer that
	// fired after the context was disposed would call refresh() against already-
	// disposed StatusBarItems, which can crash the extension host and take the
	// entire status bar down with it.
	context.subscriptions.push({
		dispose(): void {
			disposed = true;

			if (debounceTimer !== undefined) {
				clearTimeout(debounceTimer);
				debounceTimer = undefined;
			}
		},
	});

	const debouncedRefresh = (): void => {
		if (debounceTimer !== undefined) {
			clearTimeout(debounceTimer);
		}

		debounceTimer = setTimeout(() => {
			debounceTimer = undefined;
			void refresh();
		}, 5_000);
	};

	// Subscribe before the initial refresh so we never miss a change event
	// that fires during startup before our listener is registered.
	context.subscriptions.push(
		vscode.extensions.onDidChange(() => {
			// Once all companions are confirmed present, extension-list changes are
			// not actionable — skip them to avoid unnecessary API calls.
			if (!allCompanionsAvailable) debouncedRefresh();
		}),
	);

	// Refresh when authentication sessions change (user signs in/out)
	context.subscriptions.push(
		vscode.authentication.onDidChangeSessions(debouncedRefresh),
	);

	context.subscriptions.push(
		vscode.workspace.onDidChangeConfiguration(async (event) => {
			if (!event.affectsConfiguration(ANTIGRAVITY_SETTING)) return;

			// A refresh that is already running may have seen the old value.
			await activeRefreshPromise;
			await refresh();
		}),
	);

	// Periodic refresh. Started before the initial fetch so that a deactivation
	// during that fetch already finds the timer among the subscriptions.
	let timer: ReturnType<typeof setInterval> | undefined;

	const startPolling = (): void => {
		clearInterval(timer);
		nextPollAt = new Date(Date.now() + REFRESH_INTERVAL_MS);
		timer = setInterval(() => {
			nextPollAt = new Date(Date.now() + REFRESH_INTERVAL_MS);
			void refresh();
		}, REFRESH_INTERVAL_MS);
	};

	startPolling();
	context.subscriptions.push({ dispose: () => clearInterval(timer) });

	// The companions do not announce a sign-in, and timers stand still while the
	// computer sleeps. Coming back to the window is a good moment to catch up.
	context.subscriptions.push(
		vscode.window.onDidChangeWindowState(({ focused }) => {
			if (!focused) return;

			if (Date.now() > nextPollAt.getTime() + POLL_OVERDUE_MS) {
				startPolling();
				void refresh();
			} else if (signedOut) {
				debouncedRefresh();
			}
		}),
	);

	// Initial fetch
	const anyUnavailable = await refresh();

	// One-time delayed retry: onStartupFinished does not guarantee all
	// extensions are registered yet. Only schedule when a companion extension
	// was missing from the initial check, so we don't retry needlessly when all
	// were already visible.
	if (anyUnavailable && !disposed) {
		const startupRetry = setTimeout(() => {
			void refresh();
		}, 10_000);

		context.subscriptions.push({ dispose: () => clearTimeout(startupRetry) });
	}
}

/** Resolves to the provider's status; a rejection or timeout becomes an error status. */
async function statusOf(provider: { getStatus(): Promise<ProviderStatus> }, label: string): Promise<ProviderStatus> {
	let timer: ReturnType<typeof setTimeout> | undefined;

	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(
			() => reject(new Error(`${label} usage timed out after ${PROVIDER_TIMEOUT_MS / 1_000}s`)),
			PROVIDER_TIMEOUT_MS,
		);
	});

	try {
		return await Promise.race([provider.getStatus(), timeout]);
	} catch (err) {
		const error = err instanceof Error ? err.message : String(err);

		// `authenticated` only means "not known to be signed out" here: with false,
		// the status bar would ask the user to log in instead of showing the error.
		return { available: true, authenticated: true, budget: null, error };
	} finally {
		clearTimeout(timer);
	}
}

export function deactivate(): void {
	// Nothing to clean up beyond the subscriptions already registered.
}
