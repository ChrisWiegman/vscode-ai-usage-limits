/**
 * Reads the Gemini limits of a Google Antigravity sign-in from Antigravity itself.
 *
 * Runs `agy usage --json`, a documented headless command that makes no model
 * request. Antigravity handles its own sign-in: its terms do not allow other
 * software to use its credentials, so this extension must never read them.
 */

import { ExecFileException, execFile } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { BudgetInfo, UsagePeriod } from "./types";
import { hasNotStarted } from "./usageWindow";

/** How long to wait for the CLI to answer before giving up. */
export const ANTIGRAVITY_TIMEOUT_MS = 20_000;

/** Bucket ids start with their model group; the other group is "3p-" (Claude and GPT). */
const GEMINI_BUCKET_PREFIX = "gemini-";

/** The windows that are shown, with their length in minutes. */
const WINDOW_MINUTES = { "5h": 300, weekly: 10080 };

interface AgyBucket {
	id?: string;
	name?: string;
	window?: string;
	/** 0 to 1. The CLI can leave it out, also when nothing remains. */
	remaining_fraction?: number;
	reset_time?: string;
	disabled?: boolean;
}

interface AgyUsage {
	status?: string;
	/** The same limits as text: a line per bucket with group, name, remaining and reset, tab-separated. */
	response?: string;
	command?: { data?: { groups?: Array<{ name?: string; buckets?: AgyBucket[] }> } };
}

/** Thrown when Antigravity answers that nobody is signed in. */
export class NotSignedInError extends Error {}

/**
 * Where the `agy` CLI is, or undefined. The one that the Antigravity extension
 * downloads comes first. VS Code started from the Dock does not get the login
 * shell's PATH, so the usual locations are tried too.
 */
export function findAgyCli(): string | undefined {
	const name = process.platform === "win32" ? "agy.exe" : "agy";
	const dirs = [
		path.join(os.homedir(), ".gemini", "bin"),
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

/** Resolves to the current Gemini limits. Rejects when Antigravity cannot tell. */
export async function readAntigravityUsage(cliPath: string): Promise<BudgetInfo> {
	return new Promise((resolve, reject) => {
		// Every run would otherwise leave a new log file in ~/.gemini.
		const args = ["--log-file", os.devNull, "usage", "--json"];
		// SIGKILL, as the callback only runs once the CLI has really stopped.
		const options = {
			cwd: os.tmpdir(),
			timeout: ANTIGRAVITY_TIMEOUT_MS,
			killSignal: "SIGKILL" as const,
			windowsHide: true,
		};

		const handleExit = (err: ExecFileException | null, stdout: string, stderr: string) => {
			if (err) {
				if (/sign in/i.test(`${stderr}\n${stdout}`)) {
					reject(new NotSignedInError("Not signed in to Antigravity"));
				} else {
					const reason = err.killed ? "it did not answer in time" : stderr.trim() || err.message;

					reject(new Error(`Could not read usage from Antigravity: ${reason}`));
				}

				return;
			}

			try {
				resolve(parseAntigravityUsage(stdout));
			} catch (parseError) {
				reject(parseError as Error);
			}
		};

		try {
			execFile(cliPath, args, options, handleExit).stdin?.end();
		} catch (err) {
			// Some failures to start it, such as a damaged file, are thrown instead.
			handleExit(err as ExecFileException, "", "");
		}
	});
}

/** Throws when `raw` is not a successful answer with Gemini limits in it. */
export function parseAntigravityUsage(raw: string): BudgetInfo {
	let usage: AgyUsage | null;

	try {
		usage = JSON.parse(raw) as AgyUsage | null;
	} catch {
		usage = null;
	}

	const groups = usage?.command?.data?.groups;

	if (usage?.status === "SUCCESS" && Array.isArray(groups)) {
		for (const { name, buckets } of groups) {
			const gemini = (buckets ?? []).filter((bucket) => bucket.id?.startsWith(GEMINI_BUCKET_PREFIX));

			if (gemini.length === 0) continue;

			const period = (window: keyof typeof WINDOW_MINUTES): UsagePeriod | null => {
				const bucket = gemini.find((candidate) => candidate.window === window);

				return bucket ? toPeriod(bucket, WINDOW_MINUTES[window], name, usage.response) : null;
			};

			return { fiveHour: period("5h"), oneWeek: period("weekly") };
		}
	}

	throw new Error("Could not read usage from Antigravity: unexpected answer");
}

function toPeriod(
	bucket: AgyBucket,
	windowMinutes: number,
	group: string | undefined,
	text: string | undefined,
): UsagePeriod | null {
	if (bucket.disabled) return null;

	const remaining = bucket.remaining_fraction ?? remainingFromText(bucket.name, group, text);

	if (typeof remaining !== "number" || !Number.isFinite(remaining)) return null;

	const used = Math.min(100, Math.max(0, (1 - remaining) * 100));
	const resetsAt = new Date(bucket.reset_time ?? NaN);

	return {
		used,
		limit: 100,
		unit: "percent",
		// A window that has not started can also have a reset time of 1970.
		...(resetsAt.getTime() > 0 && !hasNotStarted(used, resetsAt, windowMinutes) && { resetsAt }),
	};
}

/**
 * The remaining fraction according to the text answer. Tells a used-up limit
 * ("0%") from an unknown one, as the CLI leaves out the number for both.
 */
function remainingFromText(
	bucket: string | undefined,
	group: string | undefined,
	text: string | undefined,
): number | undefined {
	const row = (text ?? "").split(/\r?\n/)
		.map((line) => line.split("\t"))
		.find((cells) => cells[0] === group && cells[1] === bucket);
	const percent = /^(\d+(?:\.\d+)?)%$/.exec(row?.[2]?.trim() ?? "");

	return percent ? Number(percent[1]) / 100 : undefined;
}
