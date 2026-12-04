const tokenLabels = {
  input: "Uncached input tokens",
  output: "Output tokens",
  cacheRead: "Cache-read tokens",
  cacheWrite5m: "Default cache writes",
  cacheWrite1h: "1-hour cache writes",
  cacheWrite12h: "12-hour cache writes",
};
const countFields = [...Object.keys(tokenLabels), "contextTokens"];
const labels = { ...tokenLabels, model: "Model ID", contextTokens: "Context size", serviceTier: "Service tier" };
const tierLabels = { standard: "Standard", batch: "Batch", flex: "Flex", priority: "Priority" };
const wholeNumber = /^(?:\d+|\d{1,3}(?:,\d{3})+)$/;
const number = new Intl.NumberFormat("en-US");
const lineCost = new Intl.NumberFormat("en-US", { maximumSignificantDigits: 12 });

export function readRequest(values) {
  const model = String(values.get("model") ?? "").trim();
  const serviceTier = String(values.get("serviceTier") ?? "standard");
  const request = { model, serviceTier, tokens: {} };
  const issues = [];
  if (!model || model.length > 200) issues.push({ field: "model", message: "Enter a model ID of 1 to 200 characters." });
  if (!Object.hasOwn(tierLabels, serviceTier)) issues.push({ field: "serviceTier", message: "Choose a service tier." });
  for (const field of countFields) {
    const raw = String(values.get(field) ?? "").trim();
    if (raw === "") continue;
    const count = Number(raw.replaceAll(",", ""));
    if (!wholeNumber.test(raw) || count > 10_000_000_000) {
      issues.push({ field, message: "Enter a whole number from 0 to 10,000,000,000." });
    } else if (field === "contextTokens") {
      request.contextTokens = count;
    } else {
      request.tokens[field] = count;
    }
  }
  return { request: issues.length ? undefined : request, issues };
}

export function totalLabel(result) {
  if (result.status === "unpriced") return "Unpriced";
  const [integer, fraction = ""] = result.costUsdExact.split(".");
  return `$${integer.replace(/\B(?=(\d{3})+(?!\d))/g, ",")}.${fraction.padEnd(2, "0")}`;
}

export async function responseJson(response) {
  if (response.status === 429) {
    const retry = response.headers.get("retry-after");
    throw new Error(/^\d{1,9}$/.test(retry ?? "")
      ? `Too many requests. Try again in ${retry} ${retry === "1" ? "second" : "seconds"}.`
      : "Too many requests. Try again shortly.");
  }
  if (response.ok) {
    try {
      return await response.json();
    } catch {
      throw new Error("The server returned an unreadable response. Try again.");
    }
  }
  const data = await response.json().catch(() => null);
  if (response.status === 422 && Array.isArray(data?.issues)) {
    const issues = data.issues.filter((issue) => typeof issue?.path === "string" && typeof issue.message === "string");
    throw Object.assign(new Error("The server could not validate the request."), { issues });
  }
  throw new Error(`The server could not complete the request (HTTP ${response.status}). Try again.`);
}

async function api(path, options = {}) {
  const timeout = AbortSignal.timeout(15000);
  const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
  let response;
  try {
    response = await fetch(path, { ...options, signal, credentials: "omit", cache: "no-store" });
  } catch {
    throw new Error(timeout.aborted ? "The request timed out. Try again." : "Could not reach the server. Check your connection and try again.");
  }
  return responseJson(response);
}

function node(tag, text, className) {
  const element = document.createElement(tag);
  if (text !== undefined) element.textContent = text;
  if (className) element.className = className;
  return element;
}

function rows(entries) {
  const list = node("dl");
  for (const [label, value] of entries) {
    const row = node("div", undefined, "line-item");
    row.append(node("dt", label), node("dd", value));
    list.append(row);
  }
  return list;
}

