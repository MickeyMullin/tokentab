import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { estimate, estimateBatch, SERVICE_TIERS, TOKEN_FIELDS } from "../src/index.ts";
import { buildOpenApi } from "../src/openapi.ts";
import { createHandler, ROUTES, startServer } from "../src/server.ts";
import { snapshot } from "./fixtures.ts";

// Response bodies are checked field by field below, so read them untyped.
const readJson = async (res: Response | Promise<Response>): Promise<any> => (await res).json();

const handle = createHandler({ snapshot, config: { rateLimit: 0 } });
const call = (method: string, path: string, body?: unknown, ip = "203.0.113.1") =>
  handle(
    new Request(`http://localhost${path}`, {
      method,
      headers: body === undefined ? {} : { "content-type": "application/json" },
      body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    }),
    ip,
  );

describe("calculator routes", () => {
  test("serves the calculator and its same-origin assets with the right media types", async () => {
    const page = await call("GET", "/");
    expect(page.status).toBe(200);
    expect(page.headers.get("content-type")).toContain("text/html");
    expect(page.headers.get("content-security-policy")).toContain("connect-src 'self'");
    const html = await page.text();
    expect(html).toContain('id="calculator"');
    expect(html).toContain('src="/calculator.js"');
    expect(html).toContain('href="/calculator.css"');
    expect((await call("GET", "/calculator.js")).headers.get("content-type")).toContain("text/javascript");
    expect((await call("GET", "/calculator.css")).headers.get("content-type")).toContain("text/css");
    expect((await call("GET", "/src/server.ts")).status).toBe(404);
  });

  test("loading the page and its assets does not spend the API request budget", async () => {
    const limited = createHandler({ snapshot, config: { rateLimit: 1 } });
    const get = (path: string) => limited(new Request(`http://localhost${path}`), "203.0.113.1");
    for (const path of ["/", "/calculator.css", "/calculator.js", "/v1/health"]) {
      expect((await get(path)).status).toBe(200);
    }
    expect((await get("/v1/health")).status).toBe(429);
  });
});

describe("HTTP routes", () => {
  test("POST /v1/estimate returns the library's result", async () => {
    const request = { model: "acme-large", tokens: { input: 12_000, output: 800 } };
    const res = await call("POST", "/v1/estimate", request);
    expect(res.status).toBe(200);
    expect(await readJson(res)).toEqual(JSON.parse(JSON.stringify(estimate(request, { snapshot }))));
  });

  test("unknown model is 200 unpriced with null cost, not an error and not 0", async () => {
    const res = await call("POST", "/v1/estimate", { model: "nope", tokens: { input: 5 } });
    expect(res.status).toBe(200);
    const body = await readJson(res);
    expect(body.status).toBe("unpriced");
    expect(body.costUsd).toBeNull();
  });

  test("POST /v1/estimate/batch", async () => {
    const items = [{ model: "acme-large", tokens: { input: 100_000 } }, { model: "nope" }];
    const res = await call("POST", "/v1/estimate/batch", { items });
    expect(res.status).toBe(200);
    const body = await readJson(res);
    expect(body).toEqual(JSON.parse(JSON.stringify(estimateBatch({ items }, { snapshot }))));
    expect(body.totalUsdExact).toBe("0.3");
    expect(body.unpricedCount).toBe(1);
  });

  test("schema failures are 422 with issues", async () => {
    const res = await call("POST", "/v1/estimate", { model: "acme-large", tokens: { input: -3 } });
    expect(res.status).toBe(422);
    expect(await readJson(res)).toEqual({
      error: "request does not match the schema",
      issues: [{ path: "tokens.input", message: "must not be negative" }],
    });
  });

  test("invalid JSON is 400", async () => {
    const res = await call("POST", "/v1/estimate", "{not json");
    expect(res.status).toBe(400);
    expect((await readJson(res)).error).toContain("JSON");
  });

  test("oversized body is 413", async () => {
    const res = await call("POST", "/v1/estimate", JSON.stringify({ model: "x".repeat(1_000_001) }));
    expect(res.status).toBe(413);
  });

  test("GET /v1/models searches and paginates", async () => {
    const all = await readJson(call("GET", "/v1/models?q=acme&limit=2"));
    expect(all.total).toBe(8);
    expect(all.models).toHaveLength(2);
    expect(all.models[0].id).toBe("acme-banded");
    const next = await readJson(call("GET", "/v1/models?q=acme&limit=2&offset=2"));
    expect(next.models[0].id).toBe("acme-large");
    const large = (await readJson(call("GET", "/v1/models?q=acme%20large"))).models;
    expect(large.map((m: { id: string }) => m.id)).toEqual(["acme-large", "acme-large-20250101"]);
    expect(large[0].serviceTiers).toEqual(["standard", "batch", "flex", "priority"]);
    expect(large[0].longContextThresholds).toEqual([200_000]);
    expect((await call("GET", "/v1/models?provider=gemini")).status).toBe(200);
    expect((await call("GET", "/v1/models?limit=0")).status).toBe(400);
    expect((await call("GET", "/v1/models?limit=abc")).status).toBe(400);
  });

  test("GET /v1/models/:id returns per-MTok prices, resolving like an estimate", async () => {
    const res = await call("GET", "/v1/models/acme-large");
    expect(res.status).toBe(200);
    const body = await readJson(res);
    expect(body.pricesPerMTok.input_cost_per_token).toBe(3);
    expect(body.pricesPerMTok.cache_creation_input_token_cost_above_1hr).toBe(6);
    const slashed = await readJson(call("GET", "/v1/models/gemini/gemini-test-pro"));
    expect(slashed.id).toBe("gemini/gemini-test-pro");
    const encoded = await readJson(call("GET", "/v1/models/openrouter%2Facme-large"));
    expect(encoded.matched.match).toBe("prefix");
  });

  test("unknown model id is 404 with suggestions", async () => {
    const res = await call("GET", "/v1/models/acme-larg");
    expect(res.status).toBe(404);
    const body = await readJson(res);
    expect(body.error).toContain("acme-larg");
    expect(body.suggestions).toContain("acme-large");
  });

  test("health", async () => {
    const body = await readJson(call("GET", "/v1/health"));
    expect(body.status).toBe("ok");
    expect(body.models).toBe(10);
    expect(body.priceSnapshot.sha256).toBe("0".repeat(64));
  });

  test("unknown route is 404 and wrong method is 405, both as { error }", async () => {
    const missing = await call("GET", "/v2/estimate");
    expect(missing.status).toBe(404);
    expect(Object.keys(await readJson(missing))).toEqual(["error"]);
    const wrong = await call("GET", "/v1/estimate");
    expect(wrong.status).toBe(405);
    expect(wrong.headers.get("allow")).toBe("POST");
  });

  test("CORS on responses and preflight", async () => {
    const res = await call("GET", "/v1/health");
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    const pre = await call("OPTIONS", "/v1/estimate");
    expect(pre.status).toBe(204);
    expect(pre.headers.get("access-control-allow-methods")).toContain("POST");
    expect(pre.headers.get("access-control-allow-headers")).toBe("content-type");
  });
});

