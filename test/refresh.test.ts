import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { diffSnapshots, formatDiff, refreshPrices } from "../src/refresh.ts";
import { buildSnapshot, loadSnapshotFile, serializeSnapshot } from "../src/snapshot.ts";

const dir = mkdtempSync(join(tmpdir(), "tokentab-refresh-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const upstreamV1 = {
  sample_spec: { mode: "chat", input_cost_per_token: 0 },
  "acme-a": { litellm_provider: "acme", mode: "chat", input_cost_per_token: 1e-6, output_cost_per_token: 2e-6, supports_vision: true },
  "acme-b": { litellm_provider: "acme", mode: "chat", input_cost_per_token: 3e-6, output_cost_per_token: 4e-6 },
  "acme-embed": { litellm_provider: "acme", mode: "embedding", input_cost_per_token: 1e-8 },
  "acme-image": { litellm_provider: "acme", mode: "image_generation", output_cost_per_image: 0.04 },
};
const upstreamV2 = {
  "acme-a": { litellm_provider: "acme", mode: "chat", input_cost_per_token: 1.5e-6, output_cost_per_token: 2e-6 },
  "acme-c": { litellm_provider: "acme", mode: "responses", input_cost_per_token: 5e-6, output_cost_per_token: 6e-6 },
};

describe("snapshot building", () => {
  test("keeps priced text models and only their price fields", () => {
    const snap = buildSnapshot(upstreamV1, { url: "https://example.invalid/u.json", fetchedAt: "2026-01-01T00:00:00Z", sha256: "x" });
    expect(Object.keys(snap.models)).toEqual(["acme-a", "acme-b"]);
    expect(snap.models["acme-a"]!.prices).toEqual({ input_cost_per_token: 1e-6, output_cost_per_token: 2e-6 });
    expect(snap.meta.upstreamEntries).toBe(4);
    const roundTrip = JSON.parse(serializeSnapshot(snap));
    expect(roundTrip).toEqual(JSON.parse(JSON.stringify(snap)));
  });
});

describe("sub-attodollar prices", () => {
  test("round to the nearest attodollar, but a positive price never becomes 0", async () => {
    const { toAtto } = await import("../src/decimal.ts");
    expect(toAtto("1e-18")).toBe(1n);
    expect(toAtto("1.5e-18")).toBe(2n);
    expect(toAtto(2.857142857142857e-7)).toBe(285714285714n);
    expect(toAtto("5e-19")).toBe(1n);
    expect(() => toAtto("4e-19")).toThrow("round to 0");
    expect(toAtto(0)).toBe(0n);
    const snap = buildSnapshot(
      { "acme-fine": { mode: "chat", input_cost_per_token: 4e-19, output_cost_per_token: 1e-6 } },
      { url: "u", fetchedAt: "t", sha256: "s" },
    );
    expect(snap.models["acme-fine"]!.prices).toEqual({ output_cost_per_token: 1e-6 });
    const { estimate } = await import("../src/estimate.ts");
    const { prepareSnapshot } = await import("../src/snapshot.ts");
    const result = estimate({ model: "acme-fine", tokens: { input: 1000 } }, { snapshot: prepareSnapshot(snap) });
    expect(result.status).toBe("unpriced");
    expect(result.costUsd).toBeNull();
  });
});

describe("prices refresh", () => {
  const snapshotPath = join(dir, "prices.json");
  const v1Path = join(dir, "v1.json");
  const v2Path = join(dir, "v2.json");
  writeFileSync(v1Path, JSON.stringify(upstreamV1));
  writeFileSync(v2Path, JSON.stringify(upstreamV2));

  test("records fetch time and sha256 of the upstream bytes, never the local path", async () => {
    const result = await refreshPrices({ inputPath: v1Path, snapshotPath, now: () => new Date("2026-02-03T04:05:06Z") });
    expect(result.written).toBe(true);
    const written = loadSnapshotFile(snapshotPath);
    expect(written.meta.fetchedAt).toBe("2026-02-03T04:05:06.000Z");
    expect(written.meta.sha256).toBe(createHash("sha256").update(readFileSync(v1Path)).digest("hex"));
    expect(readFileSync(snapshotPath, "utf8")).not.toContain(dir);
  });

  test("reports added, removed and changed prices", async () => {
    const result = await refreshPrices({ inputPath: v2Path, snapshotPath, dryRun: true });
    expect(result.written).toBe(false);
    expect(result.diff.added).toEqual(["acme-c"]);
    expect(result.diff.removed).toEqual(["acme-b"]);
    expect(result.diff.changed).toEqual([
      { id: "acme-a", fields: [{ field: "input_cost_per_token", before: 1e-6, after: 1.5e-6 }] },
    ]);
    const text = formatDiff(result);
    expect(text).toContain("Added: 1  Removed: 1  Changed price: 1");
    expect(text).toContain("input_cost_per_token: $1/MTok -> $1.5/MTok");
    // Dry run left the old snapshot in place.
    expect(loadSnapshotFile(snapshotPath).entries.has("acme-b")).toBe(true);
  });

  test("an unchanged upstream file writes nothing", async () => {
    const result = await refreshPrices({ inputPath: v1Path, snapshotPath });
    expect(result.unchanged).toBe(true);
    expect(result.written).toBe(false);
  });

  test("fetches over HTTP when no input file is given", async () => {
    const fetchImpl = (async () => new Response(JSON.stringify(upstreamV2))) as unknown as typeof fetch;
    const result = await refreshPrices({ url: "https://example.invalid/u.json", snapshotPath, fetchImpl });
    expect(result.written).toBe(true);
    expect(loadSnapshotFile(snapshotPath).meta.url).toBe("https://example.invalid/u.json");
  });

  test("diff of identical snapshots is empty", () => {
    const snap = buildSnapshot(upstreamV1, { url: "u", fetchedAt: "t", sha256: "s" });
    expect(diffSnapshots(snap.models, snap.models)).toEqual({ added: [], removed: [], changed: [] });
  });
});
