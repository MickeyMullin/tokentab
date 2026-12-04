import { describe, expect, test } from "bun:test";
import { estimate, estimateBatch, ValidationError, type EstimateRequest, type PricedResult, type UnpricedResult } from "../src/index.ts";
import { snapshot } from "./fixtures.ts";

const opts = { snapshot };
const priced = (request: EstimateRequest | unknown): PricedResult => {
  const result = estimate(request, opts);
  if (result.status !== "priced") throw new Error(`expected priced, got ${JSON.stringify(result.reason)}`);
  return result;
};
const unpriced = (request: EstimateRequest | unknown): UnpricedResult => {
  const result = estimate(request, opts);
  if (result.status !== "unpriced") throw new Error(`expected unpriced, got ${result.costUsdExact}`);
  return result;
};

describe("each token type priced alone", () => {
  // acme-large: $3 in, $15 out, $0.30 cache read, $3.75 5m write, $6 1h write, per MTok.
  const cases: Array<[string, string]> = [
    ["input", "3"],
    ["output", "15"],
    ["cacheRead", "0.3"],
    ["cacheWrite5m", "3.75"],
    ["cacheWrite1h", "6"],
  ];
  for (const [field, expected] of cases) {
    test(`${field}: one million tokens`, () => {
      const r = priced({ model: "acme-large", tokens: { [field]: 1_000_000 }, contextTokens: 0 });
      expect(r.costUsdExact).toBe(expected);
      expect(r.costUsd).toBe(Number(expected));
      expect(r.breakdown[field as keyof typeof r.breakdown]).toBe(Number(expected));
      const others = Object.entries(r.breakdown).filter(([k]) => k !== field);
      expect(others.every(([, v]) => v === 0)).toBe(true);
    });
  }

  test("cacheWrite12h on a model that prices it", () => {
    const r = priced({ model: "acme-twelve", tokens: { cacheWrite12h: 1_000_000 } });
    expect(r.costUsdExact).toBe("5");
    expect(r.prices.cacheWrite12hPerMTok).toBe(5);
  });

  test("an empty request costs exactly zero for a known model", () => {
    const r = priced({ model: "acme-large" });
    expect(r.costUsd).toBe(0);
    expect(r.costUsdExact).toBe("0");
  });
});

describe("combined token types", () => {
  test("all five types together sum exactly", () => {
    const r = priced({
      model: "acme-large",
      tokens: { input: 12_000, output: 800, cacheRead: 45_000, cacheWrite5m: 3_000, cacheWrite1h: 1_000 },
    });
    // 0.036 + 0.012 + 0.0135 + 0.01125 + 0.006
    expect(r.costUsdExact).toBe("0.07875");
    expect(r.breakdown).toEqual({
      input: 0.036,
      output: 0.012,
      cacheRead: 0.0135,
      cacheWrite5m: 0.01125,
      cacheWrite1h: 0.006,
      cacheWrite12h: 0,
    });
    expect(r.contextTokens).toBe(61_000);
  });

  test("5-minute and 1-hour cache writes are priced separately", () => {
    const five = priced({ model: "acme-large", tokens: { cacheWrite5m: 10_000 } });
    const hour = priced({ model: "acme-large", tokens: { cacheWrite1h: 10_000 } });
    expect(five.costUsdExact).toBe("0.0375");
    expect(hour.costUsdExact).toBe("0.06");
    expect(five.prices.cacheWrite5mPerMTok).toBe(3.75);
    expect(five.prices.cacheWrite1hPerMTok).toBe(6);
  });

  test("reasoning is informational and never added to output", () => {
    const without = priced({ model: "acme-large", tokens: { output: 1000 } });
    const withReasoning = priced({ model: "acme-large", tokens: { output: 1000, reasoning: 600 } });
    expect(withReasoning.costUsdExact).toBe(without.costUsdExact);
  });
});

