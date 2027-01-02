import * as assert from "assert";
import * as sinon from "sinon";
import { stubForSource } from "./stubs";
import { EventEmitter, PassThrough } from "stream";
import childProcess = require("child_process");
import fs = require("fs");
import * as path from "path";
import {
	REFRESH_COOLDOWN_MS,
	REFRESH_TIMEOUT_MS,
	findClaudeCli,
	otherWindowRenewalDeadline,
	refreshClaudeToken,
	resetRefreshCooldown,
} from "../../src/claudeTokenRefresher";
import { cachePath } from "../../src/sharedCache";

/** A stand-in for the `claude` process: answers the initialize request with `reply`. */
function fakeCli(reply: ((written: string)=> string | null) | null) {
	const child = new EventEmitter() as EventEmitter & {
		stdin: PassThrough;
		stdout: PassThrough;
		kill: sinon.SinonSpy;
	};
	child.stdin = new PassThrough();
	child.stdout = new PassThrough();
	child.kill = sinon.spy();
	const written: string[] = [];
	child.stdin.on("data", (chunk: Buffer) => {
		written.push(chunk.toString());
		const line = reply?.(chunk.toString());
		if (line !== null && line !== undefined) setImmediate(() => child.stdout.write(line));
	});
	return { child, written };
}

/** Stores the end of a cooldown like another window does. */
function writeCooldown(entry: { backoffUntil: string; backoffSetAt?: string }): void {
	fs.mkdirSync(path.dirname(COOLDOWN_PATH), { recursive: true });
	fs.writeFileSync(COOLDOWN_PATH, JSON.stringify(entry));
}

const COOLDOWN_PATH = cachePath("claude-token-refresh");

