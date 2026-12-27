/**
 * Anthropic list prices, used to estimate the cost of the token counts Claude
 * Code records locally.
 *
 * Source: https://platform.claude.com/docs/en/about-claude/pricing (2026-12-27)
 */

export interface ClaudeUsage {
	input_tokens?: number;
	output_tokens?: number;
	cache_creation_input_tokens?: number;
	cache_read_input_tokens?: number;
	/** Splits `cache_creation_input_tokens` by cache lifetime. */
	cache_creation?: { ephemeral_1h_input_tokens?: number };
	/** "fast" when the request ran in fast mode. */
	speed?: string;
}

/** USD per million tokens. */
interface ModelPrice {
	input: number;
	output: number;
	cacheRead: number;
}

/** Cache writes are priced relative to the input price, on every model. */
const CACHE_WRITE_5M = 1.25;
const CACHE_WRITE_1H = 2;

/** Fast mode doubles every price, on every model that has it. */
const FAST_MODE = 2;

/** Haiku 5.5 costs five times as much for prompts above this many tokens. */
const HAIKU_LONG_PROMPT_TOKENS = 100_000;
const HAIKU_LONG_PROMPT = 5;

/** First match wins, so exceptions come before the family they belong to. */
const PRICES: Array<[RegExp, ModelPrice]> = [
	[/(fable|mythos)-5-2/, { input: 8, output: 40, cacheRead: 0.2 }],
	[/(fable|mythos)-5-1/, { input: 10, output: 50, cacheRead: 0.25 }],
	[/fable|mythos/, { input: 10, output: 50, cacheRead: 1 }],
	[/opus-5-[56]/, { input: 4, output: 20, cacheRead: 0.2 }],
	[/opus-4-(1|0|\d{8})(?!\d)|opus-4$/, { input: 15, output: 75, cacheRead: 1.5 }],
	[/opus/, { input: 5, output: 25, cacheRead: 0.5 }],
	[/sonnet-5-[56]/, { input: 2, output: 10, cacheRead: 0.1 }],
	[/sonnet-5/, { input: 2, output: 10, cacheRead: 0.2 }],
	[/haiku-5/, { input: 0.1, output: 0.5, cacheRead: 0.01 }],
	[/haiku/, { input: 1, output: 5, cacheRead: 0.1 }],
];

/** Sonnet 4.x prices, also used when the model is missing or unknown. */
const DEFAULT_PRICE: ModelPrice = { input: 3, output: 15, cacheRead: 0.3 };

/** Estimated USD cost of one response. */
export function estimateClaudeCost(usage: ClaudeUsage, model = ""): number {
	const price = PRICES.find(([pattern]) => pattern.test(model))?.[1] ?? DEFAULT_PRICE;
	const input = usage.input_tokens ?? 0;
	const cacheRead = usage.cache_read_input_tokens ?? 0;
	const cacheWrite = usage.cache_creation_input_tokens ?? 0;
	const cacheWrite1h = Math.min(usage.cache_creation?.ephemeral_1h_input_tokens ?? 0, cacheWrite);

	let cost = input * price.input
		+ (usage.output_tokens ?? 0) * price.output
		+ cacheRead * price.cacheRead
		+ (cacheWrite - cacheWrite1h) * price.input * CACHE_WRITE_5M
		+ cacheWrite1h * price.input * CACHE_WRITE_1H;

	if (usage.speed === "fast") cost *= FAST_MODE;

	if (/haiku-5/.test(model) && input + cacheRead + cacheWrite > HAIKU_LONG_PROMPT_TOKENS) {
		cost *= HAIKU_LONG_PROMPT;
	}

	return cost / 1_000_000;
}