describe("long-context bands (whole request repriced)", () => {
  test("at the threshold the standard band applies", () => {
    const r = priced({ model: "acme-large", tokens: { input: 200_000, output: 1_000 } });
    expect(r.prices.longContextApplied).toBe(false);
    expect(r.prices.longContextThreshold).toBeNull();
    expect(r.costUsdExact).toBe("0.615"); // 200000*3 + 1000*15, per MTok
  });

  test("one token over the threshold reprices every token, output included", () => {
    const r = priced({ model: "acme-large", tokens: { input: 200_001, output: 1_000 } });
    expect(r.prices.longContextApplied).toBe(true);
    expect(r.prices.longContextThreshold).toBe(200_000);
    expect(r.prices.inputPerMTok).toBe(6);
    expect(r.prices.outputPerMTok).toBe(22.5);
    expect(r.costUsdExact).toBe("1.222506"); // 200001*6 + 1000*22.5, per MTok
  });

  test("cache reads and writes count toward the prompt size and take the long band", () => {
    const r = priced({ model: "acme-large", tokens: { input: 100_000, cacheRead: 90_000, cacheWrite5m: 10_000, cacheWrite1h: 1 } });
    expect(r.contextTokens).toBe(200_001);
    expect(r.prices.longContextApplied).toBe(true);
    // 100000*6 + 90000*0.6 + 10000*7.5 + 1*12, per MTok
    expect(r.costUsdExact).toBe("0.729012");
  });

  test("an explicit contextTokens selects the band", () => {
    const below = priced({ model: "acme-large", tokens: { input: 1_000 }, contextTokens: 150_000 });
    const above = priced({ model: "acme-large", tokens: { input: 1_000 }, contextTokens: 250_000 });
    expect(below.costUsdExact).toBe("0.003");
    expect(above.costUsdExact).toBe("0.006");
  });

  test("with two bands the highest crossed applies", () => {
    expect(priced({ model: "acme-banded", tokens: { input: 128_000 } }).prices.longContextThreshold).toBeNull();
    expect(priced({ model: "acme-banded", tokens: { input: 128_001 } }).prices.longContextThreshold).toBe(128_000);
    const top = priced({ model: "acme-banded", tokens: { input: 300_000 } });
    expect(top.prices.longContextThreshold).toBe(256_000);
    expect(top.costUsdExact).toBe("1.2");
  });

  test("a long-band price missing for a needed type is unpriced, not a fallback to standard", () => {
    const r = unpriced({ model: "acme-large", tokens: { input: 1, cacheRead: 1 }, contextTokens: 300_000, serviceTier: "priority" });
    expect(r.reason.code).toBe("missing-price");
    expect(r.reason.field).toBe("cache_read_input_token_cost_above_200k_tokens_priority");
  });
});

describe("service tiers", () => {
  // Below acme-large's 200k long-context band.
  const tokens = { input: 100_000, output: 100_000 };
  test("standard is the default", () => {
    const r = priced({ model: "acme-large", tokens });
    expect(r.prices.tier).toBe("standard");
    expect(r.costUsdExact).toBe("1.8");
  });
  test("batch", () => expect(priced({ model: "acme-large", tokens, serviceTier: "batch" }).costUsdExact).toBe("0.9"));
  test("flex", () => expect(priced({ model: "acme-large", tokens, serviceTier: "flex" }).costUsdExact).toBe("0.9"));
  test("priority", () => expect(priced({ model: "acme-large", tokens, serviceTier: "priority" }).costUsdExact).toBe("3.6"));
  test("priority above the long-context threshold uses the combined field", () => {
    const r = priced({ model: "acme-large", tokens: { input: 300_000 }, serviceTier: "priority" });
    expect(r.prices.inputPerMTok).toBe(12);
    expect(r.costUsdExact).toBe("3.6");
  });
  test("an unsupported tier is an unpriced result, never standard", () => {
    const r = unpriced({ model: "acme-small", tokens, serviceTier: "batch" });
    expect(r.reason.code).toBe("unsupported-tier");
    expect(r.costUsd).toBeNull();
    expect(r.matched?.id).toBe("acme-small");
  });
  test("a supported tier missing one needed field names that field", () => {
    const r = unpriced({ model: "acme-large", tokens: { cacheRead: 5 }, serviceTier: "batch" });
    expect(r.reason).toEqual({
      code: "missing-price",
      message: expect.stringContaining("cacheRead"),
      field: "cache_read_input_token_cost_batches",
    });
  });
});

describe("unknown and partly priced models", () => {
  test("an unknown model is unpriced with null cost and suggestions, never 0", () => {
    const r = unpriced({ model: "acme-larg", tokens: { input: 1000 } });
    expect(r.costUsd).toBeNull();
    expect(r.costUsdExact).toBeNull();
    expect(r.breakdown).toBeNull();
    expect(r.matched).toBeNull();
    expect(r.reason.code).toBe("unknown-model");
    expect(r.suggestions!.length).toBeGreaterThan(0);
    expect(r.suggestions!.length).toBeLessThanOrEqual(5);
    expect(r.suggestions).toContain("acme-large");
  });

  test("an unknown model with zero tokens is still unpriced, not 0", () => {
    const r = unpriced({ model: "no-such-model" });
    expect(r.costUsd).toBeNull();
  });

  test("a model missing a needed price field is unpriced and names it", () => {
    const r = unpriced({ model: "acme-small", tokens: { input: 10, cacheWrite5m: 10 } });
    expect(r.reason.code).toBe("missing-price");
    expect(r.reason.field).toBe("cache_creation_input_token_cost");
    expect(r.costUsd).toBeNull();
  });

  test("a missing field is fine when its token count is zero", () => {
    expect(priced({ model: "acme-small", tokens: { input: 10, cacheWrite5m: 0 } }).costUsdExact).toBe("0.000001");
  });

  test("a model priced only in token ranges is unpriced", () => {
    expect(unpriced({ model: "acme-ranged", tokens: { input: 10 } }).reason.code).toBe("unsupported-pricing");
  });
});