describe("rate limiting", () => {
  test("per IP, with Retry-After, resetting after the window", async () => {
    let now = 1_000_000;
    const limited = createHandler({ snapshot, config: { rateLimit: 2, rateWindowMs: 60_000 }, now: () => now });
    const get = (ip: string) => limited(new Request("http://localhost/v1/health"), ip);
    expect((await get("198.51.100.1")).status).toBe(200);
    expect((await get("198.51.100.1")).status).toBe(200);
    const blocked = await get("198.51.100.1");
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get("retry-after")).toBe("60");
    expect((await readJson(blocked)).error).toBe("rate limit exceeded");
    expect((await get("198.51.100.2")).status).toBe(200);
    now += 60_000;
    expect((await get("198.51.100.1")).status).toBe(200);
  });

  test("X-Forwarded-For is used only when the proxy is trusted", async () => {
    const make = (trustProxy: boolean) => createHandler({ snapshot, config: { rateLimit: 1, trustProxy } });
    const req = (xff: string) => new Request("http://localhost/v1/health", { headers: { "x-forwarded-for": xff } });
    const untrusted = make(false);
    expect((await untrusted(req("192.0.2.1"), "10.0.0.1")).status).toBe(200);
    expect((await untrusted(req("192.0.2.2"), "10.0.0.1")).status).toBe(429);
    const trusted = make(true);
    expect((await trusted(req("192.0.2.1"), "10.0.0.1")).status).toBe(200);
    expect((await trusted(req("192.0.2.2, 10.0.0.9"), "10.0.0.1")).status).toBe(200);
  });
});

