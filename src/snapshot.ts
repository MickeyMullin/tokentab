import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { isRepresentableAtto, toAtto } from "./decimal.ts";
import type { PriceSnapshotInfo } from "./types.ts";

export const LITELLM_URL =
  "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";

export const DEFAULT_SNAPSHOT_PATH = fileURLToPath(new URL("../data/prices.json", import.meta.url));

/** Modes whose entries are priced per text token and kept in the snapshot. */
const KEPT_MODES = new Set(["chat", "completion", "responses"]);

/** Price keys the snapshot keeps: per-token text prices and their tier and band variants. */
const PRICE_KEY =
  /^(input_cost_per_token|output_cost_per_token|cache_read_input_token_cost|cache_creation_input_token_cost)(_above_(1|12)hr)?(_above_\d+k_tokens)?(_batches|_flex|_priority)?$/;

export interface SnapshotEntry {
  provider: string | null;
  mode: string;
  maxInputTokens: number | null;
  /** Upstream's pricing source for this entry, when it names one. */
  source: string | null;
  /** LiteLLM field name -> USD per token, exactly as upstream lists it. */
  prices: Record<string, number>;
  /** Present when upstream prices the model in token ranges; tokentab does not price these. */
  tieredPricing?: unknown;
}

export interface SnapshotMeta extends PriceSnapshotInfo {
  license: string;
  upstreamEntries: number;
  modelCount: number;
}

export interface Snapshot {
  meta: SnapshotMeta;
  models: Record<string, SnapshotEntry>;
}

/** A snapshot with its prices pre-parsed to attodollars and ids indexed for lookup. */
export interface LoadedSnapshot {
  meta: SnapshotMeta;
  ids: string[];
  entries: Map<string, SnapshotEntry>;
  atto: Map<string, Map<string, bigint>>;
  lowerIndex: Map<string, string>;
}

export function prepareSnapshot(snapshot: Snapshot): LoadedSnapshot {
  const entries = new Map<string, SnapshotEntry>();
  const atto = new Map<string, Map<string, bigint>>();
  const lowerIndex = new Map<string, string>();
  for (const [id, entry] of Object.entries(snapshot.models)) {
    entries.set(id, entry);
    const prices = new Map<string, bigint>();
    for (const [field, value] of Object.entries(entry.prices)) prices.set(field, toAtto(value));
    atto.set(id, prices);
    const lower = id.toLowerCase();
    if (!lowerIndex.has(lower)) lowerIndex.set(lower, id);
  }
  const ids = [...entries.keys()].sort();
  return { meta: snapshot.meta, ids, entries, atto, lowerIndex };
}

let defaultSnapshot: LoadedSnapshot | null = null;

/** The vendored snapshot, parsed once. Never touches the network. */
export function getDefaultSnapshot(): LoadedSnapshot {
  defaultSnapshot ??= loadSnapshotFile(process.env.TOKENTAB_SNAPSHOT || DEFAULT_SNAPSHOT_PATH);
  return defaultSnapshot;
}

export function loadSnapshotFile(path: string): LoadedSnapshot {
  const parsed = JSON.parse(readFileSync(path, "utf8")) as Snapshot;
  if (!parsed?.meta || !parsed?.models) throw new Error(`not a tokentab price snapshot: ${path}`);
  return prepareSnapshot(parsed);
}

export function snapshotInfo(snapshot: LoadedSnapshot): PriceSnapshotInfo {
  const { source, url, fetchedAt, sha256 } = snapshot.meta;
  return { source, url, fetchedAt, sha256 };
}

/**
 * Reduce LiteLLM's full price file to the text-token entries tokentab prices.
 * Entries keep LiteLLM's own field names so a reviewer can compare them with upstream.
 */
export function buildSnapshot(
  upstream: Record<string, unknown>,
  info: { url: string; fetchedAt: string; sha256: string },
): Snapshot {
  const models: Record<string, SnapshotEntry> = {};
  let upstreamEntries = 0;
  for (const id of Object.keys(upstream).sort()) {
    if (id === "sample_spec") continue;
    upstreamEntries++;
    const raw = upstream[id];
    if (!raw || typeof raw !== "object") continue;
    const entry = raw as Record<string, unknown>;
    const mode = typeof entry.mode === "string" ? entry.mode : "";
    if (!KEPT_MODES.has(mode)) continue;
    const prices: Record<string, number> = {};
    for (const [key, value] of Object.entries(entry)) {
      // A positive price too small to hold is dropped, never zeroed: the model is unpriced for that type.
      if (PRICE_KEY.test(key) && typeof value === "number" && Number.isFinite(value) && value >= 0 && isRepresentableAtto(value)) {
        prices[key] = value;
      }
    }
    const tiered = entry.tiered_pricing;
    if (Object.keys(prices).length === 0 && tiered === undefined) continue;
    const out: SnapshotEntry = {
      provider: typeof entry.litellm_provider === "string" ? entry.litellm_provider : null,
      mode,
      maxInputTokens: typeof entry.max_input_tokens === "number" ? entry.max_input_tokens : null,
      source: typeof entry.source === "string" ? entry.source : null,
      prices: sortKeys(prices),
    };
    if (tiered !== undefined) out.tieredPricing = tiered;
    models[id] = out;
  }
  return {
    meta: {
      source: "litellm",
      url: info.url,
      fetchedAt: info.fetchedAt,
      sha256: info.sha256,
      license: "MIT (BerriAI/litellm); see THIRD_PARTY_NOTICES.md",
      upstreamEntries,
      modelCount: Object.keys(models).length,
    },
    models,
  };
}

function sortKeys<T>(record: Record<string, T>): Record<string, T> {
  return Object.fromEntries(Object.entries(record).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

/** One model per line, so a price change shows up as a one-line diff. */
export function serializeSnapshot(snapshot: Snapshot): string {
  const lines = Object.entries(snapshot.models).map(
    ([id, entry]) => `    ${JSON.stringify(id)}: ${JSON.stringify(entry)}`,
  );
  return `{\n  "meta": ${JSON.stringify(snapshot.meta, null, 2).replace(/\n/g, "\n  ")},\n  "models": {\n${lines.join(",\n")}\n  }\n}\n`;
}
