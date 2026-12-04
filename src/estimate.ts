import { attoToDecimalString, attoToNumber, perTokenToPerMTok, toAtto } from "./decimal.ts";
import { resolveModel, suggestModels } from "./resolve.ts";
import { getDefaultSnapshot, snapshotInfo, type LoadedSnapshot } from "./snapshot.ts";
import {
  CACHE_WRITE_FIELDS,
  TOKEN_FIELDS,
  type BatchResult,
  type Breakdown,
  type EstimateRequest,
  type EstimateResult,
  type PricesUsed,
  type ServiceTier,
  type TokenField,
  type UnpricedCode,
} from "./types.ts";
import { validateBatch, validateRequest } from "./validate.ts";

export interface EstimateOptions {
  /** Price data to use. Default: the vendored snapshot. */
  snapshot?: LoadedSnapshot;
}

/** LiteLLM base field for each token type. */
export const BASE_FIELD: Record<TokenField, string> = {
  input: "input_cost_per_token",
  output: "output_cost_per_token",
  cacheRead: "cache_read_input_token_cost",
  cacheWrite5m: "cache_creation_input_token_cost",
  cacheWrite1h: "cache_creation_input_token_cost_above_1hr",
  cacheWrite12h: "cache_creation_input_token_cost_above_12hr",
};

export const TIER_SUFFIX: Record<ServiceTier, string> = {
  standard: "",
  batch: "_batches",
  flex: "_flex",
  priority: "_priority",
};

type PerMTokKey = Exclude<keyof PricesUsed, "tier" | "longContextApplied" | "longContextThreshold">;

const PRICE_KEY_OF: Record<TokenField, PerMTokKey> = {
  input: "inputPerMTok",
  output: "outputPerMTok",
  cacheRead: "cacheReadPerMTok",
  cacheWrite5m: "cacheWrite5mPerMTok",
  cacheWrite1h: "cacheWrite1hPerMTok",
  cacheWrite12h: "cacheWrite12hPerMTok",
};

/** The LiteLLM field name for one token type, band and tier. */
export function priceField(type: TokenField, threshold: number | null, tier: ServiceTier): string {
  const band = threshold === null ? "" : `_above_${threshold / 1000}k_tokens`;
  return `${BASE_FIELD[type]}${band}${TIER_SUFFIX[tier]}`;
}

/** Long-context thresholds (in prompt tokens) the entry carries prices for, ascending. */
export function longContextThresholds(prices: Map<string, bigint>): number[] {
  const found = new Set<number>();
  for (const key of prices.keys()) {
    const m = /_above_(\d+)k_tokens/.exec(key);
    if (m) found.add(Number(m[1]) * 1000);
  }
  return [...found].sort((a, b) => a - b);
}

/**
 * Estimate one request. Throws ValidationError for a malformed request; anything
 * well-formed that cannot be priced comes back `unpriced` with a reason, never as 0.
 */
export function estimate(request: EstimateRequest | unknown, options: EstimateOptions = {}): EstimateResult {
  return estimateValid(validateRequest(request), options.snapshot ?? getDefaultSnapshot());
}

/** Estimate several requests and total the priced ones. Throws ValidationError if any item is malformed. */
export function estimateBatch(
  requests: EstimateRequest[] | unknown,
  options: EstimateOptions = {},
): BatchResult {
  const snapshot = options.snapshot ?? getDefaultSnapshot();
  const items = validateBatch(Array.isArray(requests) ? { items: requests } : requests).map((r) =>
    estimateValid(r, snapshot),
  );
  let total = 0n;
  const unpriced: BatchResult["unpriced"] = [];
  items.forEach((item, index) => {
    if (item.status === "priced") total += toAtto(item.costUsdExact);
    else unpriced.push({ index, model: item.model, code: item.reason.code, message: item.reason.message });
  });
  return {
    items,
    count: items.length,
    pricedCount: items.length - unpriced.length,
    unpricedCount: unpriced.length,
    totalUsd: attoToNumber(total),
    totalUsdExact: attoToDecimalString(total),
    unpriced,
    priceSnapshot: snapshotInfo(snapshot),
  };
}

