import { describe, expect, test } from "bun:test";
import { estimate, MAX_TOKENS, ValidationError } from "../src/index.ts";
import { snapshot } from "./fixtures.ts";

function issuesOf(request: unknown) {
  try {
    estimate(request, { snapshot });
  } catch (err) {
    if (err instanceof ValidationError) return err.issues;
    throw err;
  }
  throw new Error("expected a ValidationError");
}

describe("validation", () => {
  test("negative token counts are rejected", () => {
    expect(issuesOf({ model: "acme-large", tokens: { input: -1 } })).toEqual([
      { path: "tokens.input", message: "must not be negative" },
    ]);
  });
  test("fractional token counts are rejected", () => {
    expect(issuesOf({ model: "acme-large", tokens: { output: 1.5 } })[0]!.message).toBe("must be a whole number");
  });
  test("non-numeric token counts are rejected, including numeric strings", () => {
    expect(issuesOf({ model: "acme-large", tokens: { cacheRead: "100" } })[0]!.message).toBe("must be a number");
    expect(issuesOf({ model: "acme-large", tokens: { cacheRead: null } })[0]!.message).toBe("must be a number");
    expect(issuesOf({ model: "acme-large", tokens: { cacheRead: Number.NaN } })[0]!.message).toBe("must be a number");
  });
  test("absurdly large token counts are rejected", () => {
    expect(issuesOf({ model: "acme-large", tokens: { input: MAX_TOKENS + 1 } })[0]!.message).toContain("at most");
    expect(issuesOf({ model: "acme-large", tokens: { input: 1e300 } })[0]!.message).toContain("at most");
    expect(issuesOf({ model: "acme-large", tokens: { input: Number.POSITIVE_INFINITY } })[0]!.message).toBe(
      "must be a whole number",
    );
    expect(issuesOf({ model: "acme-large", contextTokens: MAX_TOKENS + 1 })[0]!.path).toBe("contextTokens");
  });
  test("the maximum itself is accepted", () => {
    expect(estimate({ model: "acme-large", tokens: { input: MAX_TOKENS } }, { snapshot }).status).toBe("priced");
  });
  test("unknown fields are rejected so typos never price as zero", () => {
    expect(issuesOf({ model: "acme-large", tokens: { cache_read: 5 } })[0]!.path).toBe("tokens.cache_read");
    expect(issuesOf({ model: "acme-large", tier: "batch" })[0]!.path).toBe("tier");
  });
  test("model must be a non-empty string", () => {
    expect(issuesOf({ tokens: {} })[0]!.path).toBe("model");
    expect(issuesOf({ model: "  " })[0]!.path).toBe("model");
    expect(issuesOf({ model: 42 })[0]!.path).toBe("model");
    expect(issuesOf({ model: "x".repeat(201) })[0]!.message).toContain("200");
  });
  test("serviceTier must be a known tier", () => {
    expect(issuesOf({ model: "acme-large", serviceTier: "turbo" })[0]!.message).toContain("standard, batch, flex, priority");
  });
  test("body must be an object", () => {
    expect(issuesOf([1, 2])[0]!.path).toBe("(body)");
    expect(issuesOf("acme-large")[0]!.path).toBe("(body)");
    expect(issuesOf({ model: "acme-large", tokens: [1] })[0]!.path).toBe("tokens");
  });
  test("every problem is reported at once", () => {
    expect(issuesOf({ model: "", tokens: { input: -1, output: 0.5 }, serviceTier: "x" })).toHaveLength(4);
  });
});
