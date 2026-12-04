import { expect, test } from "bun:test";
import { readRequest, responseJson, totalLabel } from "../src/web/calculator.js";

const form = (fields) => new URLSearchParams(fields);

test("submits split counts without inventing a context override", () => {
  expect(readRequest(form({ model: " acme-large ", input: "12,000", output: "800", cacheRead: "45000", cacheWrite5m: "3000", cacheWrite1h: "1", cacheWrite12h: "2", serviceTier: "priority" })).request).toEqual({
    model: "acme-large", tokens: { input: 12000, output: 800, cacheRead: 45000, cacheWrite5m: 3000, cacheWrite1h: 1, cacheWrite12h: 2 }, serviceTier: "priority",
  });
  expect(readRequest(form({ model: "acme-large", contextTokens: "0", serviceTier: "standard" })).request.contextTokens).toBe(0);
});

test("rejects invalid counts instead of submitting a different usage amount", () => {
  const { request, issues } = readRequest(form({ model: " ", input: "1.2", output: "-2", cacheRead: "1e3", cacheWrite5m: "1,0", contextTokens: "10000000001", serviceTier: "standard" }));
  expect(request).toBeUndefined();
  expect(issues.map(({ field }) => field)).toEqual(["model", "input", "output", "cacheRead", "cacheWrite5m", "contextTokens"]);
});

test("keeps an unpriced result distinct from a true zero and preserves tiny totals", () => {
  expect(totalLabel({ status: "unpriced", costUsdExact: null })).toBe("Unpriced");
  expect(totalLabel({ status: "priced", costUsdExact: "0" })).toBe("$0.00");
  expect(totalLabel({ status: "priced", costUsdExact: "0.000000000000000001" })).toBe("$0.000000000000000001");
});

test("explains valid Retry-After seconds even when a proxy sends a non-JSON body", async () => {
  const res = new Response("Slow down", { status: 429, headers: { "retry-after": "7" } });
  await expect(responseJson(res)).rejects.toThrow("Try again in 7 seconds");
});

test("reports schema issues and non-JSON server failures", async () => {
  const issues = [{ path: "tokens.input", message: "must not be negative" }];
  const validation = await responseJson(Response.json({ error: "request does not match the schema", issues: [...issues, { message: "missing path" }, { path: "model", message: 0 }, null] }, { status: 422 })).catch((error) => error);
  expect(validation.issues).toEqual(issues);
  await expect(responseJson(new Response("Bad gateway", { status: 502 }))).rejects.toThrow("HTTP 502");
});