function estimateValid(request: EstimateRequest, snapshot: LoadedSnapshot): EstimateResult {
  const tokens = request.tokens ?? {};
  const counts = Object.fromEntries(TOKEN_FIELDS.map((f) => [f, tokens[f] ?? 0])) as Record<TokenField, number>;
  const contextTokens =
    request.contextTokens ??
    counts.input + counts.cacheRead + CACHE_WRITE_FIELDS.reduce((sum, f) => sum + counts[f], 0);
  const tier: ServiceTier = request.serviceTier ?? "standard";
  const warnings: string[] = [];
  const priceSnapshot = snapshotInfo(snapshot);

  const unpriced = (
    code: UnpricedCode,
    message: string,
    extra: { field?: string; matched?: EstimateResult["matched"]; prices?: PricesUsed | null; suggestions?: string[] } = {},
  ): EstimateResult => ({
    model: request.model,
    matched: extra.matched ?? null,
    status: "unpriced",
    costUsd: null,
    costUsdExact: null,
    breakdown: null,
    prices: extra.prices ?? null,
    reason: extra.field ? { code, message, field: extra.field } : { code, message },
    ...(extra.suggestions ? { suggestions: extra.suggestions } : {}),
    contextTokens,
    warnings,
    priceSnapshot,
  });

  const matched = resolveModel(snapshot, request.model);
  if (!matched) {
    return unpriced("unknown-model", `no price entry for model "${request.model}"`, {
      suggestions: suggestModels(snapshot, request.model),
    });
  }
  if (matched.match !== "exact") {
    warnings.push(`model "${request.model}" was priced as "${matched.id}" (${matched.match})`);
  }

  const entry = snapshot.entries.get(matched.id)!;
  const prices = snapshot.atto.get(matched.id)!;
  if (entry.tieredPricing !== undefined && !prices.has(BASE_FIELD.input)) {
    return unpriced(
      "unsupported-pricing",
      `"${matched.id}" is priced in token ranges (tiered_pricing), which tokentab does not price`,
      { matched },
    );
  }

  const suffix = TIER_SUFFIX[tier];
  if (tier !== "standard" && !prices.has(`${BASE_FIELD.input}${suffix}`) && !prices.has(`${BASE_FIELD.output}${suffix}`)) {
    return unpriced("unsupported-tier", `"${matched.id}" has no ${tier} prices`, { matched });
  }

  // Long context: the highest band whose threshold the prompt exceeds. Every provider
  // whose rule we verified reprices the whole request, output included, not just the excess.
  const thresholds = longContextThresholds(prices);
  const threshold = [...thresholds].reverse().find((t) => contextTokens > t) ?? null;
  if (entry.maxInputTokens !== null && contextTokens > entry.maxInputTokens) {
    warnings.push(`contextTokens ${contextTokens} exceeds the model's listed max input of ${entry.maxInputTokens}`);
  }

  const used: PricesUsed = {
    inputPerMTok: null,
    outputPerMTok: null,
    cacheReadPerMTok: null,
    cacheWrite5mPerMTok: null,
    cacheWrite1hPerMTok: null,
    cacheWrite12hPerMTok: null,
    tier,
    longContextApplied: threshold !== null,
    longContextThreshold: threshold,
  };
  const breakdownAtto = {} as Record<TokenField, bigint>;
  let total = 0n;
  // Report every price that applies first, so an unpriced result still shows them all.
  for (const type of TOKEN_FIELDS) {
    const perToken = prices.get(priceField(type, threshold, tier));
    if (perToken !== undefined) used[PRICE_KEY_OF[type]] = perTokenToPerMTok(perToken);
  }
  for (const type of TOKEN_FIELDS) {
    const field = priceField(type, threshold, tier);
    const perToken = prices.get(field);
    if (counts[type] === 0) {
      breakdownAtto[type] = 0n;
      continue;
    }
    if (perToken === undefined) {
      return unpriced("missing-price", `"${matched.id}" has no price for ${type} tokens (${field})`, {
        field,
        matched,
        prices: used,
      });
    }
    breakdownAtto[type] = perToken * BigInt(counts[type]);
    total += breakdownAtto[type];
  }

  return {
    model: request.model,
    matched,
    status: "priced",
    costUsd: attoToNumber(total),
    costUsdExact: attoToDecimalString(total),
    breakdown: Object.fromEntries(TOKEN_FIELDS.map((f) => [f, attoToNumber(breakdownAtto[f])])) as Breakdown,
    prices: used,
    contextTokens,
    warnings,
    priceSnapshot,
  };
}
