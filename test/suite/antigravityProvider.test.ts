import * as assert from "assert";
import * as sinon from "sinon";
import * as vscode from "vscode";
import { stubForSource } from "./stubs";
import fs = require("fs");
import antigravity = require("../../src/antigravityUsage");
import { AntigravityProvider } from "../../src/providers/antigravityProvider";
import { BudgetInfo } from "../../src/types";

const BUDGET: BudgetInfo = { fiveHour: { used: 5, limit: 100, unit: "percent" }, oneWeek: null };

suite("AntigravityProvider", () => {
	let provider: AntigravityProvider;
	let enabled: sinon.SinonStub;
	let getExtension: sinon.SinonStub;
	let findCli: sinon.SinonStub;
	let readUsage: sinon.SinonStub;
	let cacheFile: string | undefined;

	setup(() => {
		provider = new AntigravityProvider();
		cacheFile = undefined;
		enabled = sinon.stub(provider, "isEnabled").returns(true);
		getExtension = sinon.stub(vscode.extensions, "getExtension").returns({} as vscode.Extension<unknown>);
		findCli = sinon.stub(antigravity, "findAgyCli").returns("/fake/agy");
		readUsage = sinon.stub(antigravity, "readAntigravityUsage").resolves(BUDGET);
		stubForSource(fs, "mkdirSync");
		stubForSource(fs, "renameSync");
		stubForSource(fs, "readFileSync").callsFake(() => {
			if (cacheFile === undefined) throw new Error("ENOENT");
			return cacheFile;
		});
		stubForSource(fs, "writeFileSync").callsFake((_path: string, data: string) => {
			cacheFile = data;
		});
	});

	teardown(() => {
		sinon.restore();
	});

	test("is turned on by default", () => {
		enabled.restore();
		assert.strictEqual(provider.isEnabled(), true);
	});

	test("does not run the CLI when turned off or without the extension", async () => {
		enabled.returns(false);
		assert.strictEqual((await provider.getStatus()).available, false);

		enabled.returns(true);
		getExtension.returns(undefined);
		assert.strictEqual((await provider.getStatus()).available, false);
		assert.strictEqual(readUsage.callCount, 0);
	});

	test("reads the usage once and then takes it from the cache", async () => {
		const first = await provider.getStatus();
		const second = await provider.getStatus();

		assert.strictEqual(first.budget?.fiveHour?.used, 5);
		assert.ok(first.budget?.fetchedAt);
		assert.strictEqual(second.budget?.fiveHour?.used, 5);
		assert.strictEqual(readUsage.callCount, 1);
	});

	test("tells a missing sign-in from an error", async () => {
		readUsage.rejects(new antigravity.NotSignedInError("Not signed in"));
		assert.deepStrictEqual(
			await provider.getStatus(),
			{ available: true, authenticated: false, budget: null, error: null },
		);

		readUsage.rejects(new Error("no network"));
		const failed = await provider.getStatus();
		assert.strictEqual(failed.authenticated, true);
		assert.strictEqual(failed.error, "no network");
	});

	test("asks to log in when Antigravity has not installed its CLI yet", async () => {
		findCli.returns(undefined);
		assert.deepStrictEqual(
			await provider.getStatus(),
			{ available: true, authenticated: false, budget: null, error: null },
		);
		assert.strictEqual(readUsage.callCount, 0);
	});
});
