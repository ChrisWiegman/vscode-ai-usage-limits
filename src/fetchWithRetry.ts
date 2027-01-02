/**
 * Wraps `fetch` with automatic retry logic for 429 Too Many Requests responses.
 * Respects the `Retry-After` response header when present; otherwise uses
 * exponential backoff (1s, 2s, 4s, …) with a configurable maximum.
 *
 * Throws `RateLimitError` when retries are exhausted or the requested delay
 * exceeds the maximum — callers receive a typed, actionable error rather than
 * a raw 429 response.  The maximum is short: a longer wait belongs in the
 * shared backoff marker, not in a refresh the status bar is waiting for.
 */

const MAX_RETRIES = 3;
const BASE_DELAY_MS = 1_000;
const FETCH_TIMEOUT_MS = 10_000;
const MAX_RETRY_DELAY_MS = 5_000;

/** The longest `Retry-After` to respect. Without a limit, a nonsensical one would
 *  stop all requests for good, or not even fit in a date. */
const MAX_RETRY_AFTER_MS = 24 * 60 * 60 * 1000;

/** No retry starts later than this after the first attempt. */
const RETRY_WINDOW_MS = 10_000;

/** The longest that a request can take, with its retries and reading the answer. */
export const MAX_FETCH_DURATION_MS = RETRY_WINDOW_MS + FETCH_TIMEOUT_MS;

/** Thrown when the API returns 429 and all retry attempts are exhausted. */
export class RateLimitError extends Error {
	readonly retryAfter: Date | null;

	constructor(retryAfter: Date | null) {
		const when = retryAfter ? ` Try again after ${retryAfter.toLocaleTimeString()}.` : "";

		super(`API rate limit exceeded.${when}`);
		this.name = "RateLimitError";
		this.retryAfter = retryAfter;
	}
}

export async function fetchWithRetry(
	url: string,
	init?: RequestInit,
): Promise<Response> {
	const startedAt = Date.now();
	let attempt = 0;

	while (true) {
		let response: Response;

		try {
			// The signal stays active after the headers arrive, so it also covers
			// reading the body.
			response = await fetch(url, { ...init, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
		} catch (err) {
			throw describeFetchError(err, url);
		}

		if (response.status !== 429) {
			return response;
		}

		const retryAfterMs = parseRetryAfter(response.headers.get("Retry-After"));

		// Release the connection even when the provider streams an error body.
		await response.body?.cancel().catch(() => undefined);

		if (attempt >= MAX_RETRIES) {
			throw new RateLimitError(retryAfterMs !== null ? new Date(Date.now() + retryAfterMs) : null);
		}

		const delayMs = retryAfterMs ?? BASE_DELAY_MS * Math.pow(2, attempt);

		if (delayMs > MAX_RETRY_DELAY_MS) {
			throw new RateLimitError(new Date(Date.now() + delayMs));
		}

		if (Date.now() - startedAt + delayMs > RETRY_WINDOW_MS) {
			throw new RateLimitError(retryAfterMs !== null ? new Date(Date.now() + retryAfterMs) : null);
		}

		await sleep(delayMs);

		attempt++;
	}
}

/**
 * Reads the JSON object in `response`, the answer to a request for `url`. Throws
 * an error worth showing when there is none, as with the sign-in page of a network.
 */
export async function readJsonObject<T extends object>(response: Response, url: string): Promise<T> {
	let data: unknown;

	try {
		data = await response.json();
	} catch (err) {
		if (!(err instanceof SyntaxError)) throw describeFetchError(err, url);
	}

	if (typeof data !== "object" || data === null || Array.isArray(data)) {
		throw new Error(`${new URL(url).host} sent an unexpected answer. A proxy or the sign-in page of a network may be in between.`);
	}

	return data as T;
}

/** Turns fetch's opaque failures ("fetch failed") into something worth showing. */
function describeFetchError(err: unknown, url: string): unknown {
	if (!(err instanceof Error)) return err;

	const host = new URL(url).host;

	if (err.name === "TimeoutError" || err.name === "AbortError") {
		return new Error(`${host} did not respond within ${FETCH_TIMEOUT_MS / 1_000}s`, { cause: err });
	}

	if (err instanceof TypeError) {
		const code = (err.cause as { code?: string } | undefined)?.code;

		return new Error(`Could not reach ${host}${code ? ` (${code})` : ""}`, { cause: err });
	}

	return err;
}

function parseRetryAfter(header: string | null): number | null {
	if (!header) return null;

	const trimmed = header.trim();

	if (!trimmed) return null;

	const seconds = Number(trimmed);

	if (Number.isFinite(seconds) && seconds >= 0) {
		return Math.min(seconds * 1_000, MAX_RETRY_AFTER_MS);
	}

	// HTTP-date format
	const date = new Date(trimmed);

	if (!Number.isNaN(date.getTime())) {
		return Math.min(Math.max(0, date.getTime() - Date.now()), MAX_RETRY_AFTER_MS);
	}

	return null;
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}
