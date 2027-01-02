import * as assert from "assert";
import * as sinon from "sinon";
import { stubForSource } from "./stubs";
import { MAX_FETCH_DURATION_MS, RateLimitError, fetchWithRetry, readJsonObject } from "../../src/fetchWithRetry";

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

	test("cancels unused rate-limit bodies before retrying or giving up", async () => {
		const first = new Response("busy", { status: 429, headers: { "Retry-After": "0" } });
		const last = new Response("busy", { status: 429, headers: { "Retry-After": "20" } });

		fetchStub.onFirstCall().resolves(first);
		fetchStub.onSecondCall().resolves(last);

		await assert.rejects(fetchWithRetry(URL_UNDER_TEST), RateLimitError);
		assert.ok(first.bodyUsed);
		assert.ok(last.bodyUsed);
	});

	test("gives up at once when asked to wait longer than a refresh should take", async () => {
		fetchStub.resolves(new Response(null, { status: 429, headers: { "Retry-After": "20" } }));

		await assert.rejects(fetchWithRetry(URL_UNDER_TEST), (err: unknown) => {
			assert.ok(err instanceof RateLimitError);
			assert.ok(Math.abs(err.retryAfter!.getTime() - Date.now() - 20_000) < 2_000);
			assert.ok(!err.message.includes("Anthropic"), "also used for OpenAI");
			return true;
		});
		assert.strictEqual(fetchStub.callCount, 1);
	});

	test("ignores whitespace-only and non-finite Retry-After headers instead of misparsing them", async () => {
		const clock = sinon.useFakeTimers({ shouldAdvanceTime: false });

		try {
			fetchStub.onCall(0).resolves(new Response(null, { status: 429, headers: { "Retry-After": "   " } }));
			fetchStub.onCall(1).resolves(new Response(null, { status: 429, headers: { "Retry-After": "Infinity" } }));
			fetchStub.onCall(2).resolves(new Response(null, { status: 429, headers: { "Retry-After": "Infinity" } }));
			fetchStub.onCall(3).resolves(new Response(null, { status: 429, headers: { "Retry-After": "Infinity" } }));

			const pending = assert.rejects(fetchWithRetry(URL_UNDER_TEST), (err: unknown) => {
				assert.ok(err instanceof RateLimitError);
				assert.strictEqual(err.retryAfter, null);
				assert.ok(!err.message.includes("Invalid Date"), err.message);
				return true;
			});
			// Exhaust exponential backoff (1s + 2s + 4s); neither header should retry immediately or yield Invalid Date.
			await clock.tickAsync(500);
			assert.strictEqual(fetchStub.callCount, 1, "whitespace-only header should not retry immediately");
			await clock.tickAsync(10_000);

			await pending;
			assert.strictEqual(fetchStub.callCount, 4);
		} finally {
			clock.restore();
		}
	});

	test("describes timeouts and connection failures", async () => {
		fetchStub.rejects(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
		await assert.rejects(fetchWithRetry(URL_UNDER_TEST), /api\.example\.com did not respond within 10s/);

		fetchStub.rejects(new TypeError("fetch failed", { cause: { code: "ENOTFOUND" } }));
		await assert.rejects(fetchWithRetry(URL_UNDER_TEST), /Could not reach api\.example\.com \(ENOTFOUND\)/);
	});

	test("does not wait for longer than a day, whatever the server asks for", async () => {
		for (const [header, hours] of [["7200", 2], ["99999999999999", 24], ["Fri, 31 Dec 9999 23:59:59 GMT", 24]] as const) {
			fetchStub.resolves(new Response(null, { status: 429, headers: { "Retry-After": header } }));

			await assert.rejects(fetchWithRetry(URL_UNDER_TEST), (err: unknown) => {
				assert.ok(err instanceof RateLimitError);
				assert.ok(Math.abs(err.retryAfter!.getTime() - Date.now() - hours * 3_600_000) < 2_000, header);
				return true;
			});
		}
	});

	test("does not keep retrying a slow server", async () => {
		const clock = sinon.useFakeTimers({ now: Date.now() });

		try {
			fetchStub.callsFake(async () => {
				await new Promise((resolve) => setTimeout(resolve, 9_000));
				return new Response(null, { status: 429, headers: { "Retry-After": "5" } });
			});
			const startedAt = Date.now();
			const pending = assert.rejects(fetchWithRetry(URL_UNDER_TEST), RateLimitError);
			await clock.tickAsync(MAX_FETCH_DURATION_MS);
			await pending;
			assert.strictEqual(fetchStub.callCount, 1);
			assert.ok(Date.now() - startedAt <= MAX_FETCH_DURATION_MS);
		} finally {
			clock.restore();
		}
	});

	test("describes answers without a JSON object, and failures while reading them", async () => {
		const read = (response: Response) => readJsonObject(response, URL_UNDER_TEST);

		assert.deepStrictEqual(await read(new Response("{\"a\":1}")), { a: 1 });

		for (const body of ["<html></html>", "null", "[]", ""]) {
			await assert.rejects(read(new Response(body)), /^Error: api\.example\.com sent an unexpected answer/);
		}

		const timeout = new DOMException("The operation was aborted due to timeout", "TimeoutError");
		const stalled = new ReadableStream({ start: (controller) => controller.error(timeout) });
		await assert.rejects(read(new Response(stalled)), /api\.example\.com did not respond within 10s/);
	});
});