function renderEstimate(target, data, request, chooseModel) {
  const priced = data.status === "priced";
  target.replaceChildren(node("p", totalLabel(data), "amount"));
  if (priced) {
    const costs = Object.entries(tokenLabels).filter(([field]) => request.tokens[field] > 0);
    if (costs.length) {
      target.append(node("h3", "Cost breakdown (approx.)"), rows(costs.map(([field, label]) => [label, `$${lineCost.format(data.breakdown[field])}`])));
    } else {
      target.append(node("p", "No billable tokens were entered."));
    }
  } else {
    target.append(node("p", data.reason.message));
    if (data.suggestions?.length) {
      const suggestions = node("div", undefined, "suggestions");
      for (const id of data.suggestions) {
        const button = node("button", id, "link-button");
        button.type = "button";
        button.addEventListener("click", () => chooseModel(id));
        suggestions.append(button);
      }
      target.append(node("h3", "Suggested models"), suggestions);
    }
  }
  const info = [
    ["Requested model", data.model],
    ["Model match", data.matched ? `${data.matched.id} (${data.matched.match})` : "No match"],
    [data.prices ? "Service tier" : "Requested tier", tierLabels[data.prices?.tier ?? request.serviceTier]],
    ["Context size", `${number.format(data.contextTokens)} tokens`],
  ];
  if (data.prices) {
    info.push(["Context pricing", data.prices.longContextApplied
      ? `Long-context: above ${number.format(data.prices.longContextThreshold)} tokens; applies to the whole request`
      : "Standard context band"]);
  }
  if (data.priceSnapshot?.fetchedAt) {
    info.push(["Price snapshot (UTC)", `${data.priceSnapshot.fetchedAt.slice(0, 10)} · ${data.priceSnapshot.source}`]);
  }
  target.append(node("h3", "Pricing details"), rows(info));
  if (data.warnings.length) {
    const warnings = node("ul");
    for (const warning of data.warnings) warnings.append(node("li", warning));
    target.append(node("h3", "Warnings"), warnings);
  }
}

