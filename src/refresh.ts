import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import {
  buildSnapshot,
  DEFAULT_SNAPSHOT_PATH,
  LITELLM_URL,
  serializeSnapshot,
  type Snapshot,
  type SnapshotEntry,
} from "./snapshot.ts";

export interface PriceChange {
  id: string;
  fields: Array<{ field: string; before: number | null; after: number | null }>;
}

export interface SnapshotDiff {
  added: string[];
  removed: string[];
  changed: PriceChange[];
}

export interface RefreshOptions {
  /** Where to fetch the upstream file from. Default: LiteLLM on GitHub. */
  url?: string;
  /**
   * Read the upstream file from disk instead of fetching it. The snapshot still
   * records `url` as its origin, never the local path, so no machine path ends up in it.
   */
  inputPath?: string;
  /** Snapshot file to compare with and overwrite. */
  snapshotPath?: string;
  /** Compute the diff without writing. */
  dryRun?: boolean;
  /** Clock, for tests. */
  now?: () => Date;
  fetchImpl?: typeof fetch;
}

export interface RefreshResult {
  snapshot: Snapshot;
  diff: SnapshotDiff;
  written: boolean;
  unchanged: boolean;
}

export async function refreshPrices(options: RefreshOptions = {}): Promise<RefreshResult> {
  const url = options.url ?? LITELLM_URL;
  const snapshotPath = options.snapshotPath ?? DEFAULT_SNAPSHOT_PATH;
  let bytes: Uint8Array;
  if (options.inputPath) {
    bytes = readFileSync(options.inputPath);
  } else {
    const response = await (options.fetchImpl ?? fetch)(url);
    if (!response.ok) throw new Error(`fetching ${url} failed: HTTP ${response.status}`);
    bytes = new Uint8Array(await response.arrayBuffer());
  }
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const upstream = JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
  const fetchedAt = (options.now ?? (() => new Date()))().toISOString();
  const snapshot = buildSnapshot(upstream, { url, fetchedAt, sha256 });

  const previous: Snapshot | null = existsSync(snapshotPath)
    ? (JSON.parse(readFileSync(snapshotPath, "utf8")) as Snapshot)
    : null;
  const diff = diffSnapshots(previous?.models ?? {}, snapshot.models);
  const unchanged = previous?.meta.sha256 === sha256;
  let written = false;
  if (!options.dryRun && !unchanged) {
    writeFileSync(snapshotPath, serializeSnapshot(snapshot));
    written = true;
  }
  return { snapshot, diff, written, unchanged };
}

export function diffSnapshots(
  before: Record<string, SnapshotEntry>,
  after: Record<string, SnapshotEntry>,
): SnapshotDiff {
  const added = Object.keys(after).filter((id) => !(id in before)).sort();
  const removed = Object.keys(before).filter((id) => !(id in after)).sort();
  const changed: PriceChange[] = [];
  for (const id of Object.keys(after).sort()) {
    const old = before[id];
    const cur = after[id];
    if (!old || !cur) continue;
    const fields = new Set([...Object.keys(old.prices), ...Object.keys(cur.prices)]);
    const deltas: PriceChange["fields"] = [];
    for (const field of [...fields].sort()) {
      const a = old.prices[field] ?? null;
      const b = cur.prices[field] ?? null;
      if (a !== b) deltas.push({ field, before: a, after: b });
    }
    if (JSON.stringify(old.tieredPricing ?? null) !== JSON.stringify(cur.tieredPricing ?? null)) {
      deltas.push({ field: "tiered_pricing", before: null, after: null });
    }
    if (deltas.length > 0) changed.push({ id, fields: deltas });
  }
  return { added, removed, changed };
}

const perMTok = (v: number | null) => (v === null ? "none" : `$${+(v * 1e6).toPrecision(12)}/MTok`);

/** Markdown summary of a diff, used by the CLI and as the refresh PR body. */
export function formatDiff(result: RefreshResult): string {
  const { diff, snapshot } = result;
  const lines = [
    `Price snapshot from ${snapshot.meta.url}`,
    `fetched ${snapshot.meta.fetchedAt}, sha256 ${snapshot.meta.sha256}, ${snapshot.meta.modelCount} priced models`,
    "",
  ];
  if (result.unchanged) {
    lines.push("Upstream file unchanged since the vendored snapshot; nothing written.");
    return lines.join("\n");
  }
  lines.push(`Added: ${diff.added.length}  Removed: ${diff.removed.length}  Changed price: ${diff.changed.length}`, "");
  if (diff.added.length) lines.push("## Added", ...diff.added.map((id) => `- ${id}`), "");
  if (diff.removed.length) lines.push("## Removed", ...diff.removed.map((id) => `- ${id}`), "");
  if (diff.changed.length) {
    lines.push("## Changed");
    for (const change of diff.changed) {
      lines.push(`- ${change.id}`);
      for (const f of change.fields) lines.push(`  - ${f.field}: ${perMTok(f.before)} -> ${perMTok(f.after)}`);
    }
    lines.push("");
  }
  return lines.join("\n");
}
