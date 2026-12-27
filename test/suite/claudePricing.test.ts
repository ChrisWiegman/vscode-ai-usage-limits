import * as assert from "assert";
import { ClaudeUsage, estimateClaudeCost } from "../../src/claudePricing";

const M = 1_000_000;

function assertCost(usage: ClaudeUsage, model: string | undefined, expected: number): void {
	const actual = estimateClaudeCost(usage, model);
	assert.ok(Math.abs(actual - expected) < 0.0001, `${model}: expected ${expected}, got ${actual}`);
}

suite("estimateClaudeCost", () => {
	test("uses the list price of the model", () => {
		const usage = { input_tokens: M, output_tokens: M, cache_read_input_tokens: M };

		assertCost(usage, "claude-fable-5-2", 48.2);
		assertCost(usage, "claude-fable-5-1", 60.25);
		assertCost(usage, "claude-fable-5", 61);
		assertCost(usage, "claude-opus-5-6", 24.2);
		assertCost(usage, "claude-opus-5", 30.5);
		assertCost(usage, "claude-opus-4-8", 30.5);
		assertCost(usage, "claude-opus-4-5-20251101", 30.5);
		assertCost(usage, "claude-opus-4-1-20250805", 91.5);
		assertCost(usage, "claude-opus-4-20250514", 91.5);
		assertCost(usage, "claude-sonnet-5-6", 12.1);
		assertCost(usage, "claude-sonnet-5", 12.2);
		assertCost(usage, "claude-sonnet-4-6", 18.3);
		assertCost(usage, "claude-haiku-4-5-20251001", 6.1);
	});

	test("falls back to Sonnet 4 prices for a missing or unknown model", () => {
		assertCost({ input_tokens: M, output_tokens: M }, undefined, 18);
		assertCost({ input_tokens: M, output_tokens: M }, "something-else", 18);
	});

	test("prices cache writes by lifetime", () => {
		assertCost({ cache_creation_input_tokens: M }, "claude-opus-5-6", 5);
		assertCost(
			{ cache_creation_input_tokens: M, cache_creation: { ephemeral_1h_input_tokens: M / 2 } },
			"claude-opus-5-6",
			6.5,
		);
	});

	test("applies fast mode and Haiku 5.5 long-prompt prices", () => {
		assertCost({ output_tokens: M, speed: "fast" }, "claude-opus-5-6", 40);
		assertCost({ input_tokens: 100_000 }, "claude-haiku-5-5", 0.01);
		assertCost({ input_tokens: 200_000 }, "claude-haiku-5-5", 0.1);
	});
});
