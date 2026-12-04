#!/usr/bin/env bun
import { parseArgs } from "node:util";
import { estimate } from "./estimate.ts";
import { listModels } from "./models.ts";
import { formatDiff, refreshPrices } from "./refresh.ts";
import { startServer } from "./server.ts";
import { SERVICE_TIERS, TOKEN_FIELDS, type EstimateResult, type TokenField } from "./types.ts";
import { ValidationError } from "./validate.ts";

const USAGE = `tokentab: estimate LLM token costs at published API list prices

Usage:
  tokentab estimate --model M [--input N] [--output N] [--cache-read N]
                    [--cache-write-5m N] [--cache-write-1h N] [--cache-write-12h N]
                    [--reasoning N] [--context N] [--tier ${SERVICE_TIERS.join("|")}] [--json]
  tokentab models [query] [--provider P] [--limit N] [--offset N] [--json]
  tokentab prices refresh [--url URL] [--input FILE] [--dry-run]
  tokentab serve [--port N] [--host H]

--input is uncached input only; cached tokens go in --cache-read and --cache-write-*.
--output includes reasoning tokens; --reasoning is informational and never added.
Exit status: 0 priced, 3 unpriced, 2 bad usage or invalid request, 1 other error.`;

const FLAG_OF: Record<TokenField, string> = {
  input: "input",
  output: "output",
  cacheRead: "cache-read",
  cacheWrite5m: "cache-write-5m",
  cacheWrite1h: "cache-write-1h",
  cacheWrite12h: "cache-write-12h",
};

class UsageError extends Error {}

/** A strict whole number from a flag; anything else becomes a validation error downstream. */
function countFlag(name: string, raw: string | undefined): number | string | undefined {
  if (raw === undefined) return undefined;
  return /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : raw;
}

function money(value: number): string {
  return `$${value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 12 })}`;
}

function printEstimate(result: EstimateResult): void {
  if (result.status === "unpriced") {
    console.log(`${result.model}: UNPRICED (${result.reason.code}) ${result.reason.message}`);
    if (result.suggestions?.length) console.log(`  did you mean: ${result.suggestions.join(", ")}`);
    return;
  }
  console.log(`${result.model}${result.matched && result.matched.match !== "exact" ? ` -> ${result.matched.id} (${result.matched.match})` : ""}`);
  console.log(`  cost:      ${money(result.costUsd)}  (exact ${result.costUsdExact})`);
  for (const field of TOKEN_FIELDS) {
    if (result.breakdown[field] !== 0) console.log(`  ${field.padEnd(13)}${money(result.breakdown[field])}`);
  }
  const p = result.prices;
  console.log(
    `  tier ${p.tier}, context ${result.contextTokens} tokens${p.longContextApplied ? `, long-context band above ${p.longContextThreshold}` : ""}`,
  );
  for (const warning of result.warnings) console.log(`  note: ${warning}`);
  console.log(`  prices: ${result.priceSnapshot.source} snapshot ${result.priceSnapshot.fetchedAt}`);
}

export async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  if (!command || command === "help" || command === "--help" || command === "-h") {
    console.log(USAGE);
    return command ? 0 : 2;
  }

  if (command === "estimate") {
    const { values } = parseArgs({
      args: rest,
      strict: true,
      options: {
        model: { type: "string" },
        ...Object.fromEntries(Object.values(FLAG_OF).map((flag) => [flag, { type: "string" as const }])),
        reasoning: { type: "string" },
        context: { type: "string" },
        tier: { type: "string" },
        json: { type: "boolean" },
      },
    });
    const v = values as Record<string, string | boolean | undefined>;
    const tokens: Record<string, unknown> = {};
    for (const field of TOKEN_FIELDS) {
      const value = countFlag(FLAG_OF[field], v[FLAG_OF[field]] as string | undefined);
      if (value !== undefined) tokens[field] = value;
    }
    const reasoning = countFlag("reasoning", v.reasoning as string | undefined);
    if (reasoning !== undefined) tokens.reasoning = reasoning;
    const request: Record<string, unknown> = { model: v.model, tokens };
    const context = countFlag("context", v.context as string | undefined);
    if (context !== undefined) request.contextTokens = context;
    if (v.tier !== undefined) request.serviceTier = v.tier;
    const result = estimate(request);
    if (v.json) console.log(JSON.stringify(result, null, 2));
    else printEstimate(result);
    return result.status === "priced" ? 0 : 3;
  }

  if (command === "models") {
    const { values, positionals } = parseArgs({
      args: rest,
      strict: true,
      allowPositionals: true,
      options: {
        provider: { type: "string" },
        limit: { type: "string" },
        offset: { type: "string" },
        json: { type: "boolean" },
      },
    });
    const page = listModels({
      query: positionals.join(" "),
      provider: values.provider,
      limit: values.limit ? Number(values.limit) : undefined,
      offset: values.offset ? Number(values.offset) : undefined,
    });
    if (values.json) {
      console.log(JSON.stringify(page, null, 2));
      return 0;
    }
    const fmt = (v: number | null) => (v === null ? "-" : `$${v}`);
    for (const m of page.models) {
      console.log(
        `${m.id.padEnd(48)} in ${fmt(m.inputPerMTok).padEnd(9)} out ${fmt(m.outputPerMTok).padEnd(9)} /MTok  ${m.serviceTiers.join(",")}${m.longContextThresholds.length ? `  long>${m.longContextThresholds.join(",")}` : ""}`,
      );
    }
    console.log(`${page.models.length} of ${page.total} shown (offset ${page.offset})`);
    return 0;
  }

  if (command === "prices") {
    const [sub, ...args] = rest;
    if (sub !== "refresh") throw new UsageError(`unknown prices command "${sub ?? ""}"`);
    const { values } = parseArgs({
      args,
      strict: true,
      options: { url: { type: "string" }, input: { type: "string" }, "dry-run": { type: "boolean" } },
    });
    const result = await refreshPrices({ url: values.url, inputPath: values.input, dryRun: values["dry-run"] });
    console.log(formatDiff(result));
    console.log(result.written ? "Snapshot written." : result.unchanged ? "" : "Dry run: snapshot not written.");
    return 0;
  }

  if (command === "serve") {
    const { values } = parseArgs({ args: rest, strict: true, options: { port: { type: "string" }, host: { type: "string" } } });
    const overrides: { port?: number; hostname?: string } = {};
    if (values.port !== undefined) overrides.port = Number(values.port);
    if (values.host !== undefined) overrides.hostname = values.host;
    const { server } = startServer(overrides);
    console.log(`tokentab listening on http://${server.hostname}:${server.port}`);
    await new Promise(() => {});
    return 0;
  }

  throw new UsageError(`unknown command "${command}"`);
}

if (import.meta.main) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err: unknown) => {
      if (err instanceof ValidationError) {
        for (const issue of err.issues) console.error(`invalid request: ${issue.path} ${issue.message}`);
        process.exit(2);
      }
      const usage = err instanceof UsageError || (err as { code?: string })?.code?.startsWith("ERR_PARSE_ARGS");
      console.error(`tokentab: ${err instanceof Error ? err.message : String(err)}`);
      if (usage) console.error(`\n${USAGE}`);
      process.exit(usage ? 2 : 1);
    },
  );
}
