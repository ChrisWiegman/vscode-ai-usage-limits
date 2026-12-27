import * as assert from "assert";
import * as sinon from "sinon";
import { stubForSource } from "./stubs";
import { fetchWithRetry } from "../../src/fetchWithRetry";

const URL_UNDER_TEST = "https://api.example.com/usage";

suite("fetchWithRetry", () => {
	let fetchStub: sinon.SinonStub;

	setup(() => {
		fetchStub = stubForSource(global, "fetch" as keyof typeof global);
	});

	teardown(() => {
		sinon.restore();
	});

	test("retries a 429 after a short Retry-After", async () => {
		fetchStub.onFirstCall().resolves(new Response(null, { status: 429, headers: { "Retry-After": "0" } }));
		fetchStub.onSecondCall().resolves(new Response("{}", { status: 200 }));

		assert.strictEqual((await fetchWithRetry(URL_UNDER_TEST)).status, 200);
		assert.strictEqual(fetchStub.callCount, 2);
	});

	test("describes timeouts and connection failures", async () => {
		fetchStub.rejects(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
		await assert.rejects(fetchWithRetry(URL_UNDER_TEST), /api\.example\.com did not respond within 10s/);

		fetchStub.rejects(new TypeError("fetch failed", { cause: { code: "ENOTFOUND" } }));
		await assert.rejects(fetchWithRetry(URL_UNDER_TEST), /Could not reach api\.example\.com \(ENOTFOUND\)/);
	});
});
