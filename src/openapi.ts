import { MAX_BATCH_ITEMS, MAX_MODEL_LENGTH, MAX_TOKENS, SERVICE_TIERS, TOKEN_FIELDS } from "./types.ts";

const count = (description: string) => ({ type: "integer", minimum: 0, maximum: MAX_TOKENS, description });
const nullableNumber = { type: ["number", "null"] };
const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const jsonBody = (schema: unknown) => ({ content: { "application/json": { schema } } });
const errorResponse = (description: string) => ({ description, ...jsonBody(ref("Error")) });
const webAsset = (summary: string, mediaType: string) => ({
  get: { summary, responses: { "200": { description: summary, content: { [mediaType]: { schema: { type: "string" } } } } } },
});

const TOKEN_DESCRIPTIONS: Record<(typeof TOKEN_FIELDS)[number], string> = {
  input: "Uncached input tokens only. Cached tokens go in cacheRead and the cacheWrite fields.",
  output: "Output tokens, including any reasoning or thinking tokens.",
  cacheRead: "Input tokens read from the prompt cache (cache hits).",
  cacheWrite5m: "Input tokens written to the cache at the provider's default, shortest retention (Anthropic 5 minutes, OpenAI 30 minutes).",
  cacheWrite1h: "Input tokens written to the cache with 1-hour retention (Anthropic).",
  cacheWrite12h: "Input tokens written to the cache with 12-hour retention (OpenAI).",
};

