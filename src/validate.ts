import {
  MAX_BATCH_ITEMS,
  MAX_MODEL_LENGTH,
  MAX_TOKENS,
  SERVICE_TIERS,
  TOKEN_FIELDS,
  type EstimateRequest,
  type ServiceTier,
  type TokenCounts,
} from "./types.ts";

export interface ValidationIssue {
  path: string;
  message: string;
}

/** Thrown for a request that does not match the schema. The HTTP API answers it with 422. */
export class ValidationError extends Error {
  readonly issues: ValidationIssue[];
  constructor(issues: ValidationIssue[]) {
    super(issues.map((i) => `${i.path}: ${i.message}`).join("; "));
    this.name = "ValidationError";
    this.issues = issues;
  }
}

const REQUEST_KEYS = new Set(["model", "tokens", "contextTokens", "serviceTier"]);
const TOKEN_KEYS = new Set<string>([...TOKEN_FIELDS, "reasoning"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function checkCount(value: unknown, path: string, issues: ValidationIssue[]): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || Number.isNaN(value)) {
    issues.push({ path, message: "must be a number" });
  } else if (!Number.isInteger(value)) {
    issues.push({ path, message: "must be a whole number" });
  } else if (value < 0) {
    issues.push({ path, message: "must not be negative" });
  } else if (value > MAX_TOKENS) {
    issues.push({ path, message: `must be at most ${MAX_TOKENS}` });
  } else {
    return value;
  }
  return undefined;
}

/** Check a request and return it normalized (only known fields). Throws ValidationError. */
export function validateRequest(input: unknown, prefix = ""): EstimateRequest {
  const issues: ValidationIssue[] = [];
  const out = collectRequest(input, prefix, issues);
  if (issues.length > 0) throw new ValidationError(issues);
  return out as EstimateRequest;
}

function collectRequest(input: unknown, prefix: string, issues: ValidationIssue[]): EstimateRequest | null {
  const at = (key: string) => (prefix ? `${prefix}.${key}` : key);
  if (!isPlainObject(input)) {
    issues.push({ path: prefix || "(body)", message: "must be a JSON object" });
    return null;
  }
  for (const key of Object.keys(input)) {
    if (!REQUEST_KEYS.has(key)) issues.push({ path: at(key), message: "is not a recognized field" });
  }

  const model = input.model;
  if (typeof model !== "string" || model.trim() === "") {
    issues.push({ path: at("model"), message: "must be a non-empty string" });
  } else if (model.length > MAX_MODEL_LENGTH) {
    issues.push({ path: at("model"), message: `must be at most ${MAX_MODEL_LENGTH} characters` });
  }

  const tokens: TokenCounts = {};
  if (input.tokens !== undefined) {
    if (!isPlainObject(input.tokens)) {
      issues.push({ path: at("tokens"), message: "must be an object" });
    } else {
      for (const [key, value] of Object.entries(input.tokens)) {
        if (!TOKEN_KEYS.has(key)) {
          issues.push({ path: at(`tokens.${key}`), message: "is not a recognized token field" });
          continue;
        }
        const count = checkCount(value, at(`tokens.${key}`), issues);
        if (count !== undefined) tokens[key as keyof TokenCounts] = count;
      }
    }
  }

  const contextTokens = checkCount(input.contextTokens, at("contextTokens"), issues);

  let serviceTier: ServiceTier | undefined;
  if (input.serviceTier !== undefined) {
    if (typeof input.serviceTier !== "string" || !SERVICE_TIERS.includes(input.serviceTier as ServiceTier)) {
      issues.push({ path: at("serviceTier"), message: `must be one of ${SERVICE_TIERS.join(", ")}` });
    } else {
      serviceTier = input.serviceTier as ServiceTier;
    }
  }

  const request: EstimateRequest = { model: typeof model === "string" ? model.trim() : "", tokens };
  if (contextTokens !== undefined) request.contextTokens = contextTokens;
  if (serviceTier !== undefined) request.serviceTier = serviceTier;
  return request;
}

/** Check a batch body (`{ "items": [...] }`). Throws ValidationError naming every bad item. */
export function validateBatch(input: unknown): EstimateRequest[] {
  const issues: ValidationIssue[] = [];
  if (!isPlainObject(input)) throw new ValidationError([{ path: "(body)", message: "must be a JSON object" }]);
  for (const key of Object.keys(input)) {
    if (key !== "items") issues.push({ path: key, message: "is not a recognized field" });
  }
  const items = input.items;
  if (!Array.isArray(items)) {
    issues.push({ path: "items", message: "must be an array" });
    throw new ValidationError(issues);
  }
  if (items.length === 0) issues.push({ path: "items", message: "must contain at least one request" });
  if (items.length > MAX_BATCH_ITEMS) {
    issues.push({ path: "items", message: `must contain at most ${MAX_BATCH_ITEMS} requests` });
    throw new ValidationError(issues);
  }
  const out: EstimateRequest[] = [];
  items.forEach((item, index) => {
    const request = collectRequest(item, `items[${index}]`, issues);
    if (request) out.push(request);
  });
  if (issues.length > 0) throw new ValidationError(issues);
  return out;
}