describe("model resolution", () => {
  test("exact", () => {
    const r = priced({ model: "acme-large", tokens: { input: 1 } });
    expect(r.matched).toEqual({ id: "acme-large", match: "exact", steps: [] });
    expect(r.warnings).toEqual([]);
  });
  test("an exact dated id wins over date-suffix stripping", () => {
    const r = priced({ model: "acme-large-20250101", tokens: { input: 1_000_000 } });
    expect(r.matched?.match).toBe("exact");
    expect(r.costUsdExact).toBe("1");
  });
  test("date suffix, both forms", () => {
    for (const model of ["acme-large-20260315", "acme-large-2026-03-15", "acme-large@20260315"]) {
      const r = priced({ model, tokens: { input: 1 } });
      expect(r.matched?.id).toBe("acme-large");
      expect(r.matched?.match).toBe("date-suffix");
      expect(r.warnings[0]).toContain("date-suffix");
    }
  });
  test("provider and router prefixes", () => {
    const r = priced({ model: "openrouter/acme-large", tokens: { input: 1 } });
    expect(r.matched).toEqual({
      id: "acme-large",
      match: "prefix",
      steps: [{ step: "prefix", from: "openrouter/acme-large", to: "acme-large" }],
    });
  });
  test("google/ maps onto LiteLLM's gemini/ entries", () => {
    const r = priced({ model: "google/gemini-test-pro", tokens: { input: 1 } });
    expect(r.matched?.id).toBe("gemini/gemini-test-pro");
    expect(r.matched?.match).toBe("prefix");
    expect(priced({ model: "gemini-test-pro", tokens: { input: 1 } }).matched?.id).toBe("gemini/gemini-test-pro");
  });
  test("dotted Claude versions are an alias for the dashed id", () => {
    const r = priced({ model: "anthropic/claude-test-4.5", tokens: { input: 1 } });
    expect(r.matched?.id).toBe("claude-test-4-5");
    expect(r.matched?.match).toBe("prefix+alias");
  });
  test("steps combine in order", () => {
    const r = priced({ model: "OpenRouter/Anthropic/Claude-Test-4.5-20260101", tokens: { input: 1 } });
    expect(r.matched?.id).toBe("claude-test-4-5");
    expect(r.matched?.match).toBe("case+prefix+alias+date-suffix");
    expect(r.matched?.steps.map((s) => s.to)).toEqual([
      "openrouter/anthropic/claude-test-4.5-20260101",
      "claude-test-4.5-20260101",
      "claude-test-4-5-20260101",
      "claude-test-4-5",
    ]);
  });
  test("no fuzzy matching: a near miss stays unknown", () => {
    expect(unpriced({ model: "acme-large-v2", tokens: { input: 1 } }).reason.code).toBe("unknown-model");
  });
});

describe("precision", () => {
  test("a single token at the smallest price is exact", () => {
    const r = priced({ model: "acme-tiny", tokens: { input: 1 } });
    expect(r.costUsdExact).toBe("0.000000001");
    expect(r.costUsd).toBe(1e-9);
  });
  test("a huge request is exact to the last digit", () => {
    const r = priced({ model: "acme-huge", tokens: { input: 10_000_000_000, output: 10_000_000_000 } });
    expect(r.costUsdExact).toBe("7500000");
    const odd = priced({ model: "acme-huge", tokens: { input: 9_999_999_999, output: 1 } });
    expect(odd.costUsdExact).toBe("1500000.00045"); // 9999999999*150 + 1*600, per MTok
  });
  test("sums do not drift the way floats do", () => {
    // Ten requests of $0.1 each: 0.1 added ten times in floating point is 0.9999999999999999.
    const items = Array.from({ length: 10 }, () => ({ model: "acme-tiny", tokens: { input: 100_000_000 } }));
    const batch = estimateBatch(items, opts);
    expect(batch.totalUsdExact).toBe("1");
    expect(batch.totalUsd).toBe(1);
  });
});

describe("batch", () => {
  test("totals priced items and lists the unpriced ones", () => {
    const batch = estimateBatch(
      {
        items: [
          { model: "acme-large", tokens: { input: 100_000 } },
          { model: "nope-1", tokens: { input: 5 } },
          { model: "acme-small", tokens: { output: 1_000_000 } },
          { model: "acme-small", tokens: { cacheRead: 1 } },
        ],
      },
      opts,
    );
    expect(batch.count).toBe(4);
    expect(batch.pricedCount).toBe(2);
    expect(batch.unpricedCount).toBe(2);
    expect(batch.totalUsdExact).toBe("0.7"); // 100000 x $3 + 1000000 x $0.40, per MTok
    expect(batch.unpriced.map((u) => [u.index, u.code])).toEqual([
      [1, "unknown-model"],
      [3, "missing-price"],
    ]);
    expect(batch.items[1]!.costUsd).toBeNull();
  });
  test("a malformed item fails the whole batch with its index", () => {
    try {
      estimateBatch({ items: [{ model: "acme-large" }, { model: "acme-large", tokens: { input: -1 } }] }, opts);
      throw new Error("expected a ValidationError");
    } catch (err) {
      expect(err).toBeInstanceOf(ValidationError);
      expect((err as ValidationError).issues[0]!.path).toBe("items[1].tokens.input");
    }
  });
  test("over the maximum is rejected", () => {
    const items = Array.from({ length: 1001 }, () => ({ model: "acme-large" }));
    expect(() => estimateBatch({ items }, opts)).toThrow(ValidationError);
  });
});
