/**
 * Reads the current rate limits of a ChatGPT sign-in from Codex itself.
 *
 * Starts the `codex` CLI as an app server (the way the ChatGPT extension does),
 * sends `account/rateLimits/read` and stops it. No model request is made, and
 * Codex handles its own sign-in, including renewing it.
 */

import { ChildProcess, spawn } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

/** How long to wait for the CLI to answer before giving up. */
export const RATE_LIMITS_TIMEOUT_MS = 15_000;

const INITIALIZE_ID = 1;
const RATE_LIMITS_ID = 2;

export interface CodexAppServerWindow {
	usedPercent?: number;
	windowDurationMins?: number | null;
	/** Epoch seconds. */
	resetsAt?: number | null;
}

export interface CodexAppServerLimits {
	primary?: CodexAppServerWindow | null;
	secondary?: CodexAppServerWindow | null;
}

interface AppServerMessage {
	id?: number;
	error?: { message?: string };
	result?: {
		rateLimits?: CodexAppServerLimits;
		rateLimitsByLimitId?: Record<string, CodexAppServerLimits | undefined> | null;
	};
}

/**
 * Where the `codex` CLI is, or undefined. The one bundled with the ChatGPT
 * extension (installed at `extensionPath`) comes first. VS Code started from the
 * Dock does not get the login shell's PATH, so the usual locations are tried too.
 */
export function findCodexCli(extensionPath: string | undefined): string | undefined {
	const name = process.platform === "win32" ? "codex.exe" : "codex";
	const system = { darwin: "macos", win32: "windows" }[process.platform as string] ?? process.platform;
	const arch = process.arch === "arm64" ? "aarch64" : "x86_64";
	const dirs = [
		...(extensionPath ? [path.join(extensionPath, "bin", `${system}-${arch}`)] : []),
		...(process.env.PATH ?? "").split(path.delimiter).filter(Boolean),
		path.join(os.homedir(), ".local", "bin"),
		"/opt/homebrew/bin",
		"/usr/local/bin",
	];

	return dirs.map((dir) => path.join(dir, name)).find((candidate) => {
		try {
			if (!fs.statSync(candidate).isFile()) return false;

			fs.accessSync(candidate, fs.constants.X_OK);

			return true;
		} catch {
			return false;
		}
	});
}

/** Resolves to the general Codex limits. Rejects when Codex cannot tell. */
export async function readCodexRateLimits(cliPath: string): Promise<CodexAppServerLimits> {
	let child: ChildProcess;

	try {
		child = spawn(cliPath, ["app-server"], {
			cwd: os.tmpdir(),
			stdio: ["pipe", "pipe", "ignore"],
			windowsHide: true,
		});
	} catch (err) {
		// Some failures, such as a damaged file, are thrown instead of emitted.
		throw failure(err instanceof Error ? err.message : String(err));
	}

	return new Promise((resolve, reject) => {
		let settled = false;
		let buffer = "";

		const stop = (signal?: NodeJS.Signals) => {
			clearTimeout(timer);
			child.stdin?.end();
			child.kill(signal);
		};
		const succeed = (limits: CodexAppServerLimits) => {
			if (settled) return;

			settled = true;
			stop();
			resolve(limits);
		};
		const fail = (reason: string, signal?: NodeJS.Signals) => {
			if (settled) return;

			settled = true;
			stop(signal);
			reject(failure(reason));
		};
		const send = (message: object) => {
			if (!settled) child.stdin?.write(JSON.stringify(message) + "\n");
		};
		const handleLine = (line: string): boolean => {
			const message = parseLine(line);

			if (message?.id !== INITIALIZE_ID && message?.id !== RATE_LIMITS_ID) return false;

			if (message.error) {
				fail(message.error.message ?? "unknown error");

				return true;
			}

			if (message.id === INITIALIZE_ID) {
				send({ method: "initialized" });
				send({ id: RATE_LIMITS_ID, method: "account/rateLimits/read" });

				return false;
			}

			const limits = message.result?.rateLimitsByLimitId?.codex ?? message.result?.rateLimits;

			if (limits) {
				succeed(limits);
			} else {
				fail("unexpected answer");
			}

			return true;
		};

		const timer = setTimeout(() => fail("it did not answer in time", "SIGKILL"), RATE_LIMITS_TIMEOUT_MS);

		child.on("error", (err) => fail(err.message));
		child.on("close", () => fail("it stopped unexpectedly"));
		child.stdin?.on("error", (err) => fail(err.message));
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

		send({
			id: INITIALIZE_ID,
			method: "initialize",
			params: { clientInfo: { name: "ai-usage-limits", version: "1.0.0" } },
		});
	});
}

function failure(reason: string): Error {
	return new Error(`Could not read usage from Codex: ${reason}`);
}

function parseLine(line: string): AppServerMessage | null {
	try {
		return JSON.parse(line) as AppServerMessage;
	} catch {
		return null;
	}
}