describe("no request logging", () => {
  test("handling requests writes nothing to the console or stdio", async () => {
    const spies = [
      spyOn(console, "log"),
      spyOn(console, "info"),
      spyOn(console, "warn"),
      spyOn(console, "error"),
      spyOn(console, "debug"),
      spyOn(process.stdout, "write"),
      spyOn(process.stderr, "write"),
    ];
    try {
      await call("POST", "/v1/estimate", { model: "acme-large", tokens: { input: 424242 } });
      await call("POST", "/v1/estimate", { model: "secret-model-name", tokens: { input: 1 } });
      await call("POST", "/v1/estimate", { model: "acme-large", tokens: { input: -1 } });
      await call("POST", "/v1/estimate/batch", { items: [{ model: "acme-large" }] });
      await call("POST", "/v1/estimate", "{bad");
      await call("GET", "/v1/models/secret-model-name");
      for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });
});

describe("OpenAPI document matches the implementation", () => {
  const doc = buildOpenApi();
  const schemas = doc.components.schemas as Record<string, { required?: string[]; properties?: Record<string, unknown> }>;

  test("documents exactly the routes the server answers", () => {
    const documented = Object.entries(doc.paths)
      .flatMap(([path, ops]) => Object.keys(ops).map((m) => `${m.toUpperCase()} ${path}`))
      .sort();
    expect(documented).toEqual(ROUTES.map((r) => `${r.method} ${r.path}`).sort());
  });

  test("every documented route answers (not 404/405)", async () => {
    for (const route of ROUTES) {
      const path = route.path.replace("{id}", "acme-large");
      const res = await call(route.method, path, route.method === "POST" ? (path.endsWith("batch") ? { items: [{ model: "acme-large" }] } : { model: "acme-large" }) : undefined);
      expect([route.method, path, res.status]).toEqual([route.method, path, 200]);
    }
  });

  test("served at /openapi.json", async () => {
    expect(await readJson(call("GET", "/openapi.json"))).toEqual(JSON.parse(JSON.stringify(doc)));
  });

  test("request schema lists exactly the accepted fields and tiers", () => {
    expect(Object.keys(schemas.TokenCounts!.properties!).sort()).toEqual([...TOKEN_FIELDS, "reasoning"].sort());
    expect(Object.keys(schemas.EstimateRequest!.properties!).sort()).toEqual(["contextTokens", "model", "serviceTier", "tokens"]);
    expect((schemas.EstimateRequest!.properties!.serviceTier as { enum: string[] }).enum).toEqual([...SERVICE_TIERS]);
  });

  const requiredPresent = (schema: string, value: Record<string, unknown>) => {
    for (const key of schemas[schema]!.required ?? []) expect([schema, key, key in value]).toEqual([schema, key, true]);
  };

  test("real responses carry every required field", async () => {
    const pricedRes = await readJson(call("POST", "/v1/estimate", { model: "acme-large", tokens: { input: 1 } }));
    const unpricedRes = await readJson(call("POST", "/v1/estimate", { model: "nope" }));
    requiredPresent("EstimateResult", pricedRes);
    requiredPresent("EstimateResult", unpricedRes);
    requiredPresent("PricesUsed", pricedRes.prices);
    requiredPresent("PriceSnapshot", pricedRes.priceSnapshot);
    requiredPresent("ModelMatch", pricedRes.matched);
    const batch = await readJson(call("POST", "/v1/estimate/batch", { items: [{ model: "nope" }] }));
    requiredPresent("BatchResult", batch);
    const list = await readJson(call("GET", "/v1/models?limit=1"));
    requiredPresent("ModelSummary", list.models[0]);
    const detail = await readJson(call("GET", "/v1/models/acme-large"));
    requiredPresent("ModelSummary", detail);
    const detailExtra = (schemas.ModelDetail as unknown as { allOf: Array<{ required?: string[] }> }).allOf[1]!.required!;
    for (const key of detailExtra) expect(key in detail).toBe(true);
    const err = await readJson(call("POST", "/v1/estimate", { model: "" }));
    requiredPresent("ValidationErrorBody", err);
  });
});

describe("library, CLI and HTTP agree on the vendored snapshot", () => {
  const request = {
    model: "claude-sonnet-5-5",
    tokens: { input: 12_000, output: 800, cacheRead: 45_000, cacheWrite5m: 3_000, cacheWrite1h: 0 },
    contextTokens: 60_000,
    serviceTier: "standard" as const,
  };
  let server: ReturnType<typeof startServer>["server"];

  beforeAll(() => {
    server = startServer({ port: 0, hostname: "127.0.0.1", rateLimit: 0 }).server;
  });
  afterAll(() => server.stop(true));

  test("same numbers from all three", async () => {
    const lib = estimate(request);
    const http = await readJson(
      fetch(`http://127.0.0.1:${server.port}/v1/estimate`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(request),
      }),
    );
    const cli = Bun.spawnSync([
      process.execPath,
      "src/cli.ts",
      "estimate",
      "--model",
      request.model,
      "--input",
      "12000",
      "--output",
      "800",
      "--cache-read",
      "45000",
      "--cache-write-5m",
      "3000",
      "--cache-write-1h",
      "0",
      "--context",
      "60000",
      "--tier",
      "standard",
      "--json",
    ]);
    expect(cli.exitCode).toBe(0);
    const cliResult = JSON.parse(cli.stdout.toString());
    expect(lib.status).toBe("priced");
    expect(http).toEqual(JSON.parse(JSON.stringify(lib)));
    expect(cliResult).toEqual(JSON.parse(JSON.stringify(lib)));
    expect(lib.costUsdExact).toBe("0.044");
  });

  test("CLI exits 3 for an unpriced model and 2 for an invalid request", () => {
    const unknown = Bun.spawnSync([process.execPath, "src/cli.ts", "estimate", "--model", "no-such-model", "--input", "5"]);
    expect(unknown.exitCode).toBe(3);
    expect(unknown.stdout.toString()).toContain("UNPRICED");
    const bad = Bun.spawnSync([process.execPath, "src/cli.ts", "estimate", "--model", "gpt-5.5", "--input=1.5"]);
    expect(bad.exitCode).toBe(2);
    expect(bad.stderr.toString()).toContain("tokens.input");
  });
});
