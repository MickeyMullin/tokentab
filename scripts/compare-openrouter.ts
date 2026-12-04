#!/usr/bin/env bun
/**
 * Sanity-check the vendored snapshot against OpenRouter's published per-model prices.
 *
 * tokentab does not merge OpenRouter's prices (see README, "OpenRouter"). This
 * maintenance script fetches https://openrouter.ai/api/v1/models, resolves each
 * Anthropic, OpenAI and Google model the way an estimate would, and prints every
 * price on which the two sources disagree. It never writes anything.
 *
 *   bun scripts/compare-openrouter.ts [--all] [--input FILE]
 */
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { toAtto } from "../src/decimal.ts";
import { priceField, resolveModel } from "../src/index.ts";
import { getDefaultSnapshot } from "../src/snapshot.ts";
import type { ServiceTier, TokenField } from "../src/types.ts";

const { values } = parseArgs({
  args: process.argv.slice(2),
  options: { all: { type: "boolean" }, input: { type: "string" } },
});

interface OrPricing {
  prompt?: string;
  completion?: string;
  input_cache_read?: string;
  input_cache_write?: string;
  input_cache_write_1h?: string;
  overrides?: Array<{ min_prompt_tokens?: number } & Record<string, unknown>>;
}

const text = values.input
  ? readFileSync(values.input, "utf8")
  : await (await fetch("https://openrouter.ai/api/v1/models")).text();
const models = (JSON.parse(text) as { data: Array<{ id: string; pricing: OrPricing }> }).data;
const snapshot = getDefaultSnapshot();

const FIELD_MAP: Array<[keyof OrPricing, TokenField]> = [
  ["prompt", "input"],
  ["completion", "output"],
  ["input_cache_read", "cacheRead"],
  ["input_cache_write", "cacheWrite5m"],
  ["input_cache_write_1h", "cacheWrite1h"],
];

const perMTok = (atto: bigint | undefined) => (atto === undefined ? "none" : `$${Number(atto * 1_000_000n) / 1e18}`);

let compared = 0;
let disagreements = 0;
let unresolved = 0;
for (const model of models) {
  if (!/^(anthropic|openai|google)\//.test(model.id)) continue;
  const [baseId, variant] = model.id.split(":");
  if (variant !== undefined && variant !== "batch") continue;
  const tier: ServiceTier = variant === "batch" ? "batch" : "standard";
  const matched = resolveModel(snapshot, baseId!);
  if (!matched) {
    unresolved++;
    if (values.all) console.log(`${model.id}: no snapshot entry`);
    continue;
  }
  compared++;
  const ours = snapshot.atto.get(matched.id)!;
  const notes: string[] = [];
  for (const [orKey, type] of FIELD_MAP) {
    const theirs = model.pricing[orKey];
    if (typeof theirs !== "string") continue;
    const field = priceField(type, null, tier);
    const mine = ours.get(field);
    const theirsAtto = toAtto(theirs);
    if (mine !== theirsAtto) notes.push(`${type}: snapshot ${perMTok(mine)} (${field}) vs OpenRouter ${perMTok(theirsAtto)}`);
  }
  for (const override of model.pricing.overrides ?? []) {
    const min = override.min_prompt_tokens;
    if (typeof min !== "number") continue;
    // OpenRouter's override starts at min_prompt_tokens; tokentab's band starts above its threshold.
    const bands = [...ours.keys()].flatMap((k) => /_above_(\d+)k_tokens/.exec(k)?.[1] ?? []).map((n) => Number(n) * 1000);
    if (!bands.includes(min)) notes.push(`long-context: OpenRouter override at ${min} prompt tokens, snapshot bands [${[...new Set(bands)].join(", ")}]`);
    for (const [orKey, type] of FIELD_MAP) {
      const theirs = override[orKey];
      if (typeof theirs !== "string" || !bands.includes(min)) continue;
      const field = priceField(type, min, tier);
      const mine = ours.get(field);
      if (mine !== toAtto(theirs)) notes.push(`${type} above ${min}: snapshot ${perMTok(mine)} (${field}) vs OpenRouter ${perMTok(toAtto(theirs))}`);
    }
  }
  if (notes.length > 0) {
    disagreements++;
    console.log(`${model.id} -> ${matched.id} (${matched.match})`);
    for (const note of notes) console.log(`  ${note}`);
  } else if (values.all) {
    console.log(`${model.id} -> ${matched.id}: agrees`);
  }
}
console.log(`\n${compared} models compared, ${disagreements} with disagreements, ${unresolved} OpenRouter ids with no snapshot entry.`);
