import type { TokenCounts } from "./types.ts";

/**
 * Convert a provider's usage object to tokentab's token shape.
 *
 * tokentab's `input` is uncached input only; cached tokens go in `cacheRead` and
 * the `cacheWrite*` fields. Providers disagree on whether their "input" count
 * already includes cached tokens, which is what these helpers settle.
 */

type Obj = Record<string, unknown>;

function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function obj(value: unknown): Obj {
  return typeof value === "object" && value !== null ? (value as Obj) : {};
}

function nonNegative(name: string, value: number): number {
  if (value < 0) throw new Error(`usage is inconsistent: ${name} would be ${value}`);
  return value;
}

function compact(counts: TokenCounts): TokenCounts {
  return Object.fromEntries(Object.entries(counts).filter(([, v]) => v !== 0)) as TokenCounts;
}

/**
 * Anthropic Messages API `usage`. `input_tokens` already excludes cache reads and
 * cache writes, so it maps straight to `input`. Thinking tokens are inside
 * `output_tokens`. Cache writes split by TTL when `cache_creation` is present;
 * otherwise they are all counted as 5-minute writes (the API's default TTL).
 */
export function fromAnthropicUsage(usage: unknown): TokenCounts {
  const u = obj(usage);
  const split = obj(u.cache_creation);
  const has5m = "ephemeral_5m_input_tokens" in split;
  const has1h = "ephemeral_1h_input_tokens" in split;
  return compact({
    input: num(u.input_tokens),
    output: num(u.output_tokens),
    cacheRead: num(u.cache_read_input_tokens),
    cacheWrite5m: has5m || has1h ? num(split.ephemeral_5m_input_tokens) : num(u.cache_creation_input_tokens),
    cacheWrite1h: num(split.ephemeral_1h_input_tokens),
  });
}

/**
 * OpenAI usage, from either the Chat Completions API (`prompt_tokens`,
 * `completion_tokens`, `prompt_tokens_details`) or the Responses API
 * (`input_tokens`, `output_tokens`, `input_tokens_details`). OpenRouter returns
 * the Chat Completions shape and works here too.
 *
 * The prompt count includes cached tokens and cache writes, so they are
 * subtracted to get uncached `input`. Reasoning tokens are already inside the
 * completion count and are reported as informational `reasoning` only.
 * 30-minute cache writes map to `cacheWrite5m` (the provider's default, shortest
 * retention) and 12-hour writes to `cacheWrite12h`.
 */
export function fromOpenAIUsage(usage: unknown): TokenCounts {
  const u = obj(usage);
  const responses = "input_tokens" in u || "output_tokens" in u;
  const prompt = num(responses ? u.input_tokens : u.prompt_tokens);
  const completion = num(responses ? u.output_tokens : u.completion_tokens);
  const inDetails = obj(responses ? u.input_tokens_details : u.prompt_tokens_details);
  const outDetails = obj(responses ? u.output_tokens_details : u.completion_tokens_details);
  const cached = num(inDetails.cached_tokens);
  const writeDetails = obj(inDetails.cache_write_tokens_details);
  const writes = num(inDetails.cache_write_tokens ?? u.cache_write_tokens);
  const write12h = num(writeDetails.ttl_12h_tokens);
  const write30m = "ttl_30m_tokens" in writeDetails ? num(writeDetails.ttl_30m_tokens) : writes - write12h;
  return compact({
    input: nonNegative("input", prompt - cached - write30m - write12h),
    output: completion,
    cacheRead: cached,
    cacheWrite5m: nonNegative("cacheWrite5m", write30m),
    cacheWrite12h: write12h,
    reasoning: num(outDetails.reasoning_tokens),
  });
}

/**
 * Gemini API `usageMetadata` (camelCase or snake_case). `promptTokenCount`
 * includes `cachedContentTokenCount`, and thinking tokens are reported apart
 * from `candidatesTokenCount` but billed as output, so they are added to `output`.
 * Tool-use prompt tokens are billed as input.
 */
export function fromGeminiUsage(usage: unknown): TokenCounts {
  const u = obj(usage);
  const pick = (camel: string, snake: string) => num(u[camel] ?? u[snake]);
  const prompt = pick("promptTokenCount", "prompt_token_count");
  const cached = pick("cachedContentTokenCount", "cached_content_token_count");
  const toolPrompt = pick("toolUsePromptTokenCount", "tool_use_prompt_token_count");
  const candidates = pick("candidatesTokenCount", "candidates_token_count");
  const thoughts = pick("thoughtsTokenCount", "thoughts_token_count");
  return compact({
    input: nonNegative("input", prompt - cached + toolPrompt),
    output: candidates + thoughts,
    cacheRead: cached,
    reasoning: thoughts,
  });
}