function initialize() {
  const byId = (id) => document.getElementById(id);
  const form = byId("calculator");
  const model = byId("model");
  const matches = byId("model-matches");
  const useModel = byId("use-model");
  const tier = byId("serviceTier");
  const catalogueStatus = byId("catalogue-status");
  const retryCatalogue = byId("retry-catalogue");
  const calculate = byId("calculate");
  const announcement = byId("announcement");
  const resultError = byId("result-error");
  const result = byId("result");
  let catalogue;
  let pending;
  const invalid = new Map();

  function updateModels() {
    if (!catalogue) return;
    const query = model.value.trim().toLowerCase();
    const terms = query.split(/\s+/).filter(Boolean);
    const found = catalogue.filter(({ id }) => terms.every((term) => id.toLowerCase().includes(term)));
    matches.replaceChildren(new Option(found.length ? `Choose a match (${Math.min(found.length, 30)} of ${found.length})` : "No catalogue matches", ""));
    for (const { id } of found.slice(0, 30)) matches.append(new Option(id, id));
    matches.disabled = !found.length;
    useModel.disabled = true;
    const tiers = catalogue.find(({ id }) => id === model.value.trim())?.serviceTiers;
    for (const option of tier.options) {
      option.disabled = Boolean(tiers && !tiers.includes(option.value));
    }
    byId("tier-help").textContent = tiers
      ? `Listed for this model: ${tiers.map((name) => tierLabels[name]).join(", ")}. Some token rates may still be missing.`
      : "Choose the tier you used. Availability varies by model.";
  }

  async function loadCatalogue() {
    retryCatalogue.disabled = true;
    catalogueStatus.textContent = "Loading model catalogue…";
    try {
      const models = [];
      let offset = 0;
      while (true) {
        const page = await api(`/v1/models?limit=500&offset=${offset}`);
        models.push(...page.models);
        offset += page.models.length;
        if (offset >= page.total) break;
        if (page.models.length === 0) throw new Error("The model catalogue was incomplete.");
      }
      catalogue = models;
      updateModels();
      if (document.activeElement === retryCatalogue) model.focus();
      retryCatalogue.hidden = true;
      catalogueStatus.textContent = "";
    } catch (error) {
      matches.replaceChildren(new Option("Model catalogue unavailable"));
      catalogueStatus.textContent = `${error.message} You can still enter a model ID manually.`;
      retryCatalogue.hidden = false;
      retryCatalogue.disabled = false;
    }
  }

  function showIssues(issues) {
    let first;
    for (const { field, message } of issues) {
      if (!Object.hasOwn(labels, field) || invalid.has(field)) continue;
      const input = byId(field);
      const help = input.getAttribute("aria-describedby");
      const error = node("small", message, "error");
      error.id = `${field}-error`;
      input.after(error);
      input.setAttribute("aria-invalid", "true");
      input.setAttribute("aria-describedby", [help, error.id].filter(Boolean).join(" "));
      invalid.set(field, { input, help, error });
      first ??= input;
    }
    if (first?.closest("details")) first.closest("details").open = true;
    first?.focus();
    return Boolean(first);
  }

  function focusResult() {
    if (form.contains(document.activeElement) || document.activeElement === document.body) {
      byId("result-heading").focus();
    }
  }

  function clearIssues() {
    for (const { input, help, error } of invalid.values()) {
      input.removeAttribute("aria-invalid");
      if (help) input.setAttribute("aria-describedby", help);
      else input.removeAttribute("aria-describedby");
      error.remove();
    }
    invalid.clear();
    resultError.textContent = "";
  }

  function setBusy(busy) {
    calculate.setAttribute("aria-disabled", String(busy));
    calculate.textContent = busy ? "Calculating…" : "Calculate estimate";
    result.setAttribute("aria-busy", String(busy));
  }

  function resetResult() {
    pending?.abort();
    pending = undefined;
    setBusy(false);
    clearIssues();
    announcement.textContent = "";
    result.replaceChildren(node("p", "Calculate an estimate for these request details.", "empty"));
  }

  function chooseModel(id) {
    model.value = id;
    updateModels();
    resetResult();
    model.focus();
  }

  form.addEventListener("input", (event) => {
    if (event.target === matches) return;
    if (event.target === model) updateModels();
    resetResult();
  });
  matches.addEventListener("change", () => {
    useModel.disabled = !matches.value;
  });
  useModel.addEventListener("click", () => {
    if (matches.value) chooseModel(matches.value);
  });
  retryCatalogue.addEventListener("click", loadCatalogue);
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (pending) return;
    clearIssues();
    const { request, issues } = readRequest(new FormData(form));
    if (tier.selectedOptions[0]?.disabled) issues.push({ field: "serviceTier", message: "Choose a tier listed for this model." });
    if (issues.length) {
      result.replaceChildren();
      showIssues(issues);
      resultError.textContent = "Check the highlighted request details.";
      return;
    }
    const controller = new AbortController();
    pending = controller;
    result.replaceChildren(node("p", "Calculating…", "empty"));
    announcement.textContent = "Calculating estimate.";
    setBusy(true);
    try {
      const data = await api("/v1/estimate", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(request),
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      renderEstimate(result, data, request, chooseModel);
      announcement.textContent = data.status === "priced"
        ? `Estimated cost: ${totalLabel(data)} US dollars.` : `Unpriced. ${data.reason.message}`;
      focusResult();
    } catch (error) {
      if (controller.signal.aborted) return;
      result.replaceChildren();
      announcement.textContent = "";
      resultError.textContent = error.message;
      const issues = (error.issues ?? []).map(({ path, message }) => ({ field: path.replace(/^tokens\./, ""), message }));
      if (!showIssues(issues)) focusResult();
    } finally {
      if (pending === controller) {
        pending = undefined;
        setBusy(false);
      }
    }
  });

  byId("controls").disabled = false;
  void loadCatalogue();
}

if (typeof document !== "undefined") initialize();