suite("claudeTokenRefresher", () => {
	let spawnStub: sinon.SinonStub;
	let clock: sinon.SinonFakeTimers | undefined;
	const savedEnv = { ...process.env };

	setup(() => {
		resetRefreshCooldown();
		spawnStub = stubForSource(childProcess, "spawn");
	});

	teardown(() => {
		clock?.restore();
		clock = undefined;
		sinon.restore();
		process.env = { ...savedEnv };
	});

	test("finds the CLI bundled with the Claude Code extension, ahead of one on PATH", () => {
		const name = process.platform === "win32" ? "claude.exe" : "claude";
		const bundled = path.join("/ext", "resources", "native-binary", name);
		const onPath = path.join("/some/bin", name);
		let present = [bundled, onPath];
		let dirs: string[] = [];
		process.env.PATH = "/some/bin";
		stubForSource(fs, "statSync").callsFake((file: string) => {
			if (dirs.includes(file)) return { isFile: () => false };
			if (!present.includes(file)) throw new Error("ENOENT");
			return { isFile: () => true };
		});
		stubForSource(fs, "accessSync").callsFake((file: string) => {
			if (!present.includes(file) && !dirs.includes(file)) throw new Error("ENOENT");
		});

		assert.strictEqual(findClaudeCli("/ext"), bundled);
		present = [onPath];
		assert.strictEqual(findClaudeCli("/ext"), onPath, "older extension without a bundled CLI");
		dirs = [bundled];
		assert.strictEqual(findClaudeCli("/ext"), onPath, "skips directories with matching name");
		dirs = [];
		present = [];
		assert.strictEqual(findClaudeCli("/ext"), undefined);
	});

	test("asks the CLI to initialize, without the alternate auth env, and resolves on success", async () => {
		process.env.CLAUDE_CODE_OAUTH_TOKEN = "sk-ant-oat01-long-lived";
		process.env.ANTHROPIC_API_KEY = "sk-ant-api03-x";
		const { child, written } = fakeCli(() =>
			JSON.stringify({ type: "control_response", response: { subtype: "success", response: {} } }) + "\n",
		);
		spawnStub.returns(child);

		assert.strictEqual(await refreshClaudeToken("/fake/claude"), true);

		const [cmd, args, options] = spawnStub.firstCall.args as [string, string[], childProcess.SpawnOptions];
		assert.strictEqual(cmd, "/fake/claude");
		assert.deepStrictEqual(args, ["--output-format", "stream-json", "--verbose", "--input-format", "stream-json"]);
		assert.strictEqual(options.env!.CLAUDE_CODE_OAUTH_TOKEN, undefined, "must use the stored credentials");
		assert.strictEqual(options.env!.ANTHROPIC_API_KEY, undefined);
		const request = JSON.parse(written.join("").trim());
		assert.deepStrictEqual(request.request, { subtype: "initialize" });
		assert.strictEqual(request.type, "control_request");
		assert.ok(child.kill.called, "the CLI is stopped right after answering");
	});

	test("resolves false on an error answer, an early exit or a spawn error", async () => {
		const failing = fakeCli(() =>
			JSON.stringify({ type: "control_response", response: { subtype: "error", error: "x" } }) + "\n",
		);
		spawnStub.returns(failing.child);
		assert.strictEqual(await refreshClaudeToken("/fake/claude"), false);

		resetRefreshCooldown();
		const exiting = fakeCli(null);
		spawnStub.returns(exiting.child);
		setImmediate(() => exiting.child.emit("close", 1));
		assert.strictEqual(await refreshClaudeToken("/fake/claude"), false);

		resetRefreshCooldown();
		const broken = fakeCli(null);
		spawnStub.returns(broken.child);
		setImmediate(() => broken.child.emit("error", new Error("ENOENT")));
		assert.strictEqual(await refreshClaudeToken("/fake/claude"), false);

		resetRefreshCooldown();
		spawnStub.throws(new Error("spawn ENOEXEC"));
		assert.strictEqual(await refreshClaudeToken("/fake/claude"), false);
	});

	test("ignores noise before the answer, split across chunks", async () => {
		const answer = JSON.stringify({ type: "control_response", response: { subtype: "success" } });
		const { child } = fakeCli(() => `not json\n{"type":"system"}\n${answer.slice(0, 10)}`);
		spawnStub.returns(child);
		const pending = refreshClaudeToken("/fake/claude");
		setTimeout(() => child.stdout.write(`${answer.slice(10)}\n`), 5);
		assert.strictEqual(await pending, true);
	});

	test("handles an answer without a trailing newline on stream end and sends SIGKILL on timeout", async () => {
		const answer = JSON.stringify({ type: "control_response", response: { subtype: "success" } });
		const { child } = fakeCli(null);
		spawnStub.returns(child);
		const pending = refreshClaudeToken("/fake/claude");
		setImmediate(() => {
			child.stdout.once("end", () => child.emit("close", 0));
			child.stdout.write(answer);
			child.emit("exit", 0);
			child.stdout.end();
		});
		assert.strictEqual(await pending, true);

		resetRefreshCooldown();
		clock = sinon.useFakeTimers({ now: Date.now(), toFake: ["setTimeout", "clearTimeout"] });
		const hung = fakeCli(null);
		spawnStub.returns(hung.child);
		const timedOut = refreshClaudeToken("/fake/claude");
		await clock.tickAsync(30_000);
		assert.strictEqual(await timedOut, false);
		assert.ok(hung.child.kill.calledOnceWithExactly("SIGKILL"));
	});

	test("does nothing without a CLI, and not twice within the cooldown", async () => {
		assert.strictEqual(await refreshClaudeToken(""), false);
		assert.strictEqual(spawnStub.callCount, 0);

		spawnStub.callsFake(() => fakeCli(() =>
			JSON.stringify({ type: "control_response", response: { subtype: "success" } }) + "\n",
		).child);
		clock = sinon.useFakeTimers({ now: Date.now(), toFake: ["Date"] });
		assert.strictEqual(await refreshClaudeToken("/fake/claude"), true);
		assert.strictEqual(await refreshClaudeToken("/fake/claude"), false, "within the cooldown");
		assert.strictEqual(spawnStub.callCount, 1);
		clock.tick(REFRESH_COOLDOWN_MS + 1);
		assert.strictEqual(await refreshClaudeToken("/fake/claude"), true);
		assert.strictEqual(spawnStub.callCount, 2);

		clock.setSystemTime(Date.now() - 24 * 3_600_000);
		assert.strictEqual(otherWindowRenewalDeadline(), null);
		assert.strictEqual(await refreshClaudeToken("/fake/claude"), true, "after the clock was set back");
	});

	test("allows another attempt at the next 5-minute poll", () => {
		assert.ok(REFRESH_COOLDOWN_MS < 5 * 60_000 - 10_000);
	});

	test("respects a renewal cooldown written by another window in the shared cache", async () => {
		spawnStub.callsFake(() => fakeCli(() =>
			JSON.stringify({ type: "control_response", response: { subtype: "success" } }) + "\n",
		).child);

		writeCooldown({ backoffUntil: new Date(Date.now() + 60_000).toISOString() });

		assert.strictEqual(await refreshClaudeToken("/fake/claude"), false, "blocked by another window's cooldown");
		assert.strictEqual(spawnStub.callCount, 0);

		resetRefreshCooldown();
		assert.strictEqual(await refreshClaudeToken("/fake/claude"), true, "allowed after explicit cooldown reset");
		assert.strictEqual(spawnStub.callCount, 1);

		resetRefreshCooldown();
		writeCooldown({ backoffUntil: new Date(Date.now() + 24 * 3_600_000).toISOString() });
		assert.strictEqual(await refreshClaudeToken("/fake/claude"), true, "set before the clock was set back");
	});

	test("tells a renewal in progress in another window from its own or an earlier one", async () => {
		const startedAgo = (ms: number) => {
			writeCooldown({ backoffUntil: new Date(Date.now() - ms + REFRESH_COOLDOWN_MS).toISOString() });
		};
		clock = sinon.useFakeTimers({ now: Date.now(), toFake: ["Date"] });
		assert.strictEqual(otherWindowRenewalDeadline(), null, "no renewal");
		startedAgo(10_000);
		assert.strictEqual(otherWindowRenewalDeadline(), Date.now() - 10_000 + REFRESH_TIMEOUT_MS);
		startedAgo(REFRESH_TIMEOUT_MS + 1);
		assert.strictEqual(otherWindowRenewalDeadline(), null, "over by now");

		resetRefreshCooldown();
		const broken = fakeCli(null);
		spawnStub.returns(broken.child);
		setImmediate(() => broken.child.emit("error", new Error("ENOENT")));
		assert.strictEqual(await refreshClaudeToken("/fake/claude"), false);
		assert.strictEqual(otherWindowRenewalDeadline(), null, "its own attempt is not worth waiting for");
	});
});
