import type { LoadedSnapshot } from "./snapshot.ts";
import type { MatchStep, ModelMatch } from "./types.ts";

/**
 * Model resolution. Each rule is a fixed, documented rewrite; there is no fuzzy
 * matching, so a near miss is `unpriced` with suggestions instead of a guessed price.
 *
 * Order:
 *  1. exact id
 *  2. case: lowercase the id
 *  3. prefix: strip routing and vendor prefixes (`openrouter/`, `anthropic/`, `openai/`,
 *     `google/`); also try the `gemini/` prefix LiteLLM uses for Gemini API entries
 *  4. alias: Claude ids written with dots (`claude-sonnet-4.5`, as OpenRouter writes them)
 *     become dashes (`claude-sonnet-4-5`)
 *  5. date-suffix: drop a trailing `-YYYYMMDD`, `-YYYY-MM-DD` or `@YYYYMMDD` snapshot date
 *
 * After every step the candidate is looked up, so the first hit wins and the
 * fewest rewrites are reported.
 */

const STRIPPED_PREFIXES = ["openrouter/", "anthropic/", "openai/", "google/"];
const DATE_SUFFIX = /(?:-\d{8}|-\d{4}-\d{2}-\d{2}|@\d{8})$/;
const CLAUDE_DOTTED = /^(claude-[a-z]+-)(\d+)\.(\d+)(.*)$/;

type Step = ModelMatch["steps"][number];

/** "exact", or the distinct steps in the order they ran, joined with "+". */
function matchLabel(steps: Step[]): string {
  if (steps.length === 0) return "exact";
  return [...new Set(steps.map((s) => s.step))].join("+");
}

export function resolveModel(snapshot: LoadedSnapshot, requested: string): ModelMatch | null {
  const steps: Step[] = [];
  let id = requested.trim();

  const hit = (candidate: string): ModelMatch | null => {
    if (!snapshot.entries.has(candidate)) return null;
    return {
      id: candidate,
      match: matchLabel(steps),
      steps: [...steps],
    };
  };
  const apply = (step: MatchStep, next: string): ModelMatch | null => {
    if (next === id) return null;
    steps.push({ step, from: id, to: next });
    id = next;
    return hit(id) ?? geminiPrefixed();
  };
  // LiteLLM keys Gemini API entries as `gemini/<id>`; try that form at each stage.
  const geminiPrefixed = (): ModelMatch | null => {
    if (!id.startsWith("gemini-")) return null;
    const prefixed = `gemini/${id}`;
    if (!snapshot.entries.has(prefixed)) return null;
    const all: Step[] = [...steps, { step: "prefix", from: id, to: prefixed }];
    return { id: prefixed, match: matchLabel(all), steps: all };
  };

  const exact = hit(id);
  if (exact) return exact;
  const exactGemini = geminiPrefixed();
  if (exactGemini) return exactGemini;

  let found = apply("case", id.toLowerCase());
  if (found) return found;

  let stripped = id;
  for (let changed = true; changed; ) {
    changed = false;
    for (const prefix of STRIPPED_PREFIXES) {
      if (stripped.startsWith(prefix)) {
        stripped = stripped.slice(prefix.length);
        changed = true;
      }
    }
  }
  found = apply("prefix", stripped);
  if (found) return found;

  const dotted = CLAUDE_DOTTED.exec(id);
  if (dotted) {
    found = apply("alias", `${dotted[1]}${dotted[2]}-${dotted[3]}${dotted[4]}`);
    if (found) return found;
  }

  found = apply("date-suffix", id.replace(DATE_SUFFIX, ""));
  if (found) return found;

  return null;
}

/** Up to `limit` known ids closest to the requested one, for an unknown model. */
export function suggestModels(snapshot: LoadedSnapshot, requested: string, limit = 5): string[] {
  // Compare without vendor prefixes and with dots as dashes, so "opus-5.5" is near "claude-opus-5-5".
  const norm = (id: string) => (id.toLowerCase().split("/").pop() ?? id).replace(/\./g, "-");
  const bare = norm(requested.trim());
  const scored: Array<{ id: string; score: number }> = [];
  for (const id of snapshot.ids) {
    const idBare = norm(id);
    let score = levenshtein(bare, idBare, 12);
    if (idBare.includes(bare) || bare.includes(idBare)) score -= 5;
    if (id.includes("/")) score += 0.5; // prefer the provider's own unprefixed entry on ties
    scored.push({ id, score });
  }
  scored.sort((a, b) => a.score - b.score || a.id.length - b.id.length || (a.id < b.id ? -1 : 1));
  // One suggestion per bare model name: the same model under five resellers is one idea.
  const seen = new Set<string>();
  const out: string[] = [];
  for (const { id, score } of scored) {
    if (score >= 9 || out.length >= limit) break;
    const bareId = norm(id);
    if (seen.has(bareId)) continue;
    seen.add(bareId);
    out.push(id);
  }
  return out;
}

/** Edit distance, cut off early once it exceeds `max`. */
function levenshtein(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      const v = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + cost);
      cur.push(v);
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > max) return max + 1;
    prev = cur;
  }
  return prev[b.length]!;
}
