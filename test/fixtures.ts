import { prepareSnapshot, type Snapshot, type SnapshotEntry } from "../src/snapshot.ts";

/**
 * Invented models with round prices, so the pricing rules can be tested
 * independently of whatever the vendored snapshot holds this week.
 */
const entry = (prices: Record<string, number>, extra: Partial<SnapshotEntry> = {}): SnapshotEntry => ({
  provider: "acme",
  mode: "chat",
  maxInputTokens: 1_000_000,
  source: null,
  prices,
  ...extra,
});

export const fixture: Snapshot = {
  meta: {
    source: "fixture",
    url: "https://example.invalid/prices.json",
    fetchedAt: "2026-01-01T00:00:00.000Z",
    sha256: "0".repeat(64),
    license: "test",
    upstreamEntries: 9,
    modelCount: 9,
  },
  models: {
    // $3 in, $15 out, $0.30 cache read, $3.75 5m write, $6 1h write; long band above 200k.
    "acme-large": entry({
      input_cost_per_token: 3e-6,
      output_cost_per_token: 15e-6,
      cache_read_input_token_cost: 3e-7,
      cache_creation_input_token_cost: 3.75e-6,
      cache_creation_input_token_cost_above_1hr: 6e-6,
      input_cost_per_token_above_200k_tokens: 6e-6,
      output_cost_per_token_above_200k_tokens: 22.5e-6,
      cache_read_input_token_cost_above_200k_tokens: 6e-7,
      cache_creation_input_token_cost_above_200k_tokens: 7.5e-6,
      cache_creation_input_token_cost_above_1hr_above_200k_tokens: 12e-6,
      input_cost_per_token_batches: 1.5e-6,
      output_cost_per_token_batches: 7.5e-6,
      input_cost_per_token_flex: 1.5e-6,
      output_cost_per_token_flex: 7.5e-6,
      input_cost_per_token_priority: 6e-6,
      output_cost_per_token_priority: 30e-6,
      input_cost_per_token_above_200k_tokens_priority: 12e-6,
      output_cost_per_token_above_200k_tokens_priority: 45e-6,
    }),
    // An exact dated entry with its own price, to prove exact ids win over normalization.
    "acme-large-20250101": entry({ input_cost_per_token: 1e-6, output_cost_per_token: 1e-6 }),
    // No cache prices at all.
    "acme-small": entry({ input_cost_per_token: 1e-7, output_cost_per_token: 4e-7 }),
    // Two long-context bands; the highest one crossed applies.
    "acme-banded": entry({
      input_cost_per_token: 1e-6,
      output_cost_per_token: 2e-6,
      input_cost_per_token_above_128k_tokens: 2e-6,
      output_cost_per_token_above_128k_tokens: 4e-6,
      input_cost_per_token_above_256k_tokens: 4e-6,
      output_cost_per_token_above_256k_tokens: 8e-6,
    }),
    // A 12-hour cache write (OpenAI-style).
    "acme-twelve": entry({
      input_cost_per_token: 2e-6,
      output_cost_per_token: 1e-5,
      cache_read_input_token_cost: 2e-7,
      cache_creation_input_token_cost: 2.5e-6,
      cache_creation_input_token_cost_above_12hr: 5e-6,
    }),
    // Smallest price step upstream uses, and a very expensive model, for precision.
    "acme-tiny": entry({ input_cost_per_token: 1e-9, output_cost_per_token: 1e-8 }),
    "acme-huge": entry({ input_cost_per_token: 1.5e-4, output_cost_per_token: 6e-4 }),
    // Priced only in token ranges.
    "acme-ranged": entry({}, { tieredPricing: [{ input_cost_per_token: 1e-7, range: [0, 256000] }] }),
    // Provider-prefixed ids and a dotted-version alias target.
    "gemini/gemini-test-pro": entry({ input_cost_per_token: 2e-6, output_cost_per_token: 12e-6 }, { provider: "gemini" }),
    "claude-test-4-5": entry({ input_cost_per_token: 3e-6, output_cost_per_token: 15e-6 }, { provider: "anthropic" }),
  },
};

fixture.meta.modelCount = Object.keys(fixture.models).length;

export const snapshot = prepareSnapshot(fixture);
