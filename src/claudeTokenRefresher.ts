/**
 * Renews the Claude Code OAuth access token stored in the Keychain /
 * credentials file when it has expired.
 *
 * Claude Code refreshes that token itself whenever it starts a session. When
 * every Claude Code process authenticates another way instead — for example
 * with a long-lived `CLAUDE_CODE_OAUTH_TOKEN` from `claude setup-token` — nothing
 * renews the stored token any more: it expires after a few hours and the usage
 * endpoint rejects it, so the status bar shows no data.
 *
 * The renewal is Claude Code's own: start the `claude` CLI the way the Claude
 * Agent SDK does (stream-json), send the `initialize` control request — which
 * makes it load (and refresh) its stored credentials — and stop it as soon as
 * it answers. No model request is made, and this extension never reads or
 * writes the refresh token itself.
 */

import { ChildProcess, spawn } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { claudeConfigDir } from "./claudePaths";
import { clearCacheEntry, getRateLimitBackoff, writeRateLimitBackoff } from "./sharedCache";

/** How long to wait for the CLI to answer before giving up. */
export const REFRESH_TIMEOUT_MS = 30_000;

/**
 * Minimum time between two renewal attempts, so that extra refreshes and other
 * windows do not repeat a failing one. Must stay shorter than the 5-minute poll
 * interval: an attempt starts a moment after its poll did, so with an equal time
 * the next poll could come just too early to try again.
 */
export const REFRESH_COOLDOWN_MS = 4.5 * 60 * 1000;

/**
 * Variables that make Claude Code authenticate with something other than its
 * stored credentials: with any of them set, it would not touch the stored token.
 */
const ALTERNATE_AUTH_ENV = ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"];

/** Shared cache key for coordinating renewal cooldowns across VS Code windows. */
const REFRESH_COOLDOWN_KEY = "claude-token-refresh";

let lastAttemptAt: number | null = null;

/** Forget the cooldown (manual refresh and tests). */
export function resetRefreshCooldown(): void {
	lastAttemptAt = null;
	clearCacheEntry(REFRESH_COOLDOWN_KEY);
}

/**
 * Until when (epoch ms) another window may still be renewing the token, or null.
 * That window's attempt keeps this one from making its own, so the caller should
 * wait for its result rather than report the token as expired.
 */
export function otherWindowRenewalDeadline(): number | null {
	if (attemptedRecently()) return null;

	const cooldownEnd = sharedCooldownEnd();

	if (cooldownEnd === null) return null;

	const deadline = cooldownEnd - REFRESH_COOLDOWN_MS + REFRESH_TIMEOUT_MS;

	return deadline > Date.now() ? deadline : null;
}

/**
 * Where the `claude` CLI is, or undefined. The one bundled with the Claude Code
 * extension (installed at `extensionPath`) comes first: it is there even when
 * the CLI was never installed separately. VS Code started from the Dock does
 * not get the login shell's PATH, so the usual install locations are tried too.
 */
export function findClaudeCli(extensionPath?: string): string | undefined {
	const name = process.platform === "win32" ? "claude.exe" : "claude";
	const home = os.homedir();
	const dirs = [
		...(extensionPath ? [path.join(extensionPath, "resources", "native-binary")] : []),
		...(process.env.PATH ?? "").split(path.delimiter).filter(Boolean),
		path.join(home, ".local", "bin"),
		path.join(claudeConfigDir(), "local"),
		"/opt/homebrew/bin",
		"/usr/local/bin",
	];

	for (const dir of dirs) {
		const candidate = path.join(dir, name);

		try {
			if (!fs.statSync(candidate).isFile()) continue;

			fs.accessSync(candidate, fs.constants.X_OK);

			return candidate;
		} catch {
			// Not here – try the next one.
		}
	}

	return undefined;
}

/**
 * Asks Claude Code to renew its stored token. Resolves true when the CLI
 * answered the `initialize` request successfully (the caller re-reads the
 * credentials to see whether the token is fresh now), false otherwise —
 * including when an attempt was made less than {@link REFRESH_COOLDOWN_MS} ago.
 */
export async function refreshClaudeToken(cliPath = findClaudeCli()): Promise<boolean> {
	if (!cliPath || attemptedRecently() || sharedCooldownEnd() !== null) return false;

	lastAttemptAt = Date.now();
	writeRateLimitBackoff(REFRESH_COOLDOWN_KEY, new Date(lastAttemptAt + REFRESH_COOLDOWN_MS));

	const env = { ...process.env };

	for (const name of ALTERNATE_AUTH_ENV) delete env[name];

	let child: ChildProcess;

	try {
		child = spawn(
			cliPath,
			["--output-format", "stream-json", "--verbose", "--input-format", "stream-json"],
			{ env, cwd: os.tmpdir(), stdio: ["pipe", "pipe", "ignore"], windowsHide: true },
		);
	} catch {
		// Some failures, such as a damaged file, are thrown instead of emitted.
		return false;
	}

	return new Promise<boolean>((resolve) => {
		let settled = false;
		let buffer = "";

		const finish = (ok: boolean, signal?: NodeJS.Signals) => {
			if (settled) return;

			settled = true;
			clearTimeout(timer);
			child.stdin?.end();
			child.kill(signal);
			resolve(ok);
		};

		const handleLine = (line: string): boolean => {
			const message = parseLine(line);

			if (message?.type === "control_response") {
				finish(message.response?.subtype === "success");

				return true;
			}

			return false;
		};

		const timer = setTimeout(() => finish(false, "SIGKILL"), REFRESH_TIMEOUT_MS);

		child.on("error", () => finish(false));
		child.on("close", () => finish(false));
		child.stdout?.on("data", (chunk: Buffer | string) => {
			buffer += chunk.toString();

			const lines = buffer.split("\n");

			buffer = lines.pop() ?? "";

			for (const line of lines) {
				if (handleLine(line)) return;
			}
		});
		child.stdout?.on("end", () => {
			if (buffer.trim()) handleLine(buffer);

			buffer = "";
		});

		child.stdin?.on("error", () => finish(false));
		child.stdin?.write(
			JSON.stringify({
				type: "control_request",
				request_id: "ai-usage-limits-refresh",
				request: { subtype: "initialize" },
			}) + "\n",
		);
	});
}

function parseLine(line: string): { type?: string; response?: { subtype?: string } } | null {
	try {
		return JSON.parse(line) as { type?: string; response?: { subtype?: string } };
	} catch {
		return null;
	}
}

/** Whether this window made an attempt within the cooldown. */
function attemptedRecently(): boolean {
	if (lastAttemptAt === null) return false;

	const age = Date.now() - lastAttemptAt;

	// Negative once the clock has been set back.
	return age >= 0 && age < REFRESH_COOLDOWN_MS;
}

/** When the cooldown (epoch ms) that any window started ends, or null. */
function sharedCooldownEnd(): number | null {
	const end = getRateLimitBackoff(REFRESH_COOLDOWN_KEY)?.getTime();

	// Further away than it can be, it was set before the clock was set back.
	return end === undefined || end - Date.now() > REFRESH_COOLDOWN_MS ? null : end;
}
