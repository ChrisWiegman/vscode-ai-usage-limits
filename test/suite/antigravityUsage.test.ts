import * as assert from "assert";
import * as os from "os";
import * as path from "path";
import * as sinon from "sinon";
import { stubForSource } from "./stubs";
import childProcess = require("child_process");
import fs = require("fs");
import {
	NotSignedInError,
	findAgyCli,
	parseAntigravityUsage,
	readAntigravityUsage,
} from "../../src/antigravityUsage";

type Callback = (err: Error | null, stdout: string, stderr: string)=> void;

const WEEKLY = { id: "gemini-weekly", name: "Weekly Limit Remaining", window: "weekly" };
const FIVE_HOUR = { id: "gemini-5h", name: "Five Hour Limit Remaining", window: "5h" };

/** An answer in the shape that agy 1.6.4 gives, with other models listed first. */
function answer(buckets: object[], response = ""): string {
	return JSON.stringify({
		status: "SUCCESS",
		response,
		command: {
			name: "usage",
			data: {
				groups: [
					{ name: "Claude and GPT models", buckets: [{ id: "3p-5h", window: "5h", remaining_fraction: 0.1 }] },
					{ name: "Gemini Models", buckets },
				],
			},
		},
	});
}

suite("antigravityUsage", () => {
	teardown(() => {
		sinon.restore();
	});

	test("finds the CLI that the Antigravity extension downloaded first, skipping directories", () => {
		const name = process.platform === "win32" ? "agy.exe" : "agy";
		const bundled = path.join(os.homedir(), ".gemini", "bin", name);
		let bundledIsDir = false;
		stubForSource(fs, "statSync").callsFake((file: string) => ({
			isFile: () => !(bundledIsDir && file === bundled),
		}));
		stubForSource(fs, "accessSync");

		assert.strictEqual(findAgyCli(), bundled);

		bundledIsDir = true;
		const fallback = findAgyCli();
		assert.ok(fallback && fallback !== bundled, fallback);
	});

	test("turns what remains of the Gemini limits into what is used", () => {
		const budget = parseAntigravityUsage(answer([
			{ ...WEEKLY, remaining_fraction: 0.75, reset_time: "2027-01-03T16:43:15Z" },
			{ ...FIVE_HOUR, remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" },
		]));

		assert.deepStrictEqual(budget, {
			fiveHour: { used: 0, limit: 100, unit: "percent" },
			oneWeek: { used: 25, limit: 100, unit: "percent", resetsAt: new Date("2027-01-03T16:43:15Z") },
		});
	});

	test("gives no reset time for a window that has not started", () => {
		const resetIn = (hours: number) => new Date(Date.now() + hours * 3_600_000).toISOString();
		const read = (fiveHour: object, weekly: object) => parseAntigravityUsage(
			answer([{ ...FIVE_HOUR, ...fiveHour }, { ...WEEKLY, ...weekly }]),
		);

		const unused = read({ remaining_fraction: 1, reset_time: resetIn(5) }, { remaining_fraction: 1, reset_time: resetIn(48) });
		assert.strictEqual(unused.fiveHour?.resetsAt, undefined);
		assert.ok(unused.oneWeek?.resetsAt, "0%, but its window is running");

		const used = read({ remaining_fraction: 0.99, reset_time: resetIn(5) }, { remaining_fraction: 1, reset_time: resetIn(168) });
		assert.ok(used.fiveHour?.resetsAt, "just started");
		assert.strictEqual(used.oneWeek?.resetsAt, undefined);
	});

	test("tells a used-up limit from an unavailable one when the number is left out", () => {
		const text = "Gemini Models\tWeekly Limit Remaining\t0%\t\r\nGemini Models\tFive Hour Limit Remaining\tdisabled\t\r\n";
		const budget = parseAntigravityUsage(answer([WEEKLY, FIVE_HOUR], text));

		assert.strictEqual(budget.oneWeek?.used, 100);
		assert.strictEqual(budget.fiveHour, null);
	});

	test("rejects answers without Gemini limits", () => {
		for (const raw of ["", "null", "{}", answer([]), answer([WEEKLY]).replace("SUCCESS", "ERROR")]) {
			assert.throws(() => parseAntigravityUsage(raw), /unexpected answer/, raw);
		}
	});

	test("runs only the usage command, and reports a missing sign-in and other failures", async () => {
		const execFile = stubForSource(childProcess, "execFile");
		const reply = (err: Error | null, stdout: string, stderr: string) =>
			execFile.callsFake((_file: string, _args: string[], _options: object, callback: Callback) => {
				callback(err, stdout, stderr);
				return {};
			});
		// The callback fires before execFile returns, which must not matter.
		reply(null, answer([{ ...WEEKLY, remaining_fraction: 0.5 }]), "");
		assert.strictEqual((await readAntigravityUsage("/fake/agy")).oneWeek?.used, 50);
		assert.deepStrictEqual(execFile.firstCall.args.slice(0, 2), ["/fake/agy", ["--log-file", os.devNull, "usage", "--json"]]);
		assert.strictEqual(execFile.firstCall.args[2].killSignal, "SIGKILL", "a stuck CLI must not outlive the timeout");

		reply(new Error("exit 1"), "", "Error: Please sign in to view account usage. Launch the CLI without arguments to sign in.\n");
		await assert.rejects(readAntigravityUsage("/fake/agy"), NotSignedInError);

		reply(new Error("exit 1"), "Please sign in to continue\n", "");
		await assert.rejects(readAntigravityUsage("/fake/agy"), NotSignedInError);

		reply(new Error("exit 1"), "", "no network\n");
		await assert.rejects(readAntigravityUsage("/fake/agy"), /no network/);

		reply(Object.assign(new Error("killed"), { killed: true }), "", "");
		await assert.rejects(readAntigravityUsage("/fake/agy"), /did not answer in time/);

		execFile.throws(new Error("spawn ENOEXEC"));
		await assert.rejects(readAntigravityUsage("/fake/agy"), /Could not read usage from Antigravity: spawn ENOEXEC/);
	});
});
