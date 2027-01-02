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
import { KILL_DELAY_MS } from "../../src/stopProcess";

/** A stand-in for the `claude` process. It keeps running until `exit` is emitted. */
function fakeCli() {
	const child = Object.assign(new EventEmitter(), {
		stdin: new PassThrough(),
		kill: sinon.spy(),
		pid: 1 as number | undefined,
		exitCode: null,
		signalCode: null,
	});
	const written: string[] = [];
	child.stdin.on("data", (chunk: Buffer) => written.push(chunk.toString()));
	return { child, written };
}

/** Stores the end of a cooldown like another window does. */
function writeCooldown(entry: { backoffUntil: string; backoffSetAt?: string }): void {
	fs.mkdirSync(path.dirname(COOLDOWN_PATH), { recursive: true });
	fs.writeFileSync(COOLDOWN_PATH, JSON.stringify(entry));
}

const COOLDOWN_PATH = cachePath("claude-token-refresh");
const renewed = async () => true;
const notRenewed = async () => false;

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

	/** Only for what does not wait for streams, which need the real setImmediate and nextTick. */
	function useClock(): sinon.SinonFakeTimers {
		clock = sinon.useFakeTimers({ now: Date.now(), toFake: ["Date", "setTimeout", "clearTimeout"] });

		return clock;
	}

	test("asks the CLI to initialize, without the alternate auth env, and stops it once the token is renewed", async () => {
		process.env.CLAUDE_CODE_OAUTH_TOKEN = "sk-ant-oat01-long-lived";
		process.env.ANTHROPIC_API_KEY = "sk-ant-api03-x";
		const { child, written } = fakeCli();
		spawnStub.returns(child);
		const time = useClock();
		let stored = false;

		const pending = refreshClaudeToken("/fake/claude", async () => stored);
		await time.tickAsync(8_000);
		assert.ok(child.kill.notCalled && !child.stdin.writableEnded, "left alone while the renewal is pending");
		stored = true;
		await time.tickAsync(1_000);
		assert.strictEqual(await pending, true);
		assert.ok(child.kill.calledOnceWithExactly("SIGTERM"));
		assert.ok(child.stdin.writableEnded);
		child.emit("exit", 0);
		assert.strictEqual(time.countTimers(), 0);

		const [cmd, args, options] = spawnStub.firstCall.args as [string, string[], childProcess.SpawnOptions];
		assert.strictEqual(cmd, "/fake/claude");
		assert.deepStrictEqual(args, ["--output-format", "stream-json", "--verbose", "--input-format", "stream-json"]);
		assert.strictEqual(options.env!.CLAUDE_CODE_OAUTH_TOKEN, undefined, "must use the stored credentials");
		assert.strictEqual(options.env!.ANTHROPIC_API_KEY, undefined);
		const request = JSON.parse(written.join("").trim());
		assert.deepStrictEqual(request.request, { subtype: "initialize" });
		assert.strictEqual(request.type, "control_request");
	});

	test("cleans up after an early exit and a spawn error, emitted or thrown", async () => {
		const time = useClock();

		const exiting = fakeCli();
		spawnStub.returns(exiting.child);
		const early = refreshClaudeToken("/fake/claude", notRenewed);
		exiting.child.emit("exit", 1);
		assert.strictEqual(await early, false);

		resetRefreshCooldown();
		const quick = fakeCli();
		spawnStub.returns(quick.child);
		const lastLook = refreshClaudeToken("/fake/claude", renewed);
		quick.child.emit("exit", 0);
		assert.strictEqual(await lastLook, true, "looks once more when the CLI stops");
		quick.child.emit("exit", 0);

		resetRefreshCooldown();
		const broken = fakeCli();
		broken.child.pid = undefined;
		spawnStub.returns(broken.child);
		const failed = refreshClaudeToken("/fake/claude", notRenewed);
		broken.child.emit("error", new Error("ENOENT"));
		assert.strictEqual(await failed, false);

		resetRefreshCooldown();
		spawnStub.throws(new Error("spawn ENOEXEC"));
		assert.strictEqual(await refreshClaudeToken("/fake/claude", notRenewed), false);

		// The fakes do not stop when told to, so only their kill timers can be left.
		await time.tickAsync(KILL_DELAY_MS);
		assert.strictEqual(time.countTimers(), 0);
	});

	test("gives up after the timeout, and kills the CLI only if it does not stop by itself", async () => {
		const time = useClock();
		const { child } = fakeCli();
		spawnStub.returns(child);
		const looks = sinon.stub().rejects(new Error("Keychain is locked"));

		const pending = refreshClaudeToken("/fake/claude", looks, 10_000);
		await time.tickAsync(9_999);
		assert.strictEqual(looks.callCount, 9, "goes on when the store cannot be read");
		assert.ok(child.kill.notCalled);
		await time.tickAsync(1);
		assert.strictEqual(await pending, false);
		assert.ok(child.kill.calledOnceWithExactly("SIGTERM"));
		await time.tickAsync(KILL_DELAY_MS);
		assert.ok(child.kill.calledTwice && child.kill.lastCall.calledWithExactly("SIGKILL"));
		assert.strictEqual(time.countTimers(), 0);

		resetRefreshCooldown();
		spawnStub.returns(fakeCli().child);
		const longest = refreshClaudeToken("/fake/claude", notRenewed, 10 * REFRESH_TIMEOUT_MS);
		await time.tickAsync(REFRESH_TIMEOUT_MS);
		assert.strictEqual(await longest, false, "other windows do not wait for longer than this");
	});

	test("does nothing without a CLI, and not twice within the cooldown", async () => {
		assert.strictEqual(await refreshClaudeToken("", renewed), false);
		assert.strictEqual(spawnStub.callCount, 0);

		const time = useClock();
		const attempt = async () => {
			const pending = refreshClaudeToken("/fake/claude", renewed);
			await time.tickAsync(1_000);
			return pending;
		};
		spawnStub.callsFake(() => fakeCli().child);
		assert.strictEqual(await attempt(), true);
		assert.strictEqual(await attempt(), false, "within the cooldown");
		assert.strictEqual(spawnStub.callCount, 1);
		time.tick(REFRESH_COOLDOWN_MS + 1);
		assert.strictEqual(await attempt(), true);
		assert.strictEqual(spawnStub.callCount, 2);

		time.setSystemTime(Date.now() - 24 * 3_600_000);
		assert.strictEqual(otherWindowRenewalDeadline(), null);
		assert.strictEqual(await attempt(), true, "after the clock was set back");
	});

	test("allows another attempt at the next 5-minute poll", () => {
		assert.ok(REFRESH_COOLDOWN_MS < 5 * 60_000 - 10_000);
	});

	test("respects a renewal cooldown written by another window in the shared cache", async () => {
		spawnStub.callsFake(() => {
			const { child } = fakeCli();
			setImmediate(() => child.emit("exit", 0));
			return child;
		});
		writeCooldown({ backoffUntil: new Date(Date.now() + 60_000).toISOString() });

		assert.strictEqual(await refreshClaudeToken("/fake/claude", renewed), false, "blocked by another window's cooldown");
		assert.strictEqual(spawnStub.callCount, 0);

		resetRefreshCooldown();
		assert.strictEqual(await refreshClaudeToken("/fake/claude", renewed), true, "allowed after explicit cooldown reset");
		assert.strictEqual(spawnStub.callCount, 1);

		resetRefreshCooldown();
		writeCooldown({ backoffUntil: new Date(Date.now() + 24 * 3_600_000).toISOString() });
		assert.strictEqual(await refreshClaudeToken("/fake/claude", renewed), true, "set before the clock was set back");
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
		spawnStub.throws(new Error("spawn ENOEXEC"));
		assert.strictEqual(await refreshClaudeToken("/fake/claude", notRenewed), false);
		assert.strictEqual(otherWindowRenewalDeadline(), null, "its own attempt is not worth waiting for");
	});
});
