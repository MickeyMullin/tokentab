import { estimate, estimateBatch } from "./estimate.ts";
import { DEFAULT_LIST_LIMIT, getModel, listModels, MAX_LIST_LIMIT } from "./models.ts";
import { buildOpenApi } from "./openapi.ts";
import { getDefaultSnapshot, loadSnapshotFile, snapshotInfo, type LoadedSnapshot } from "./snapshot.ts";
import { ValidationError } from "./validate.ts";

export const VERSION = "0.1.0";

// Fixed paths only: never resolve a file from request data.
const WEB_ASSETS = new Map<string, readonly [string, string]>([
  ["/", ["index.html", "text/html"]],
  ["/calculator.css", ["calculator.css", "text/css"]],
  ["/calculator.js", ["calculator.js", "text/javascript"]],
] as const);

/** Every documented GET and POST route, including the calculator assets. */
export const ROUTES = [
  ...Array.from(WEB_ASSETS.keys(), (path) => ({ method: "GET" as const, path })),
  { method: "POST", path: "/v1/estimate" },
  { method: "POST", path: "/v1/estimate/batch" },
  { method: "GET", path: "/v1/models" },
  { method: "GET", path: "/v1/models/{id}" },
  { method: "GET", path: "/v1/health" },
  { method: "GET", path: "/openapi.json" },
] as const;

/** Largest accepted request body, in bytes. */
export const MAX_BODY_BYTES = 1_000_000;

export interface ServerConfig {
  port: number;
  hostname: string;
  /** Requests allowed per client IP per window; 0 turns rate limiting off. */
  rateLimit: number;
  rateWindowMs: number;
  /** Use the first X-Forwarded-For address as the client IP (only behind a trusted proxy). */
  trustProxy: boolean;
  snapshotPath: string | null;
}

export function configFromEnv(env: Record<string, string | undefined> = process.env): ServerConfig {
  const int = (name: string, fallback: number) => {
    const raw = env[name];
    if (raw === undefined || raw === "") return fallback;
    const value = Number(raw);
    if (!Number.isInteger(value) || value < 0) throw new Error(`${name} must be a non-negative integer, got "${raw}"`);
    return value;
  };
  return {
    port: int("TOKENTAB_PORT", int("PORT", 8787)),
    hostname: env.TOKENTAB_HOST || "127.0.0.1",
    rateLimit: int("TOKENTAB_RATE_LIMIT", 120),
    rateWindowMs: int("TOKENTAB_RATE_WINDOW_SECONDS", 60) * 1000,
    trustProxy: env.TOKENTAB_TRUST_PROXY === "1" || env.TOKENTAB_TRUST_PROXY === "true",
    snapshotPath: env.TOKENTAB_SNAPSHOT || null,
  };
}

const CORS_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "content-type",
  "access-control-max-age": "86400",
};

function json(status: number, body: unknown, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...CORS_HEADERS, ...extra },
  });
}

const error = (status: number, message: string, extra: Record<string, unknown> = {}, headers: Record<string, string> = {}) =>
  json(status, { error: message, ...extra }, headers);

/** Fixed-window counter per client IP, held in memory only. */
export class RateLimiter {
  private readonly windows = new Map<string, { start: number; count: number }>();
  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  /** Seconds to wait, or 0 when the request may proceed. */
  check(ip: string): number {
    if (this.limit <= 0) return 0;
    const now = this.now();
    if (this.windows.size > 10_000) {
      for (const [key, w] of this.windows) if (now - w.start >= this.windowMs) this.windows.delete(key);
    }
    const w = this.windows.get(ip);
    if (!w || now - w.start >= this.windowMs) {
      this.windows.set(ip, { start: now, count: 1 });
      return 0;
    }
    if (w.count >= this.limit) return Math.max(1, Math.ceil((w.start + this.windowMs - now) / 1000));
    w.count++;
    return 0;
  }
}

async function readJson(request: Request): Promise<{ ok: true; value: unknown } | { ok: false; response: Response }> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > MAX_BODY_BYTES) return { ok: false, response: error(413, `request body over ${MAX_BODY_BYTES} bytes`) };
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) return { ok: false, response: error(413, `request body over ${MAX_BODY_BYTES} bytes`) };
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false, response: error(400, "request body is not valid JSON") };
  }
}

function validationFailure(err: ValidationError): Response {
  return error(422, "request does not match the schema", { issues: err.issues });
}

