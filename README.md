# tokentab

Give it a model and a number of tokens, split by type, and it returns an estimated cost
in US dollars at the model's published API list price. That is the whole product: a
pricing calculator, not a usage tracker. It is stateless, needs no account, and never
touches the network to estimate.

One calculation core powers the web calculator, TypeScript library, CLI, and HTTP API.
They use the same token conventions and pricing snapshot.

> **This is not a bill.** Prices are API list prices from a vendored snapshot of
> community-maintained data. Subscription plans (flat-rate chat or coding plans) are not
> priced. Negotiated discounts, regional or data-residency premiums, taxes, tool fees
> (web search, code execution), and per-image or per-second charges are not included.
> The data can lag a price change or simply be wrong. The authority is always the
> provider's own pricing page:
> [Anthropic](https://platform.claude.com/docs/en/about-claude/pricing),
> [OpenAI](https://developers.openai.com/api/docs/pricing),
> [Google Gemini](https://ai.google.dev/gemini-api/docs/pricing),
> [OpenRouter](https://openrouter.ai/models).

## Web calculator

```bash
bun install --frozen-lockfile
bun run start
```

Open [http://127.0.0.1:8787/](http://127.0.0.1:8787/). Type a full model ID or
search by part of its name and pick a match. Select the service tier you used, then
enter uncached input, output (including reasoning), and any cache reads. Expand
**Cache writes & context size** if needed. Blank token counts are zero; leave context
size blank to use the sum of uncached input, cache reads, and cache writes.

The calculator shows a cost breakdown and the price snapshot it used. If a model or
requested rate is missing, it shows **Unpriced**, not zero. It searches the loaded
catalogue in your browser and sends the model, tier, and counts only to the same
server's JSON estimate API when you submit. There are no analytics or saved estimates.

## CLI quick start

```bash
bun install
bun src/cli.ts estimate --model claude-sonnet-5-5 --input 12000 --output 800 \
  --cache-read 45000 --cache-write-5m 3000
```

```
claude-sonnet-5-5
  cost:      $0.044  (exact 0.044)
  input        $0.024
  output       $0.008
  cacheRead    $0.0045
  cacheWrite5m $0.0075
  tier standard, context 60000 tokens
  prices: litellm snapshot 2026-12-04T17:04:06.394Z
```

## The cache-token convention (read this first)

**`input` means uncached input only.** Cached tokens are counted separately, in
`cacheRead` and the `cacheWrite*` fields, and each is priced at its own rate. Providers
disagree on whether their "input tokens" already include cached ones, so convert before
you call (or use the helpers below):

| Field | Meaning |
| --- | --- |
| `input` | Input tokens that were neither read from nor written to a cache |
| `output` | Output tokens, **including reasoning or thinking tokens** |
| `cacheRead` | Input tokens served from the prompt cache |
| `cacheWrite5m` | Input tokens written to the cache at the provider's default, shortest retention: Anthropic's 5-minute cache, OpenAI's 30-minute cache |
| `cacheWrite1h` | Input tokens written to Anthropic's 1-hour cache |
| `cacheWrite12h` | Input tokens written to OpenAI's 12-hour cache |
| `reasoning` | Optional and informational only. It is **never added**: providers already bill reasoning as output, so it belongs inside `output` |

Every field is an optional non-negative integer, default 0. Unknown fields are rejected,
so a typo like `cache_read` fails loudly instead of pricing as zero.

### Converting provider usage objects

| Provider usage | tokentab |
| --- | --- |
| **Anthropic** Messages API: `input_tokens` already excludes cache tokens | `input = input_tokens`, `cacheRead = cache_read_input_tokens`, `cacheWrite5m = cache_creation.ephemeral_5m_input_tokens`, `cacheWrite1h = cache_creation.ephemeral_1h_input_tokens` (if the TTL split is absent, all of `cache_creation_input_tokens` is 5-minute), `output = output_tokens` (thinking is already included) |
| **OpenAI** Chat Completions: `prompt_tokens` *includes* `prompt_tokens_details.cached_tokens` | `cacheRead = cached_tokens`, `input = prompt_tokens - cached_tokens`, `output = completion_tokens` (already includes `completion_tokens_details.reasoning_tokens`) |
| **OpenAI** Responses API: `input_tokens` *includes* cached reads and cache writes | `cacheRead = input_tokens_details.cached_tokens`, `cacheWrite5m` / `cacheWrite12h` from `cache_write_tokens_details.ttl_30m_tokens` / `ttl_12h_tokens`, `input = input_tokens - cacheRead - writes`, `output = output_tokens` |
| **Gemini** `usageMetadata`: `promptTokenCount` *includes* `cachedContentTokenCount`; thoughts are separate | `cacheRead = cachedContentTokenCount`, `input = promptTokenCount + toolUsePromptTokenCount - cachedContentTokenCount`, `output = candidatesTokenCount + thoughtsTokenCount` (Google bills thinking as output) |
| **OpenRouter** (OpenAI-compatible `usage`) | Same as OpenAI Chat Completions. Check the routed provider's cache-write reporting before assuming none were written |

The library ships these as functions:

```ts
import { estimate, fromAnthropicUsage, fromOpenAIUsage, fromGeminiUsage } from "tokentab";

const tokens = fromOpenAIUsage({
  prompt_tokens: 2006,
  completion_tokens: 300,
  prompt_tokens_details: { cached_tokens: 1920 },
  completion_tokens_details: { reasoning_tokens: 128 },
});
// { input: 86, output: 300, cacheRead: 1920, reasoning: 128 }
estimate({ model: "gpt-5.5", tokens });
```

A converter throws if the usage object is inconsistent (cached tokens larger than the
prompt), rather than returning a negative count.

## Pricing rules

**Long-context tiers reprice the whole request.** Some models charge more once the prompt
passes a threshold. Every provider that does this (Anthropic, OpenAI, and Google) prices
the *entire* request at the higher rates when the prompt exceeds the threshold, output
included, not just the tokens above it. tokentab does the same. The prompt size is
`contextTokens` if you send it, otherwise `input + cacheRead + cacheWrite5m + cacheWrite1h + cacheWrite12h`.
A prompt *exactly at* the threshold is priced at the standard band; one token over
switches every token type to the long-context band. Thresholds come from the data
(LiteLLM's `*_above_<N>k_tokens` fields), for example 200k for Gemini Pro models, 272k
for GPT-5.4 and GPT-5.5, and 100k for Claude Haiku 5.5. When a model has several bands,
the highest one crossed applies. If the band lacks a price for a token type the request
uses, the result is `unpriced` naming that field; it never falls back to the standard
price.

**Service tiers.** `serviceTier` is `standard` (default), `batch`, `flex`, or
`priority`. A model supports a tier only if the data has tier prices for it. An
unsupported tier is an `unpriced` result with reason `unsupported-tier`, never a silent
fallback to standard.

**Unknown or partly priced models.** An unknown model returns `status: "unpriced"`,
`costUsd: null`, and up to five suggested ids. It is **never** 0 or a guess. A known model
whose entry lacks a price the request needs (a cache-write price when you sent cache-write
tokens, say) is also `unpriced`, with `reason.field` naming the missing upstream field.
Zero tokens of a type never need that type's price.

**Model resolution.** Exact id first. Then, in order, each a fixed rewrite with no fuzzy
matching:

1. `case`: lowercase.
2. `prefix`: strip `openrouter/`, `anthropic/`, `openai/`, `google/`; try LiteLLM's
   `gemini/` prefix for Gemini models (`google/gemini-2.5-pro` -> `gemini/gemini-2.5-pro`).
3. `alias`: Claude ids written with dots, as OpenRouter writes them, become dashes
   (`claude-sonnet-4.5` -> `claude-sonnet-4-5`).
4. `date-suffix`: drop a trailing `-YYYYMMDD`, `-YYYY-MM-DD`, or `@YYYYMMDD`.

The candidate is looked up after every step, so the first hit wins. Any non-exact match
reports itself in `matched.match` (such as `prefix+alias`), lists each rewrite in
`matched.steps`, and adds a warning. A dated id that has its own entry matches exactly
and keeps its own price.

**Precision.** Prices are held as integers of attodollars (1e-18 USD); every product and
sum is exact. A few upstream prices are repeating decimals written as floats (such as
`2.857142857142857e-7`); those are rounded once, on load, to the nearest attodollar per
token, an error under $0.000000005 even at the 10-billion-token limit. A positive price
too small to hold is never rounded to zero: the snapshot drops it and the model is
`unpriced` for that token type. `costUsdExact` and `totalUsdExact` are exact decimal strings with no
rounding. `costUsd`, `breakdown`, and the `*PerMTok` prices are the nearest JavaScript
numbers to those exact values (about 15 to 17 significant digits). Round for display
yourself; tokentab never does.

**Limits.** Token counts and `contextTokens` up to 10,000,000,000; model ids up to 200
characters; batches up to 1,000 items; HTTP bodies up to 1 MB.

## Contract

Other programs depend on these shapes. Fields may be added; existing ones will not be
renamed, removed, or change meaning under `/v1`.

### Library

```ts
function estimate(request: EstimateRequest | unknown, options?: { snapshot?: LoadedSnapshot }): EstimateResult;
function estimateBatch(
  input: { items: EstimateRequest[] } | EstimateRequest[] | unknown,
  options?: { snapshot?: LoadedSnapshot },
): BatchResult;
```

`estimate` throws `ValidationError` (with `issues: { path, message }[]`) for a malformed
request. An unknown or unpriceable model is not an error: it returns an `unpriced`
result. `estimateBatch` validates every item first and throws for any malformed one.

### `POST /v1/estimate`

Request:

```json
{
  "model": "claude-sonnet-5-5",
  "tokens": { "input": 12000, "output": 800, "cacheRead": 45000, "cacheWrite5m": 3000, "cacheWrite1h": 0 },
  "contextTokens": 60000,
  "serviceTier": "standard"
}
```

Response (real output):

```json
{
  "model": "claude-sonnet-5-5",
  "matched": { "id": "claude-sonnet-5-5", "match": "exact", "steps": [] },
  "status": "priced",
  "costUsd": 0.044,
  "costUsdExact": "0.044",
  "breakdown": { "input": 0.024, "output": 0.008, "cacheRead": 0.0045, "cacheWrite5m": 0.0075, "cacheWrite1h": 0, "cacheWrite12h": 0 },
  "prices": {
    "inputPerMTok": 2, "outputPerMTok": 10, "cacheReadPerMTok": 0.1,
    "cacheWrite5mPerMTok": 2.5, "cacheWrite1hPerMTok": 4, "cacheWrite12hPerMTok": null,
    "tier": "standard", "longContextApplied": false, "longContextThreshold": null
  },
  "contextTokens": 60000,
  "warnings": [],
  "priceSnapshot": {
    "source": "litellm",
    "url": "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json",
    "fetchedAt": "2026-12-04T17:04:06.394Z",
    "sha256": "4fe18b57a1824fbb31b6d28c307578a0103128c86acc9b988069c169c5638c86"
  }
}
```

An unknown model is still HTTP 200:

```json
{
  "model": "gpt-9-ultra",
  "matched": null,
  "status": "unpriced",
  "costUsd": null,
  "costUsdExact": null,
  "breakdown": null,
  "prices": null,
  "reason": { "code": "unknown-model", "message": "no price entry for model \"gpt-9-ultra\"" },
  "suggestions": ["gpt-6-astra", "gpt-6-luna", "j2-ultra", "gpt-5-pro", "gpt-5.2-pro"],
  "contextTokens": 1000,
  "warnings": [],
  "priceSnapshot": { "...": "as above" }
}
```

`reason.code` is one of `unknown-model`, `missing-price` (with `reason.field`),
`unsupported-tier`, or `unsupported-pricing` (an entry priced only in token ranges).

### `POST /v1/estimate/batch`

Request: `{ "items": [ <estimate request>, ... ] }`, 1 to 1,000 items. Response: each
item's result in order, plus `totalUsd` / `totalUsdExact` summed over **priced items
only**, and the unpriced ones listed by index:

```json
{
  "items": [ { "...": "one estimate result per item" } ],
  "count": 3,
  "pricedCount": 2,
  "unpricedCount": 1,
  "totalUsd": 3.494,
  "totalUsdExact": "3.494",
  "unpriced": [ { "index": 2, "model": "gpt-9-ultra", "code": "unknown-model", "message": "no price entry for model \"gpt-9-ultra\"" } ],
  "priceSnapshot": { "...": "as above" }
}
```

### Other routes

| Route | |
| --- | --- |
| `GET /` | Web calculator (with `/calculator.css` and `/calculator.js` assets) |
| `GET /v1/models?q=&provider=&limit=&offset=` | Search price entries (all `q` terms must appear in the id). `limit` 1 to 500, default 50 |
| `GET /v1/models/:id` | One entry with every price per million tokens, the tiers it supports, and its long-context thresholds. Resolves like an estimate; unknown is 404 with `suggestions`. Ids with slashes work as-is or URL-encoded |
| `GET /v1/health` | `{ status, version, models, priceSnapshot }` |
| `GET /openapi.json` | OpenAPI 3.1 document; a test checks it against the route table |

Errors are `{ "error": "..." }`: 400 for bad JSON or query parameters, 404 for unknown
routes or models, 405 for a wrong method, 413 for an oversized body, 429 when rate
limited (with `Retry-After`). Schema failures are 422 with
`{ "error": "...", "issues": [{ "path": "tokens.input", "message": "must not be negative" }] }`.
CORS is open (`*`).

## CLI

```
tokentab estimate --model M [--input N] [--output N] [--cache-read N]
                  [--cache-write-5m N] [--cache-write-1h N] [--cache-write-12h N]
                  [--reasoning N] [--context N] [--tier standard|batch|flex|priority] [--json]
tokentab models [query] [--provider P] [--limit N] [--offset N] [--json]
tokentab prices refresh [--url URL] [--input FILE] [--dry-run]
tokentab serve [--port N] [--host H]
```

`estimate --json` prints exactly the library's result. Exit status: 0 priced, 3 unpriced,
2 bad usage or an invalid request, 1 anything else. Run it with `bun src/cli.ts`, or
`bun link` to get a `tokentab` command.

## Prices

The source is LiteLLM's
[`model_prices_and_context_window.json`](https://github.com/BerriAI/litellm/blob/main/model_prices_and_context_window.json)
(MIT; see `THIRD_PARTY_NOTICES.md`). `data/prices.json` is a vendored snapshot of it,
reduced to text models (chat, completion, and responses modes) that have per-token prices,
keeping only price fields. Its `meta` records the upstream URL, fetch time, and the sha256
of the upstream file.

### Refreshing

```bash
bun src/cli.ts prices refresh            # fetch, rewrite data/prices.json, print the diff
bun src/cli.ts prices refresh --dry-run  # print the diff only
bun test                                 # golden cases catch changed prices they cover
```

The diff lists models added, removed, and every price field that changed. Review it
before committing; prices should never change silently.

`.github/workflows-disabled/refresh-prices.yml` does this weekly and opens a pull request
with the diff and the test result. It is **not enabled**: GitHub only runs workflows in
`.github/workflows/`, so move it there to turn it on.

### OpenRouter

The snapshot does **not** merge OpenRouter's prices. OpenRouter resells provider models,
mostly at provider list price, and its catalogue maps poorly onto LiteLLM's field set: its
"cache write" price for Gemini models is not a token price Google publishes, and it
encodes long-context tiers in a different shape. Mixing two sources per model would make
it unclear which one a number came from. Instead, OpenRouter-style ids (`openrouter/…`,
`anthropic/claude-sonnet-4.5`) resolve to the provider's own entry, and
`bun scripts/compare-openrouter.ts` checks the snapshot against
`https://openrouter.ai/api/v1/models` and prints every disagreement for a human to judge.

## HTTP server and self-hosting

```bash
bun src/cli.ts serve                 # http://127.0.0.1:8787
```

One process, no database, no state. Configuration is by environment variable:

| Variable | Default | |
| --- | --- | --- |
| `TOKENTAB_PORT` (or `PORT`) | `8787` | Listen port |
| `TOKENTAB_HOST` | `127.0.0.1` | Listen address; `0.0.0.0` to expose it |
| `TOKENTAB_RATE_LIMIT` | `120` | Requests per IP per window; `0` disables |
| `TOKENTAB_RATE_WINDOW_SECONDS` | `60` | Rate-limit window |
| `TOKENTAB_TRUST_PROXY` | off | `1` to take the client IP from `X-Forwarded-For` (only behind a proxy you control) |
| `TOKENTAB_SNAPSHOT` | `data/prices.json` | Path to a price snapshot |

Request bodies are never logged or stored. The rate limiter keeps only a per-IP counter
in memory for the current window. Put it behind any HTTPS reverse proxy to expose it.

## Development

```bash
bun test            # unit, golden, HTTP, OpenAPI, and repository checks
bun run typecheck
```

`test/golden.test.ts` holds hand-computed cases from provider pricing pages, each recording
the page and the date it was checked.

## License

MIT, see `LICENSE`. Price data: MIT, Berri AI, see `THIRD_PARTY_NOTICES.md`.
