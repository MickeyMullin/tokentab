/** Token types that carry a price. `input` is uncached input only. */
export const TOKEN_FIELDS = [
  "input",
  "output",
  "cacheRead",
  "cacheWrite5m",
  "cacheWrite1h",
  "cacheWrite12h",
] as const;
export type TokenField = (typeof TOKEN_FIELDS)[number];

/** Cache-write fields, the ones counted into the default `contextTokens`. */
export const CACHE_WRITE_FIELDS = ["cacheWrite5m", "cacheWrite1h", "cacheWrite12h"] as const;

export const SERVICE_TIERS = ["standard", "batch", "flex", "priority"] as const;
export type ServiceTier = (typeof SERVICE_TIERS)[number];

/** Largest accepted value for any token count (ten billion). */
export const MAX_TOKENS = 10_000_000_000;
/** Largest number of items accepted by a batch estimate. */
export const MAX_BATCH_ITEMS = 1000;
/** Longest accepted model id. */
export const MAX_MODEL_LENGTH = 200;

export type TokenCounts = Partial<Record<TokenField, number>> & {
  /** Informational only: reasoning is already inside `output` and is never added again. */
  reasoning?: number;
};

export interface EstimateRequest {
  model: string;
  tokens?: TokenCounts;
  /** Prompt size used to pick a long-context tier. Default: input + cacheRead + every cacheWrite field. */
  contextTokens?: number;
  serviceTier?: ServiceTier;
}

export type MatchStep = "case" | "prefix" | "alias" | "date-suffix";

export interface ModelMatch {
  /** The price-entry id actually used. */
  id: string;
  /** "exact", or the normalization steps applied, joined with "+" in the order they ran. */
  match: "exact" | string;
  steps: Array<{ step: MatchStep; from: string; to: string }>;
}

export type UnpricedCode = "unknown-model" | "missing-price" | "unsupported-tier" | "unsupported-pricing";

export interface PriceSnapshotInfo {
  source: string;
  url: string;
  fetchedAt: string;
  sha256: string;
}

export interface PricesUsed {
  inputPerMTok: number | null;
  outputPerMTok: number | null;
  cacheReadPerMTok: number | null;
  cacheWrite5mPerMTok: number | null;
  cacheWrite1hPerMTok: number | null;
  cacheWrite12hPerMTok: number | null;
  tier: ServiceTier;
  longContextApplied: boolean;
  /** The threshold crossed (prompt tokens), or null when the standard band applied. */
  longContextThreshold: number | null;
}

export type Breakdown = Record<TokenField, number>;

interface ResultBase {
  model: string;
  matched: ModelMatch | null;
  contextTokens: number;
  warnings: string[];
  priceSnapshot: PriceSnapshotInfo;
}

export interface PricedResult extends ResultBase {
  status: "priced";
  costUsd: number;
  /** The exact cost as a decimal string, no rounding. */
  costUsdExact: string;
  breakdown: Breakdown;
  prices: PricesUsed;
}

export interface UnpricedResult extends ResultBase {
  status: "unpriced";
  costUsd: null;
  costUsdExact: null;
  breakdown: null;
  prices: PricesUsed | null;
  reason: { code: UnpricedCode; message: string; field?: string };
  /** Up to five model ids, only for `unknown-model`. */
  suggestions?: string[];
}

export type EstimateResult = PricedResult | UnpricedResult;

export interface BatchResult {
  items: EstimateResult[];
  count: number;
  pricedCount: number;
  unpricedCount: number;
  /** Sum over priced items only. */
  totalUsd: number;
  totalUsdExact: string;
  unpriced: Array<{ index: number; model: string; code: UnpricedCode; message: string }>;
  priceSnapshot: PriceSnapshotInfo;
}
