import * as assert from "assert";
import * as path from "path";
import * as sinon from "sinon";
import { EventEmitter, PassThrough } from "stream";
import { stubForSource } from "./stubs";
import childProcess = require("child_process");
import fs = require("fs");
import { findCodexCli, readCodexRateLimits } from "../../src/codexRateLimits";
import { KILL_DELAY_MS } from "../../src/stopProcess";

type Request = { id?: number; method: string };

/** A stand-in for `codex app-server`: answers each request with `reply`. */
function fakeAppServer(reply: (request: Request)=> object | null) {
	const child = Object.assign(new EventEmitter(), {
		stdin: new PassThrough(),
		stdout: new PassThrough(),
		kill: sinon.spy(),
		pid: 1,
		exitCode: null,
		signalCode: null,
	});
	const requests: Request[] = [];
	child.stdin.on("data", (chunk: Buffer) => {
		for (const line of chunk.toString().split("\n").filter(Boolean)) {
			const request = JSON.parse(line) as Request;
			requests.push(request);
			const answer = reply(request);
			if (answer) setImmediate(() => child.stdout.write(JSON.stringify(answer) + "\n"));
		}
	});
	return { child, requests };
}

suite("codexRateLimits", () => {
	let spawnStub: sinon.SinonStub;

	setup(() => {
		spawnStub = stubForSource(childProcess, "spawn");
	});

	teardown(() => {
		sinon.restore();
	});

	test("finds the CLI bundled with the ChatGPT extension first, skipping directories", () => {
		const seen: string[] = [];
		let firstIsDir = false;
		stubForSource(fs, "statSync").callsFake((file: string) => {
			seen.push(file);
			return { isFile: () => !(firstIsDir && seen.length === 1) };
		});
		stubForSource(fs, "accessSync");

		const found = findCodexCli("/ext");

		assert.ok(found!.startsWith(path.join("/ext", "bin")), found);
		assert.strictEqual(seen.length, 1);

		seen.length = 0;
		firstIsDir = true;
		const skipped = findCodexCli("/ext");
		assert.ok(skipped && !skipped.startsWith(path.join("/ext", "bin")), skipped);
	});

	test("initializes, then reads the general limit and stops the CLI", async () => {
		const codex = { primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 1 }, secondary: null };
		const { child, requests } = fakeAppServer(({ id, method }) => {
			if (method === "initialize") return { id, result: {} };
			if (method === "account/rateLimits/read") {
				return { id, result: { rateLimits: { primary: null }, rateLimitsByLimitId: { codex } } };
			}
			return null;
		});
		spawnStub.returns(child);

		assert.deepStrictEqual(await readCodexRateLimits("/fake/codex"), codex);

		assert.deepStrictEqual(spawnStub.firstCall.args.slice(0, 2), ["/fake/codex", ["app-server"]]);
		assert.deepStrictEqual(requests.map((r) => r.method), ["initialize", "initialized", "account/rateLimits/read"]);
		assert.ok(child.kill.called);
	});

	test("rejects on an error answer, an early exit or a spawn error", async () => {
		const refusing = fakeAppServer(({ id }) => ({ id, error: { message: "not signed in" } }));
		spawnStub.returns(refusing.child);
		await assert.rejects(readCodexRateLimits("/fake/codex"), /not signed in/);
		assert.ok(refusing.child.kill.called);

		const exiting = fakeAppServer(() => null);
		spawnStub.returns(exiting.child);
		setImmediate(() => exiting.child.emit("close", 1));
		await assert.rejects(readCodexRateLimits("/fake/codex"), /stopped unexpectedly/);

		const broken = fakeAppServer(() => null);
		spawnStub.returns(broken.child);
		setImmediate(() => broken.child.emit("error", new Error("ENOENT")));
		await assert.rejects(readCodexRateLimits("/fake/codex"), /ENOENT/);

		spawnStub.throws(new Error("spawn ENOEXEC"));
		await assert.rejects(readCodexRateLimits("/fake/codex"), /^Error: Could not read usage from Codex: spawn ENOEXEC$/);
	});

	test("stops after settling, flushes unterminated final output, and gives a hung CLI time to stop before killing it", async () => {
		const codex = { primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 1 }, secondary: null };
		const { child } = fakeAppServer(() => null);
		spawnStub.returns(child);
		const pending = readCodexRateLimits("/fake/codex");
		setImmediate(() => {
			child.stdout.once("end", () => child.emit("close", 0));
			child.stdout.write(JSON.stringify({ id: 1, result: {} }) + "\n");
			child.stdout.write(JSON.stringify({ id: 2, result: { rateLimitsByLimitId: { codex } } }));
			child.emit("exit", 0);
			child.stdout.end();
		});

		assert.deepStrictEqual(await pending, codex);
		assert.strictEqual(child.kill.callCount, 1, "does not kill twice on close");

		const clock = sinon.useFakeTimers({ now: Date.now(), toFake: ["setTimeout", "clearTimeout"] });
		try {
			const hung = fakeAppServer(() => null);
			spawnStub.returns(hung.child);
			const timedOut = assert.rejects(readCodexRateLimits("/fake/codex"), /did not answer in time/);
			await clock.tickAsync(15_000);
			await timedOut;
			assert.ok(hung.child.kill.calledOnceWithExactly("SIGTERM"));
			await clock.tickAsync(KILL_DELAY_MS);
			assert.ok(hung.child.kill.calledTwice && hung.child.kill.lastCall.calledWithExactly("SIGKILL"));

			const stopping = fakeAppServer(() => null);
			spawnStub.returns(stopping.child);
			const stopped = assert.rejects(readCodexRateLimits("/fake/codex"));
			await clock.tickAsync(15_000);
			stopping.child.emit("exit", 0);
			await stopped;
			assert.strictEqual(clock.countTimers(), 0);
			assert.ok(stopping.child.kill.calledOnceWithExactly("SIGTERM"));
		} finally {
			clock.restore();
		}
	});
});