/** The OpenAPI 3.1 document for the HTTP API. Tests check it against the server's route table. */
export function buildOpenApi() {
  return {
    openapi: "3.1.0",
    info: {
      title: "tokentab",
      version: "0.1.0",
      description:
        "Stateless LLM token-cost estimator. Prices are API list prices from a vendored snapshot; an estimate is not a bill.",
      license: { name: "MIT", identifier: "MIT" },
    },
    paths: {
      "/": webAsset("Web calculator", "text/html"),
      "/calculator.css": webAsset("Calculator stylesheet", "text/css"),
      "/calculator.js": webAsset("Calculator script", "text/javascript"),
      "/v1/estimate": {
        post: {
          summary: "Estimate the cost of one request",
          requestBody: { required: true, ...jsonBody(ref("EstimateRequest")) },
          responses: {
            "200": { description: "A priced or unpriced result", ...jsonBody(ref("EstimateResult")) },
            "400": errorResponse("Body is not valid JSON"),
            "413": errorResponse("Body too large"),
            "422": { description: "Body does not match the schema", ...jsonBody(ref("ValidationErrorBody")) },
            "429": errorResponse("Rate limit exceeded"),
          },
        },
      },
      "/v1/estimate/batch": {
        post: {
          summary: `Estimate up to ${MAX_BATCH_ITEMS} requests and total the priced ones`,
          requestBody: {
            required: true,
            ...jsonBody({
              type: "object",
              additionalProperties: false,
              required: ["items"],
              properties: {
                items: { type: "array", minItems: 1, maxItems: MAX_BATCH_ITEMS, items: ref("EstimateRequest") },
              },
            }),
          },
          responses: {
            "200": { description: "Per-item results and the total over priced items", ...jsonBody(ref("BatchResult")) },
            "400": errorResponse("Body is not valid JSON"),
            "413": errorResponse("Body too large"),
            "422": { description: "An item does not match the schema", ...jsonBody(ref("ValidationErrorBody")) },
            "429": errorResponse("Rate limit exceeded"),
          },
        },
      },
      "/v1/models": {
        get: {
          summary: "Search priced models",
          parameters: [
            { name: "q", in: "query", schema: { type: "string" }, description: "Case-insensitive substring terms, all must match the id" },
            { name: "provider", in: "query", schema: { type: "string" }, description: "Exact upstream provider name, such as anthropic" },
            { name: "limit", in: "query", schema: { type: "integer", minimum: 1, maximum: 500, default: 50 } },
            { name: "offset", in: "query", schema: { type: "integer", minimum: 0, default: 0 } },
          ],
          responses: {
            "200": {
              description: "One page of matching models",
              ...jsonBody({
                type: "object",
                required: ["total", "limit", "offset", "models"],
                properties: {
                  total: { type: "integer" },
                  limit: { type: "integer" },
                  offset: { type: "integer" },
                  models: { type: "array", items: ref("ModelSummary") },
                },
              }),
            },
            "400": errorResponse("Bad query parameter"),
            "429": errorResponse("Rate limit exceeded"),
          },
        },
      },
      "/v1/models/{id}": {
        get: {
          summary: "One price entry, resolved like an estimate's model",
          parameters: [
            {
              name: "id",
              in: "path",
              required: true,
              schema: { type: "string" },
              description: "Model id; URL-encode slashes or send them as-is (gemini/gemini-2.5-pro)",
            },
          ],
          responses: {
            "200": { description: "The price entry, per million tokens", ...jsonBody(ref("ModelDetail")) },
            "404": {
              description: "Unknown model, with suggestions",
              ...jsonBody({
                type: "object",
                required: ["error", "suggestions"],
                properties: { error: { type: "string" }, suggestions: { type: "array", items: { type: "string" } } },
              }),
            },
            "429": errorResponse("Rate limit exceeded"),
          },
        },
      },
      "/v1/health": {
        get: {
          summary: "Liveness and the loaded price snapshot",
          responses: {
            "200": {
              description: "Service is up",
              ...jsonBody({
                type: "object",
                required: ["status", "version", "models", "priceSnapshot"],
                properties: {
                  status: { const: "ok" },
                  version: { type: "string" },
                  models: { type: "integer" },
                  priceSnapshot: ref("PriceSnapshot"),
                },
              }),
            },
          },
        },
      },
      "/openapi.json": {
        get: {
          summary: "This document",
          responses: { "200": { description: "OpenAPI 3.1 document", ...jsonBody({ type: "object" }) } },
        },
      },
    },
    components: {
      schemas: {
        TokenCounts: {
          type: "object",
          additionalProperties: false,
          description: "All fields optional, default 0. input is uncached input only.",
          properties: {
            ...Object.fromEntries(TOKEN_FIELDS.map((f) => [f, count(TOKEN_DESCRIPTIONS[f])])),
            reasoning: count("Informational only. Reasoning is already counted in output and is never added again."),
          },
        },
        EstimateRequest: {
          type: "object",
          additionalProperties: false,
          required: ["model"],
          properties: {
            model: { type: "string", minLength: 1, maxLength: MAX_MODEL_LENGTH },
            tokens: ref("TokenCounts"),
            contextTokens: count("Prompt size used to pick a long-context band. Default: input + cacheRead + every cacheWrite field."),
            serviceTier: { type: "string", enum: [...SERVICE_TIERS], default: "standard" },
          },
        },
        ModelMatch: {
          type: "object",
          required: ["id", "match", "steps"],
          properties: {
            id: { type: "string" },
            match: { type: "string", description: 'exact, or the distinct steps applied joined with "+": case, prefix, alias, date-suffix' },
            steps: {
              type: "array",
              items: {
                type: "object",
                required: ["step", "from", "to"],
                properties: {
                  step: { type: "string", enum: ["case", "prefix", "alias", "date-suffix"] },
                  from: { type: "string" },
                  to: { type: "string" },
                },
              },
            },
          },
        },
        PriceSnapshot: {
          type: "object",
          required: ["source", "url", "fetchedAt", "sha256"],
          properties: {
            source: { type: "string" },
            url: { type: "string" },
            fetchedAt: { type: "string", format: "date-time" },
            sha256: { type: "string", description: "sha256 of the upstream file the snapshot was built from" },
          },
        },
        PricesUsed: {
          type: "object",
          required: [
            "inputPerMTok",
            "outputPerMTok",
            "cacheReadPerMTok",
            "cacheWrite5mPerMTok",
            "cacheWrite1hPerMTok",
            "cacheWrite12hPerMTok",
            "tier",
            "longContextApplied",
            "longContextThreshold",
          ],
          properties: {
            inputPerMTok: nullableNumber,
            outputPerMTok: nullableNumber,
            cacheReadPerMTok: nullableNumber,
            cacheWrite5mPerMTok: nullableNumber,
            cacheWrite1hPerMTok: nullableNumber,
            cacheWrite12hPerMTok: nullableNumber,
            tier: { type: "string", enum: [...SERVICE_TIERS] },
            longContextApplied: { type: "boolean" },
            longContextThreshold: { type: ["integer", "null"] },
          },
        },
        EstimateResult: {
          type: "object",
          required: [
            "model",
            "matched",
            "status",
            "costUsd",
            "costUsdExact",
            "breakdown",
            "prices",
            "contextTokens",
            "warnings",
            "priceSnapshot",
          ],
          properties: {
            model: { type: "string" },
            matched: { oneOf: [ref("ModelMatch"), { type: "null" }] },
            status: { type: "string", enum: ["priced", "unpriced"] },
            costUsd: { type: ["number", "null"], description: "null when unpriced, never 0 for an unknown model" },
            costUsdExact: { type: ["string", "null"], description: "Exact decimal string, no rounding" },
            breakdown: {
              oneOf: [
                {
                  type: "object",
                  required: [...TOKEN_FIELDS],
                  properties: Object.fromEntries(TOKEN_FIELDS.map((f) => [f, { type: "number" }])),
                },
                { type: "null" },
              ],
            },
            prices: { oneOf: [ref("PricesUsed"), { type: "null" }] },
            contextTokens: { type: "integer" },
            warnings: { type: "array", items: { type: "string" } },
            reason: {
              type: "object",
              required: ["code", "message"],
              properties: {
                code: { type: "string", enum: ["unknown-model", "missing-price", "unsupported-tier", "unsupported-pricing"] },
                message: { type: "string" },
                field: { type: "string", description: "The missing upstream price field, for missing-price" },
              },
            },
            suggestions: { type: "array", maxItems: 5, items: { type: "string" } },
            priceSnapshot: ref("PriceSnapshot"),
          },
        },
        BatchResult: {
          type: "object",
          required: [
            "items",
            "count",
            "pricedCount",
            "unpricedCount",
            "totalUsd",
            "totalUsdExact",
            "unpriced",
            "priceSnapshot",
          ],
          properties: {
            items: { type: "array", items: ref("EstimateResult") },
            count: { type: "integer" },
            pricedCount: { type: "integer" },
            unpricedCount: { type: "integer" },
            totalUsd: { type: "number", description: "Sum over priced items only" },
            totalUsdExact: { type: "string" },
            unpriced: {
              type: "array",
              items: {
                type: "object",
                required: ["index", "model", "code", "message"],
                properties: {
                  index: { type: "integer" },
                  model: { type: "string" },
                  code: { type: "string" },
                  message: { type: "string" },
                },
              },
            },
            priceSnapshot: ref("PriceSnapshot"),
          },
        },
        ModelSummary: {
          type: "object",
          required: ["id", "provider", "mode", "maxInputTokens", "inputPerMTok", "outputPerMTok", "serviceTiers", "longContextThresholds"],
          properties: {
            id: { type: "string" },
            provider: { type: ["string", "null"] },
            mode: { type: "string" },
            maxInputTokens: { type: ["integer", "null"] },
            inputPerMTok: nullableNumber,
            outputPerMTok: nullableNumber,
            serviceTiers: { type: "array", items: { type: "string", enum: [...SERVICE_TIERS] } },
            longContextThresholds: { type: "array", items: { type: "integer" } },
          },
        },
        ModelDetail: {
          allOf: [
            ref("ModelSummary"),
            {
              type: "object",
              required: ["matched", "source", "pricesPerMTok", "pricedInRanges"],
              properties: {
                matched: ref("ModelMatch"),
                source: { type: ["string", "null"] },
                pricesPerMTok: { type: "object", additionalProperties: { type: "number" } },
                pricedInRanges: { type: "boolean" },
              },
            },
          ],
        },
        Error: { type: "object", required: ["error"], properties: { error: { type: "string" } } },
        ValidationErrorBody: {
          type: "object",
          required: ["error", "issues"],
          properties: {
            error: { type: "string" },
            issues: {
              type: "array",
              items: {
                type: "object",
                required: ["path", "message"],
                properties: { path: { type: "string" }, message: { type: "string" } },
              },
            },
          },
        },
      },
    },
  };
}