function intParam(url: URL, name: string, fallback: number, max: number): number | Response {
  const raw = url.searchParams.get(name);
  if (raw === null || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0 || value > max) {
    return error(400, `query parameter "${name}" must be an integer from 0 to ${max}`);
  }
  return value;
}

/**
 * The request handler, without a listening socket. Request bodies are never
 * logged or stored; nothing in here writes to the console.
 */
export function createHandler(options: { config?: Partial<ServerConfig>; snapshot?: LoadedSnapshot; now?: () => number } = {}) {
  const config = { ...configFromEnv({}), ...options.config };
  const snapshot =
    options.snapshot ?? (config.snapshotPath ? loadSnapshotFile(config.snapshotPath) : getDefaultSnapshot());
  const limiter = new RateLimiter(config.rateLimit, config.rateWindowMs, options.now);
  const openapi = buildOpenApi();

  return async function handle(request: Request, clientIp: string): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS_HEADERS });

    const methodNotAllowed = (allowed: string) => error(405, `use ${allowed} for ${path}`, {}, { allow: allowed });
    const asset = WEB_ASSETS.get(path);
    if (asset) {
      if (request.method !== "GET") return methodNotAllowed("GET");
      const [file, mediaType] = asset;
      return new Response(Bun.file(new URL(`./web/${file}`, import.meta.url)), {
        headers: {
          "content-type": `${mediaType}; charset=utf-8`,
          "cache-control": "no-cache",
          "content-security-policy": "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
          "x-content-type-options": "nosniff",
          "referrer-policy": "no-referrer",
        },
      });
    }

    const ip = config.trustProxy
      ? (request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || clientIp)
      : clientIp;
    const wait = limiter.check(ip);
    if (wait > 0) return error(429, "rate limit exceeded", {}, { "retry-after": String(wait) });

    if (path === "/v1/estimate" || path === "/v1/estimate/batch") {
      if (request.method !== "POST") return methodNotAllowed("POST");
      const body = await readJson(request);
      if (!body.ok) return body.response;
      try {
        return json(200, path === "/v1/estimate" ? estimate(body.value, { snapshot }) : estimateBatch(body.value, { snapshot }));
      } catch (err) {
        if (err instanceof ValidationError) return validationFailure(err);
        throw err;
      }
    }

    if (path === "/v1/models") {
      if (request.method !== "GET") return methodNotAllowed("GET");
      const limit = intParam(url, "limit", DEFAULT_LIST_LIMIT, MAX_LIST_LIMIT);
      if (limit instanceof Response) return limit;
      const offset = intParam(url, "offset", 0, Number.MAX_SAFE_INTEGER);
      if (offset instanceof Response) return offset;
      if (limit === 0) return error(400, 'query parameter "limit" must be at least 1');
      return json(
        200,
        listModels({
          snapshot,
          query: url.searchParams.get("q") ?? undefined,
          provider: url.searchParams.get("provider") ?? undefined,
          limit,
          offset,
        }),
      );
    }

    if (path.startsWith("/v1/models/")) {
      if (request.method !== "GET") return methodNotAllowed("GET");
      let id: string;
      try {
        id = decodeURIComponent(path.slice("/v1/models/".length));
      } catch {
        return error(400, "model id is not valid URL encoding");
      }
      const result = getModel(id, { snapshot });
      if (!result.found) return error(404, `no price entry for model "${id}"`, { suggestions: result.suggestions });
      return json(200, result.model);
    }

    if (path === "/v1/health") {
      if (request.method !== "GET") return methodNotAllowed("GET");
      return json(200, { status: "ok", version: VERSION, models: snapshot.ids.length, priceSnapshot: snapshotInfo(snapshot) });
    }

    if (path === "/openapi.json") {
      if (request.method !== "GET") return methodNotAllowed("GET");
      return json(200, openapi);
    }

    return error(404, `no route for ${request.method} ${path}`);
  };
}

/** Start a listening server. Logs one startup line and nothing per request. */
export function startServer(overrides: Partial<ServerConfig> = {}) {
  const config = { ...configFromEnv(), ...overrides };
  const handle = createHandler({ config });
  const server = Bun.serve({
    port: config.port,
    hostname: config.hostname,
    maxRequestBodySize: MAX_BODY_BYTES,
    async fetch(request, srv) {
      try {
        return await handle(request, srv.requestIP(request)?.address ?? "unknown");
      } catch {
        return error(500, "internal error");
      }
    },
  });
  return { server, config };
}
