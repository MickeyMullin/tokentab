import { describe, expect, test } from "bun:test";
import { fromAnthropicUsage, fromGeminiUsage, fromOpenAIUsage } from "../src/index.ts";

describe("usage converters", () => {
  test("Anthropic: input already excludes cache tokens; writes split by TTL", () => {
    expect(
      fromAnthropicUsage({
        input_tokens: 105,
        output_tokens: 6039,
        cache_read_input_tokens: 7123,
        cache_creation_input_tokens: 7345,
        cache_creation: { ephemeral_5m_input_tokens: 7000, ephemeral_1h_input_tokens: 345 },
      }),
    ).toEqual({ input: 105, output: 6039, cacheRead: 7123, cacheWrite5m: 7000, cacheWrite1h: 345 });
  });

  test("Anthropic: without the TTL split every write counts as 5-minute", () => {
    expect(fromAnthropicUsage({ input_tokens: 10, output_tokens: 2, cache_creation_input_tokens: 50 })).toEqual({
      input: 10,
      output: 2,
      cacheWrite5m: 50,
    });
  });

  test("OpenAI Chat Completions: cached tokens are inside prompt_tokens", () => {
    expect(
      fromOpenAIUsage({
        prompt_tokens: 2006,
        completion_tokens: 300,
        prompt_tokens_details: { cached_tokens: 1920 },
        completion_tokens_details: { reasoning_tokens: 128 },
      }),
    ).toEqual({ input: 86, output: 300, cacheRead: 1920, reasoning: 128 });
  });

  test("OpenAI Responses: cache writes split into 30-minute and 12-hour", () => {
    expect(
      fromOpenAIUsage({
        input_tokens: 50_000,
        output_tokens: 1_200,
        input_tokens_details: {
          cached_tokens: 30_000,
          cache_write_tokens: 15_000,
          cache_write_tokens_details: { ttl_30m_tokens: 10_000, ttl_12h_tokens: 5_000 },
        },
        output_tokens_details: { reasoning_tokens: 900 },
      }),
    ).toEqual({ input: 5_000, output: 1_200, cacheRead: 30_000, cacheWrite5m: 10_000, cacheWrite12h: 5_000, reasoning: 900 });
  });

  test("OpenAI: an inconsistent usage object throws instead of going negative", () => {
    expect(() => fromOpenAIUsage({ prompt_tokens: 10, prompt_tokens_details: { cached_tokens: 20 } })).toThrow("inconsistent");
  });

  test("Gemini: cached content is inside promptTokenCount; thoughts are billed as output", () => {
    expect(
      fromGeminiUsage({
        promptTokenCount: 210_000,
        cachedContentTokenCount: 50_000,
        candidatesTokenCount: 3_000,
        thoughtsTokenCount: 2_000,
        totalTokenCount: 215_000,
      }),
    ).toEqual({ input: 160_000, output: 5_000, cacheRead: 50_000, reasoning: 2_000 });
  });

  test("Gemini: snake_case and tool-use prompt tokens", () => {
    expect(fromGeminiUsage({ prompt_token_count: 100, tool_use_prompt_token_count: 20, candidates_token_count: 7 })).toEqual({
      input: 120,
      output: 7,
    });
  });

  test("a present but malformed count throws instead of becoming 0", () => {
    expect(() => fromOpenAIUsage({ prompt_tokens: "1000", completion_tokens: 5 })).toThrow("malformed");
    expect(() => fromAnthropicUsage({ input_tokens: 10, output_tokens: -1 })).toThrow("malformed");
    expect(() => fromGeminiUsage({ promptTokenCount: 1.5 })).toThrow("malformed");
    expect(() => fromAnthropicUsage({ input_tokens: Number.NaN })).toThrow("malformed");
  });

  test("absent and null counts are 0", () => {
    expect(fromOpenAIUsage({ prompt_tokens: 10, completion_tokens: null })).toEqual({ input: 10 });
  });
});
