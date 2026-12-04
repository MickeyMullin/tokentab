import { perTokenToPerMTok } from "./decimal.ts";
import { BASE_FIELD, longContextThresholds, TIER_SUFFIX } from "./estimate.ts";
import { resolveModel, suggestModels } from "./resolve.ts";
import { getDefaultSnapshot, type LoadedSnapshot } from "./snapshot.ts";
import { SERVICE_TIERS, type ModelMatch, type ServiceTier } from "./types.ts";

export interface ModelSummary {
  id: string;
  provider: string | null;
  mode: string;
  maxInputTokens: number | null;
  inputPerMTok: number | null;
  outputPerMTok: number | null;
  serviceTiers: ServiceTier[];
  longContextThresholds: number[];
}

export interface ModelDetail extends ModelSummary {
  matched: ModelMatch;
  source: string | null;
  /** Every price field upstream lists, as USD per million tokens. */
  pricesPerMTok: Record<string, number>;
  pricedInRanges: boolean;
}

export interface ListOptions {
  query?: string;
  provider?: string;
  limit?: number;
  offset?: number;
  snapshot?: LoadedSnapshot;
}

export const DEFAULT_LIST_LIMIT = 50;
export const MAX_LIST_LIMIT = 500;

function summarize(snapshot: LoadedSnapshot, id: string): ModelSummary {
  const entry = snapshot.entries.get(id)!;
  const prices = snapshot.atto.get(id)!;
  const per = (field: string) => {
    const v = prices.get(field);
    return v === undefined ? null : perTokenToPerMTok(v);
  };
  return {
    id,
    provider: entry.provider,
    mode: entry.mode,
    maxInputTokens: entry.maxInputTokens,
    inputPerMTok: per(BASE_FIELD.input),
    outputPerMTok: per(BASE_FIELD.output),
    serviceTiers: SERVICE_TIERS.filter(
      (tier) =>
        tier === "standard" ||
        prices.has(`${BASE_FIELD.input}${TIER_SUFFIX[tier]}`) ||
        prices.has(`${BASE_FIELD.output}${TIER_SUFFIX[tier]}`),
    ),
    longContextThresholds: longContextThresholds(prices),
  };
}

/** Search ids (case-insensitive substring, every whitespace-separated term must match). */
export function listModels(options: ListOptions = {}): { total: number; limit: number; offset: number; models: ModelSummary[] } {
  const snapshot = options.snapshot ?? getDefaultSnapshot();
  const terms = (options.query ?? "").toLowerCase().split(/\s+/).filter(Boolean);
  const provider = options.provider?.toLowerCase();
  const limit = Math.min(Math.max(options.limit ?? DEFAULT_LIST_LIMIT, 1), MAX_LIST_LIMIT);
  const offset = Math.max(options.offset ?? 0, 0);
  const ids = snapshot.ids.filter((id) => {
    const lower = id.toLowerCase();
    if (!terms.every((t) => lower.includes(t))) return false;
    return provider === undefined || snapshot.entries.get(id)!.provider?.toLowerCase() === provider;
  });
  return {
    total: ids.length,
    limit,
    offset,
    models: ids.slice(offset, offset + limit).map((id) => summarize(snapshot, id)),
  };
}

/** One price entry, resolved the same way an estimate resolves its model. */
export function getModel(
  id: string,
  options: { snapshot?: LoadedSnapshot } = {},
): { found: true; model: ModelDetail } | { found: false; suggestions: string[] } {
  const snapshot = options.snapshot ?? getDefaultSnapshot();
  const matched = resolveModel(snapshot, id);
  if (!matched) return { found: false, suggestions: suggestModels(snapshot, id) };
  const entry = snapshot.entries.get(matched.id)!;
  const pricesPerMTok: Record<string, number> = {};
  for (const [field, value] of snapshot.atto.get(matched.id)!) pricesPerMTok[field] = perTokenToPerMTok(value);
  return {
    found: true,
    model: {
      ...summarize(snapshot, matched.id),
      matched,
      source: entry.source,
      pricesPerMTok,
      pricedInRanges: entry.tieredPricing !== undefined,
    },
  };
}
