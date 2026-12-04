import { describe, expect, test } from "bun:test";
import { estimate, type EstimateRequest } from "../src/index.ts";

/**
 * Hand-computed cases against the vendored snapshot. Each one records the
 * provider page its prices came from and the date it was checked. When a price
 * refresh breaks one of these, re-check the page: either the provider changed
 * its price (update the case and its date) or the data is wrong (fix upstream).
 */
interface Golden {
  name: string;
  page: string;
  checked: string;
  arithmetic: string;
  request: EstimateRequest;
  expectedUsd: string;
  longContext?: boolean;
}

const GOLDEN: Golden[] = [
  {
    name: "Claude Opus 5.5, the pricing page's own worked example (tokens only, runtime excluded)",
    page: "https://platform.claude.com/docs/en/about-claude/pricing",
    checked: "2026-12-04",
    arithmetic: "50,000 x $4/MTok + 15,000 x $20/MTok = $0.20 + $0.30",
    request: { model: "claude-opus-5-5", tokens: { input: 50_000, output: 15_000 } },
    expectedUsd: "0.5",
  },
  {
    name: "Claude Opus 5.5, the worked example with 40,000 cache reads",
    page: "https://platform.claude.com/docs/en/about-claude/pricing",
    checked: "2026-12-04",
    arithmetic: "10,000 x $4 + 40,000 x $0.20 + 15,000 x $20, per MTok = $0.04 + $0.008 + $0.30",
    request: { model: "claude-opus-5-5", tokens: { input: 10_000, cacheRead: 40_000, output: 15_000 } },
    expectedUsd: "0.348",
  },
  {
    name: "Claude Haiku 5.5 over 100,000 prompt tokens (cache reads count toward the prompt)",
    page: "https://platform.claude.com/docs/en/about-claude/pricing",
    checked: "2026-12-04",
    arithmetic: "100,000 x $0.50 + 50,000 x $0.05 + 2,000 x $2.50, per MTok = $0.05 + $0.0025 + $0.005",
    request: { model: "claude-haiku-5-5", tokens: { input: 100_000, cacheRead: 50_000, output: 2_000 } },
    expectedUsd: "0.0575",
    longContext: true,
  },
  {
    name: "GPT-5.5 at exactly 272K input stays short-context",
    page: "https://developers.openai.com/api/docs/pricing",
    checked: "2026-12-04",
    arithmetic: "272,000 x $5 + 10,000 x $30, per MTok = $1.36 + $0.30",
    request: { model: "gpt-5.5", tokens: { input: 272_000, output: 10_000 } },
    expectedUsd: "1.66",
    longContext: false,
  },
  {
    name: "GPT-5.5 over 272K input is long-context for the whole request",
    page: "https://developers.openai.com/api/docs/pricing",
    checked: "2026-12-04",
    arithmetic: "300,000 x $10 + 10,000 x $45, per MTok = $3.00 + $0.45",
    request: { model: "gpt-5.5", tokens: { input: 300_000, output: 10_000 } },
    expectedUsd: "3.45",
    longContext: true,
  },
  {
    name: "GPT-6 Sol with 30-minute and 12-hour cache writes",
    page: "https://developers.openai.com/api/docs/pricing",
    checked: "2026-12-04",
    arithmetic:
      "20,000 x $2 + 100,000 x $0.20 + 10,000 x $2.50 (30m write) + 5,000 x $5 (12h write) + 3,000 x $10, per MTok",
    request: {
      model: "gpt-6-sol",
      tokens: { input: 20_000, cacheRead: 100_000, cacheWrite5m: 10_000, cacheWrite12h: 5_000, output: 3_000 },
    },
    expectedUsd: "0.14",
  },
  {
    name: "Gemini 3.1 Pro Preview over 200k prompt tokens, output including thinking",
    page: "https://ai.google.dev/gemini-api/docs/pricing",
    checked: "2026-12-04",
    arithmetic: "160,000 x $4 + 50,000 x $0.40 (cached) + 5,000 x $18, per MTok = $0.64 + $0.02 + $0.09",
    request: { model: "gemini/gemini-3.1-pro-preview", tokens: { input: 160_000, cacheRead: 50_000, output: 5_000 } },
    expectedUsd: "0.75",
    longContext: true,
  },
];

describe("golden cases from provider pricing pages", () => {
  for (const g of GOLDEN) {
    test(`${g.name} (${g.page}, checked ${g.checked})`, () => {
      const result = estimate(g.request);
      if (result.status !== "priced") throw new Error(`unpriced: ${JSON.stringify(result.reason)}`);
      expect(result.costUsdExact).toBe(g.expectedUsd);
      if (g.longContext !== undefined) expect(result.prices.longContextApplied).toBe(g.longContext);
    });
  }
});
