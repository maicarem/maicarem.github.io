"use strict";

/* Fleet Planner web client.
 * Shows saved solver runs instantly, and calls the live API (if configured and awake)
 * for custom changes, uploads and plain-language questions. All numbers shown come
 * from the solver output; this file only formats and draws them. */

const CONFIG = window.FLEET_PLANNER_CONFIG || {};
const params = new URLSearchParams(window.location.search);
const API = (params.get("api") || CONFIG.apiUrl || "").trim().replace(/\/+$/, "");

const COLORS = ["#08735c", "#3d63a8", "#c0602a", "#894986", "#00788c",
  "#a23a48", "#6c641c", "#465291", "#615c56", "#884100"];
const SAMPLES = [["feasible", "Standard"], ["infeasible", "Infeasible"], ["starter", "Starter"]];
const MAX_UPLOAD_BYTES = 1_000_000;
const WAKE_LIMIT_MS = 180_000;

const STATUS = {
  optimal: ["Optimal", "ok", "Proven lowest-cost plan."],
  feasible: ["Feasible", "ok", "A checked plan that meets every rule. Not proven to be the cheapest."],
  infeasible: ["Infeasible", "bad", "No plan can meet every rule."],
  timeout: ["Time limit hit", "warn", "The solver ran out of time before finding a plan. This does not prove none exists."],
  no_solution: ["No plan found", "warn", "The solver found no plan within its limits. This does not prove none exists."],
  error: ["Solver error", "bad", "The solver could not run on this input."],
};

const state = {
  sample: "feasible",
  saved: null,
  uploadName: null,
  problem: null,
  positions: [],
  baseline: null,
  baselineSource: null,
  comparison: null,
  comparisonSource: null,
  comparisonLabel: "",
  activePreset: null,
  view: "baseline",
  api: API ? "checking" : "offline",
  askEnabled: false,
  busy: false,
  message: null,
  focus: null,
  loadToken: 0,
};

/* ---------- small helpers ---------- */

const $ = (id) => document.getElementById(id);
const SVG_NS = "http://www.w3.org/2000/svg";

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  setAttrs(node, attrs);
  node.append(...children.flat().filter((c) => c !== null && c !== undefined && c !== false));
  return node;
}

function svg(tag, attrs = {}, ...children) {
  const node = document.createElementNS(SVG_NS, tag);
  setAttrs(node, attrs);
  node.append(...children.flat().filter((c) => c !== null && c !== undefined && c !== false));
  return node;
}

function setAttrs(node, attrs) {
  for (const [key, value] of Object.entries(attrs)) {
    if (value === null || value === undefined || value === false) continue;
    if (key === "text") node.textContent = value;
    else if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value === true ? "" : String(value));
  }
}

const money = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const dollars = (cents) => money.format(Math.abs(cents) / 100);
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const hasPlan = (result) => Boolean(result && result.objective !== null && result.objective !== undefined);
const vehicleColor = (id) => {
  const index = state.problem.vehicles.findIndex((v) => v.id === id);
  return COLORS[(index < 0 ? 0 : index) % COLORS.length];
};
const customerAt = (node) => state.problem.customers[node - 1];

function routeDistance(result) {
  if (!hasPlan(result)) return null;
  const d = state.problem.distance;
  let total = 0;
  for (const route of result.routes) {
    for (let i = 1; i < route.stops.length; i++) total += d[route.stops[i - 1].node][route.stops[i].node];
  }
  return total;
}

/* ---------- API ---------- */

class ApiError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function formatDetail(detail) {
  if (typeof detail === "string") return detail;
  if (Array.isArray(detail)) {
    return detail.slice(0, 4).map((issue) => {
      const where = (issue.loc || []).slice(1).join(".");
      return where ? `${where}: ${issue.msg}` : issue.msg;
    }).join(" · ");
  }
  return "";
}

async function callApi(path, body, timeoutMs = 90_000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(API + path, body === undefined
      ? { signal: controller.signal }
      : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: controller.signal });
    let data = null;
    try { data = await response.json(); } catch { /* non-JSON body */ }
    if (!response.ok) {
      throw new ApiError(response.status, formatDetail(data && data.detail) || `The solver answered with an error (${response.status}).`);
    }
    if (data === null) throw new ApiError(response.status, "The solver sent an unexpected answer.");
    return data;
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(0, error.name === "AbortError" ? "The solver took too long to answer." : "The solver could not be reached.");
  } finally {
    clearTimeout(timer);
  }
}

async function wakeApi() {
  if (!API) { setApi("offline"); return; }
  const started = Date.now();
  setApi("checking");
  while (Date.now() - started < WAKE_LIMIT_MS) {
    try {
      const health = await callApi("/health", undefined, 20_000);
      state.askEnabled = Boolean(health.ask_enabled);
      setApi("live");
      return;
    } catch {
      setApi("waking");
      await sleep(5_000);
    }
  }
  setApi("offline");
}

function setApi(next) {
  state.api = next;
  const pill = $("api-pill");
  pill.dataset.state = next;
  $("api-pill-text").textContent = {
    checking: "Checking solver…",
    waking: "Waking solver…",
    live: "Live solver",
    offline: "Saved results",
  }[next];
  pill.title = {
    checking: "Contacting the solver API.",
    waking: "The free server sleeps when idle. Waking it can take up to a minute.",
    live: "Changes are solved live by the API.",
    offline: "The live solver is unavailable. Quick what-ifs use saved solver runs.",
  }[next];
  const docs = $("docs-link");
  docs.hidden = !API;
  if (API) docs.href = `${API}/docs`;
  if (next === "live" && state.problem && !state.baseline && !state.sample) solveBaseline();
  renderControls();
}

/* ---------- layout from distances (classical multidimensional scaling) ---------- */

function symmetricEigen(matrix) {
  const n = matrix.length;
  const a = matrix.map((row) => row.slice());
  const v = Array.from({ length: n }, (_, i) => Array.from({ length: n }, (_, j) => (i === j ? 1 : 0)));
  let scale = 0;
  for (const row of a) for (const x of row) scale += x * x;
  for (let sweep = 0; sweep < 60; sweep++) {
    let off = 0;
    for (let p = 0; p < n; p++) for (let q = p + 1; q < n; q++) off += a[p][q] * a[p][q];
    if (off <= 1e-22 * scale || off === 0) break;
    for (let p = 0; p < n; p++) {
      for (let q = p + 1; q < n; q++) {
        if (Math.abs(a[p][q]) < 1e-300) continue;
        const theta = (a[q][q] - a[p][p]) / (2 * a[p][q]);
        const t = (theta >= 0 ? 1 : -1) / (Math.abs(theta) + Math.sqrt(theta * theta + 1));
        const c = 1 / Math.sqrt(t * t + 1);
        const s = t * c;
        for (let k = 0; k < n; k++) {
          const akp = a[k][p], akq = a[k][q];
          a[k][p] = c * akp - s * akq;
          a[k][q] = s * akp + c * akq;
        }
        for (let k = 0; k < n; k++) {
          const apk = a[p][k], aqk = a[q][k];
          a[p][k] = c * apk - s * aqk;
          a[q][k] = s * apk + c * aqk;
        }
        for (let k = 0; k < n; k++) {
          const vkp = v[k][p], vkq = v[k][q];
          v[k][p] = c * vkp - s * vkq;
          v[k][q] = s * vkp + c * vkq;
        }
      }
    }
  }
  return { values: a.map((row, i) => row[i]), vectors: v };
}

function stopPositions(distance) {
  const n = distance.length;
  const sym = distance.map((row, i) => row.map((x, j) => (x + distance[j][i]) / 2));
  if (!sym.some((row) => row.some((x) => x))) {
    return sym.map((_, i) => [Math.cos((2 * Math.PI * i) / n), Math.sin((2 * Math.PI * i) / n)]);
  }
  const sq = sym.map((row) => row.map((x) => x * x));
  const rowMean = sq.map((row) => row.reduce((s, x) => s + x, 0) / n);
  const allMean = rowMean.reduce((s, x) => s + x, 0) / n;
  const gram = sq.map((row, i) => row.map((x, j) => -0.5 * (x - rowMean[i] - rowMean[j] + allMean)));
  const { values, vectors } = symmetricEigen(gram);
  const order = values.map((value, index) => [value, index]).sort((x, y) => y[0] - x[0]).slice(0, 2);
  const axes = order.map(([value, index]) => {
    let column = vectors.map((row) => row[index]);
    const peak = column.reduce((best, x) => (Math.abs(x) > Math.abs(best) ? x : best), 0);
    if (peak < 0) column = column.map((x) => -x);
    const stretch = Math.sqrt(Math.max(value, 0));
    return column.map((x) => x * stretch);
  });
  while (axes.length < 2) axes.push(new Array(n).fill(0));
  return axes[0].map((x, i) => [x, axes[1][i]]);
}

/* ---------- data loading ---------- */

function checkShape(problem) {
  if (!problem || typeof problem !== "object") return "The file is not a routing JSON object.";
  const { customers, vehicles, distance, travel_minutes: travel, shift_minutes: shift } = problem;
  if (!Array.isArray(customers) || !customers.length) return "Add at least one customer.";
  if (!Array.isArray(vehicles) || !vehicles.length) return "Add at least one vehicle.";
  if (customers.length > 100 || vehicles.length > 30) return "Use at most 100 customers and 30 vehicles.";
  const size = customers.length + 1;
  for (const [name, matrix] of [["distance", distance], ["travel_minutes", travel]]) {
    if (!Array.isArray(matrix) || matrix.length !== size
      || matrix.some((row) => !Array.isArray(row) || row.length !== size || row.some((x) => !Number.isFinite(x)))) {
      return `${name} must be a ${size} × ${size} grid of numbers (depot first, then customers).`;
    }
  }
  if (!Number.isFinite(shift) || shift <= 0) return "Set shift_minutes to a positive whole number.";
  for (const c of customers) {
    if (!c || typeof c.id !== "string" || !c.window || !Number.isFinite(c.window.start) || !Number.isFinite(c.window.end)) {
      return "Each customer needs an id and a window with start and end.";
    }
  }
  if (vehicles.some((v) => !v || typeof v.id !== "string")) return "Each vehicle needs an id.";
  return null;
}

function setProblem(problem) {
  state.problem = problem;
  state.positions = stopPositions(problem.distance);
  state.baseline = null;
  state.baselineSource = null;
  state.comparison = null;
  state.comparisonSource = null;
  state.activePreset = null;
  state.view = "baseline";
  state.message = null;
  state.focus = null;
  buildCustomFields();
  buildAskExamples();
}

async function loadSample(key) {
  const token = ++state.loadToken;
  state.sample = key;
  state.uploadName = null;
  $("upload").value = "";
  renderSamplePicker();
  try {
    const response = await fetch(`data/${key}.json`);
    if (!response.ok) throw new Error(String(response.status));
    const bundle = await response.json();
    if (token !== state.loadToken) return;
    state.saved = bundle;
    setProblem(bundle.problem);
    state.baseline = bundle.baseline;
    state.baselineSource = "saved";
  } catch {
    if (token !== state.loadToken) return;
    state.saved = null;
    state.message = { error: true, headline: "The example data could not be loaded.", sub: "Refresh the page to try again." };
  }
  render();
}

async function loadUpload(file) {
  if (!file) return;
  const summary = $("data-summary");
  summary.classList.remove("error");
  if (file.size > MAX_UPLOAD_BYTES) {
    summary.classList.add("error");
    summary.textContent = "Use a JSON file under 1 MB.";
    return;
  }
  let problem;
  try {
    problem = JSON.parse(await file.text());
  } catch {
    summary.classList.add("error");
    summary.textContent = "That file is not valid JSON.";
    return;
  }
  const issue = checkShape(problem);
  if (issue) {
    summary.classList.add("error");
    summary.textContent = issue;
    return;
  }
  state.loadToken++;
  state.sample = null;
  state.saved = null;
  state.uploadName = file.name;
  setProblem(problem);
  renderSamplePicker();
  render();
  if (state.api === "live") solveBaseline();
}

/* ---------- actions ---------- */

function setBusy(busy) {
  state.busy = busy;
  $("results").setAttribute("aria-busy", String(busy));
  renderControls();
}

async function solveBaseline() {
  setBusy(true);
  state.message = { headline: "Solving the original plan…", sub: "This usually takes under a second." };
  renderSummary();
  try {
    const result = await callApi("/solve", state.problem);
    state.baseline = result;
    state.baselineSource = "live";
    state.message = null;
  } catch (error) {
    state.message = { error: true, headline: "The original plan could not be solved.", sub: error.message };
  } finally {
    setBusy(false);
    render();
  }
}

function presets() {
  if (state.saved) return state.saved.presets;
  const { vehicles } = state.problem;
  const list = [];
  if (vehicles.length > 1) {
    for (const v of vehicles) {
      list.push({ id: `${v.id}-out`, label: `${v.id} out of service`,
        change: { type: "set_vehicle_availability", vehicle_id: v.id, available: false } });
    }
    list.push({ id: "cap-1", label: "Only 1 vehicle", change: { type: "set_max_vehicles", max_vehicles: 1 } });
  }
  list.push({ id: "demand-15", label: "Demand +15%", change: { type: "scale_customer_demands", factor: 1.15, customer_ids: null } });
  list.push({ id: "demand-30", label: "Demand +30%", change: { type: "scale_customer_demands", factor: 1.3, customer_ids: null } });
  return list.slice(0, 8);
}

function presetScenario(preset) {
  if (preset.comparison) return preset.comparison.scenario;
  return { scenario_name: preset.id.replace(/[^A-Za-z0-9_-]/g, "_"), changes: [preset.change] };
}

async function runPreset(preset) {
  state.activePreset = preset.id;
  if (state.api === "live") {
    await runCompare(presetScenario(preset), preset.label, preset);
  } else if (preset.comparison) {
    showComparison(preset.comparison, "saved", preset.label);
  } else {
    state.message = { headline: "This change needs the live solver.", sub: "It is still waking up. Try again in a moment." };
    render();
  }
}

async function runCompare(scenario, label, preset = null) {
  setBusy(true);
  state.message = { headline: `Solving “${label}”…`, sub: "Solving the original and the changed problem with the same settings." };
  renderSummary();
  try {
    const comparison = await callApi("/compare", { problem: state.problem, scenario });
    showComparison(comparison, "live", label);
  } catch (error) {
    if (preset && preset.comparison) {
      showComparison(preset.comparison, "saved", label, `Live solver unavailable (${error.message}) — showing the saved run.`);
    } else {
      state.message = { error: true, headline: "That change could not be compared.", sub: error.message };
      render();
    }
  } finally {
    setBusy(false);
  }
}

async function runAsk(prompt) {
  setBusy(true);
  state.activePreset = null;
  state.message = { headline: "Reading your question…", sub: "The language model may only choose one of the five allowed changes." };
  renderSummary();
  try {
    const answer = await callApi("/ask", { problem: state.problem, prompt });
    if ("clarification" in answer) {
      state.message = { headline: "Can you be more specific?", sub: answer.clarification };
      render();
    } else {
      showComparison(answer, "live", `“${prompt.length > 60 ? `${prompt.slice(0, 57)}…` : prompt}”`);
    }
  } catch (error) {
    state.message = { error: true, headline: "That question could not be answered.", sub: error.message };
    render();
  } finally {
    setBusy(false);
  }
}

function showComparison(comparison, source, label, note = null) {
  state.comparison = comparison;
  state.comparisonSource = source;
  state.comparisonLabel = label;
  state.baseline = comparison.baseline;
  state.baselineSource = source;
  state.view = hasPlan(comparison.changed) ? (hasPlan(comparison.baseline) ? "both" : "scenario") : "baseline";
  state.message = note ? { note } : null;
  state.focus = null;
  render();
}

/* ---------- controls ---------- */

function renderSamplePicker() {
  const picker = $("sample-picker");
  picker.replaceChildren(...SAMPLES.map(([key, label]) => el("button", {
    type: "button", role: "radio", "aria-checked": String(state.sample === key), text: label,
    onclick: () => { if (state.sample !== key && !state.busy) loadSample(key); },
  })));
}

function renderDataSummary() {
  const summary = $("data-summary");
  summary.classList.remove("error");
  if (!state.problem) { summary.textContent = ""; return; }
  const { customers, vehicles, shift_minutes: shift, max_vehicles: cap } = state.problem;
  const name = state.uploadName || (state.saved ? state.saved.label : "");
  summary.replaceChildren(
    el("strong", { text: name }), " · ", plural(customers.length, "customer"), " · ",
    plural(vehicles.length, "vehicle"), ` · ${shift}-minute shift`,
    cap !== null && cap !== undefined ? ` · at most ${plural(cap, "vehicle")}` : "",
  );
}

function renderPresets() {
  const chips = $("preset-chips");
  if (!state.problem) { chips.replaceChildren(); return; }
  chips.replaceChildren(...presets().map((preset) => el("button", {
    type: "button", class: "chip", "aria-pressed": String(state.activePreset === preset.id),
    disabled: state.busy, text: preset.label, onclick: () => runPreset(preset),
  })));
  const hint = $("preset-hint");
  if (state.api === "live") hint.textContent = "Each click is solved live.";
  else if (state.saved) hint.textContent = `Saved solver runs from ${state.saved.saved_on}. Live solving starts when the solver is awake.`;
  else hint.textContent = "Uploaded data needs the live solver.";
}

function liveNote() {
  if (state.api === "live") return "";
  if (state.api === "offline") return API ? "The live solver is unavailable right now." : "No live solver is configured for this page.";
  return "Waiting for the live solver to wake up (free server, up to a minute)…";
}

function renderControls() {
  if (!state.problem) return;
  renderPresets();
  const live = state.api === "live";
  $("custom-run").disabled = !live || state.busy;
  $("custom-hint").textContent = live ? "" : liveNote();
  const askReady = live && state.askEnabled;
  $("ask-run").disabled = !askReady || state.busy;
  $("ask-text").disabled = !askReady;
  $("ask-hint").textContent = askReady ? "A language model turns your words into one allowed change; the solver does the rest."
    : live ? "Questions are switched off on this server (no language-model key). Use Quick or Custom instead." : liveNote();
  for (const button of $("sample-picker").querySelectorAll("button")) button.disabled = state.busy;
  $("custom-run").textContent = state.busy ? "Solving…" : "Compare";
  $("ask-run").textContent = state.busy ? "Solving…" : "Run what-if";
}

function option(value, label, selected = false) {
  return el("option", { value, text: label, selected });
}

function numberField(id, label, value, min, max, step = 1) {
  return el("label", { class: "field" }, el("span", { text: label }),
    el("input", { id, type: "number", value, min, max, step, required: true }));
}

function selectField(id, label, options, cls = "") {
  return el("label", { class: `field ${cls}` }, el("span", { text: label }), el("select", { id }, options));
}

function buildCustomFields() {
  const { vehicles, customers } = state.problem;
  const type = $("change-type").value;
  const box = $("change-fields");
  const vehicleOptions = () => vehicles.map((v) => option(v.id, v.id));
  const customerOptions = () => customers.map((c) => option(c.id, c.id));
  switch (type) {
    case "set_vehicle_availability":
      box.replaceChildren(selectField("f-vehicle", "Vehicle", vehicleOptions()),
        el("label", { class: "check" }, el("input", { id: "f-available", type: "checkbox" }), "Available"));
      break;
    case "set_max_vehicles":
      box.replaceChildren(numberField("f-max", "Maximum vehicles", Math.max(vehicles.length - 1, 0), 0, vehicles.length));
      break;
    case "scale_customer_demands":
      box.replaceChildren(
        selectField("f-who", "Customers", [option("", "All customers", true), ...customerOptions()]),
        numberField("f-factor", "Multiply demand by", 1.15, 0.01, 100, 0.05));
      break;
    case "set_vehicle_capacity": {
      box.replaceChildren(selectField("f-vehicle", "Vehicle", vehicleOptions()),
        numberField("f-capacity", "New capacity", vehicles[0].capacity, 1, 1_000_000));
      $("f-vehicle").addEventListener("change", (event) => {
        $("f-capacity").value = vehicles.find((v) => v.id === event.target.value).capacity;
      });
      break;
    }
    case "set_customer_time_window": {
      const first = customers[0].window;
      box.replaceChildren(selectField("f-customer", "Customer", customerOptions(), "wide"),
        numberField("f-start", "Opens (minute)", first.start, 0, 1_000_000),
        numberField("f-end", "Closes (minute)", first.end, 0, 1_000_000));
      $("f-customer").addEventListener("change", (event) => {
        const { window } = customers.find((c) => c.id === event.target.value);
        $("f-start").value = window.start;
        $("f-end").value = window.end;
      });
      break;
    }
    default:
      box.replaceChildren();
  }
}

function readCustomChange() {
  const type = $("change-type").value;
  const int = (id) => Number.parseInt($(id).value, 10);
  switch (type) {
    case "set_vehicle_availability": {
      const id = $("f-vehicle").value;
      const available = $("f-available").checked;
      return [{ type, vehicle_id: id, available }, `${id} ${available ? "available" : "out of service"}`];
    }
    case "set_max_vehicles": {
      const max = int("f-max");
      return [{ type, max_vehicles: max }, `At most ${plural(max, "vehicle")}`];
    }
    case "scale_customer_demands": {
      const who = $("f-who").value;
      const factor = Number($("f-factor").value);
      const pct = Math.round((factor - 1) * 100);
      return [{ type, factor, customer_ids: who ? [who] : null },
        `${who || "All"} demand ${pct >= 0 ? "+" : ""}${pct}%`];
    }
    case "set_vehicle_capacity": {
      const id = $("f-vehicle").value;
      const capacity = int("f-capacity");
      return [{ type, vehicle_id: id, capacity }, `${id} capacity ${capacity}`];
    }
    case "set_customer_time_window": {
      const id = $("f-customer").value;
      const start = int("f-start");
      const end = int("f-end");
      if (start > end) throw new Error("The window must open before it closes.");
      return [{ type, customer_id: id, start, end }, `${id} window ${start}–${end} min`];
    }
    default:
      throw new Error("Choose a change.");
  }
}

function buildAskExamples() {
  const { vehicles } = state.problem;
  const last = vehicles[vehicles.length - 1].id;
  const examples = [`What if ${last} is unavailable?`, "Increase all demand by 15%."];
  if (vehicles.length > 1) examples.splice(1, 0, `Use at most ${vehicles.length - 1} vehicles.`);
  $("ask-text").placeholder = examples[0];
  $("ask-examples").replaceChildren(...examples.map((text) => el("button", {
    type: "button", class: "chip", text, onclick: () => { $("ask-text").value = text; $("ask-text").focus(); },
  })));
}

/* ---------- results: summary and KPIs ---------- */

function sourceTag() {
  const result = state.comparison ? state.comparison.changed : state.baseline;
  const source = state.comparison ? state.comparisonSource : state.baselineSource;
  if (!result || !source) return null;
  if (source === "live") return `Solved live · ${Math.round(result.runtime_ms)} ms`;
  return `Saved run · ${state.saved ? state.saved.saved_on : ""}`;
}

function renderSummary() {
  const box = $("summary");
  box.classList.remove("is-error");
  let headline = "";
  let sub = "";
  const msg = state.message;
  if (msg && msg.headline) {
    headline = msg.headline;
    sub = msg.sub || "";
    if (msg.error) box.classList.add("is-error");
  } else if (state.comparison) {
    const { baseline, changed, cost_delta_cents: delta } = state.comparison;
    const label = state.comparisonLabel;
    if (delta !== null && delta !== undefined) {
      if (delta === 0) headline = `${label}: the cost stays the same`;
      else {
        const pct = baseline.objective ? ` (${delta > 0 ? "+" : "−"}${Math.abs(Math.round((delta / baseline.objective) * 100))}%)` : "";
        headline = `${label}: cost ${delta > 0 ? "rises" : "falls"} by ${dollars(delta)}${pct}`;
      }
      sub = `Vehicles used ${baseline.routes.length} → ${changed.routes.length} · ${STATUS[baseline.status][0]} → ${STATUS[changed.status][0]}`;
    } else if (hasPlan(baseline)) {
      headline = changed.status === "infeasible" ? `${label}: no plan works any more` : `${label}: the solver found no plan`;
      sub = changed.detail || STATUS[changed.status][2];
    } else if (hasPlan(changed)) {
      headline = `${label} fixes the plan: ${dollars(changed.objective)} with ${plural(changed.routes.length, "vehicle")}`;
      sub = "The original data has no workable plan; this change makes one possible.";
    } else {
      headline = changed.status === "infeasible" ? `${label}: still no workable plan` : `${label}: the solver found no plan`;
      sub = changed.detail || STATUS[changed.status][2];
    }
    if (msg && msg.note) sub = `${msg.note} ${sub}`;
  } else if (state.baseline) {
    const b = state.baseline;
    if (hasPlan(b)) {
      headline = `Original plan: ${dollars(b.objective)} using ${plural(b.routes.length, "vehicle")}`;
      sub = "Pick a change on the left to see what it does to cost and routes.";
    } else {
      headline = b.status === "infeasible" ? "The original data has no workable plan" : "The solver found no plan for the original data";
      sub = `${b.detail || STATUS[b.status][2]} Try a change on the left that relaxes a rule.`;
    }
  } else if (state.problem) {
    headline = "Waiting for the solver";
    sub = state.api === "live" ? "Solving…" : `${liveNote()} Uploaded data is solved live.`;
  } else {
    headline = "Loading…";
  }
  const tag = msg && msg.headline ? null : sourceTag();
  const text = el("div", {}, el("p", { class: "headline", text: headline }), sub ? el("p", { class: "sub", text: sub }) : null);
  box.replaceChildren(...(tag ? [text, el("span", { class: "tag", text: tag })] : [text]));
}

function deltaChip(before, after, unit = (x) => String(x)) {
  if (before === null || after === null || before === undefined || after === undefined) return null;
  const change = after - before;
  if (change === 0) return el("span", { class: "delta same", text: "no change" });
  return el("span", { class: `delta ${change > 0 ? "worse" : "better"}`, text: `${change > 0 ? "+" : "−"}${unit(Math.abs(change))}` });
}

function kpi(label, value, before = null, chip = null, extra = null) {
  return el("div", { class: "kpi" },
    el("div", { class: "label", text: label }),
    value !== null ? el("div", { class: "value" }, value, chip) : null,
    before !== null ? el("div", { class: "from" }, "was ", el("s", { text: before })) : null,
    extra);
}

function renderKpis() {
  const box = $("kpis");
  const base = state.baseline;
  if (!base) { box.replaceChildren(); return; }
  const now = state.comparison ? state.comparison.changed : base;
  const before = state.comparison ? base : null;
  const cost = (r) => (hasPlan(r) ? dollars(r.objective) : "—");
  const used = (r) => (hasPlan(r) ? r.routes.length : null);
  const dist = (r) => routeDistance(r);
  const [statusLabel, statusClass] = STATUS[now.status] || [now.status, "warn"];
  box.replaceChildren(
    kpi("Verified cost", cost(now), before ? cost(before) : null,
      before && hasPlan(before) && hasPlan(now) ? deltaChip(before.objective, now.objective, (x) => dollars(x)) : null),
    kpi("Vehicles used", used(now) ?? "—", before ? String(used(before) ?? "—") : null,
      before ? deltaChip(used(before), used(now)) : null),
    kpi("Total distance", dist(now) ?? "—", before ? String(dist(before) ?? "—") : null,
      before ? deltaChip(dist(before), dist(now)) : null),
    kpi("Solver status", null, null, null, el("span", { class: `status ${statusClass}`, text: statusLabel, title: STATUS[now.status]?.[2] || "" })),
  );
}

/* ---------- map ---------- */

const MAP_W = 800;
const MAP_H = 420;

function project() {
  const pts = state.positions;
  const xs = pts.map((p) => p[0]);
  const ys = pts.map((p) => -p[1]);
  const minX = Math.min(...xs), maxX = Math.max(...xs), minY = Math.min(...ys), maxY = Math.max(...ys);
  const pad = 46;
  const scale = Math.min((MAP_W - 2 * pad) / Math.max(maxX - minX, 1e-9), (MAP_H - 2 * pad) / Math.max(maxY - minY, 1e-9));
  const offX = (MAP_W - (maxX - minX) * scale) / 2;
  const offY = (MAP_H - (maxY - minY) * scale) / 2;
  return pts.map((_, i) => [offX + (xs[i] - minX) * scale, offY + (ys[i] - minY) * scale]);
}

function shownPlans() {
  const base = state.baseline;
  const changed = state.comparison ? state.comparison.changed : null;
  if (!changed || state.view === "baseline") return { main: base, ghost: null, mainName: "Original" };
  if (state.view === "scenario") return { main: changed, ghost: null, mainName: "What-if" };
  return { main: changed, ghost: hasPlan(base) ? base : null, mainName: "What-if" };
}

function routePath(points, route) {
  return route.stops.map((stop, i) => `${i ? "L" : "M"}${points[stop.node][0].toFixed(1)} ${points[stop.node][1].toFixed(1)}`).join(" ");
}

function arrows(points, route, color) {
  const marks = [];
  for (let i = 1; i < route.stops.length; i++) {
    const [x1, y1] = points[route.stops[i - 1].node];
    const [x2, y2] = points[route.stops[i].node];
    const length = Math.hypot(x2 - x1, y2 - y1);
    if (length < 26) continue;
    const angle = (Math.atan2(y2 - y1, x2 - x1) * 180) / Math.PI;
    const mx = (x1 + x2) / 2, my = (y1 + y2) / 2;
    marks.push(svg("path", { d: "M-5 -4 L4 0 L-5 4 Z", fill: color, transform: `translate(${mx.toFixed(1)} ${my.toFixed(1)}) rotate(${angle.toFixed(1)})`, "data-vehicle": route.vehicle_id, class: "route arrow" }));
  }
  return marks;
}

function visitIndex(result) {
  const visits = new Map();
  if (!hasPlan(result)) return visits;
  for (const route of result.routes) {
    for (const stop of route.stops) if (stop.node) visits.set(stop.node, { vehicle: route.vehicle_id, minute: stop.minute });
  }
  return visits;
}

function renderMap() {
  const map = $("map");
  map.setAttribute("viewBox", `0 0 ${MAP_W} ${MAP_H}`);
  map.classList.toggle("focus", Boolean(state.focus));
  if (!state.problem) { map.replaceChildren(); return; }
  const points = project();
  const { main, ghost, mainName } = shownPlans();
  const layers = [];
  if (ghost) {
    for (const route of ghost.routes) {
      layers.push(svg("path", { d: routePath(points, route), class: "route ghost", stroke: "#7d8f88", "data-vehicle": `ghost-${route.vehicle_id}` }));
    }
  }
  if (hasPlan(main)) {
    for (const route of main.routes) {
      const color = vehicleColor(route.vehicle_id);
      const hl = state.focus === route.vehicle_id ? " hl" : "";
      layers.push(svg("path", { d: routePath(points, route), class: `route${hl}`, stroke: color, "data-vehicle": route.vehicle_id }));
      for (const mark of arrows(points, route, color)) {
        if (hl) mark.classList.add("hl");
        layers.push(mark);
      }
    }
  }
  const mainVisits = visitIndex(main);
  const ghostVisits = visitIndex(ghost);
  const labelAll = state.problem.customers.length <= 30;
  const stops = state.problem.customers.map((customer, i) => {
    const node = i + 1;
    const [x, y] = points[node];
    const visit = mainVisits.get(node);
    const group = svg("g", {
      class: `stop${hasPlan(main) && !visit ? " unserved" : ""}`, tabindex: 0, role: "button",
      "aria-label": `${customer.id}${visit ? `, served by ${visit.vehicle} at minute ${visit.minute}` : ""}`,
      onmouseenter: (event) => showTip(event, node, mainVisits, ghostVisits, mainName),
      onfocus: (event) => showTip(event, node, mainVisits, ghostVisits, mainName),
      onmouseleave: hideTip, onblur: hideTip,
    }, svg("circle", { cx: x.toFixed(1), cy: y.toFixed(1), r: 6, style: visit ? `fill:${vehicleColor(visit.vehicle)}` : null }));
    if (labelAll) {
      group.append(svg("text", { class: "label", x: x.toFixed(1), y: (y + (node % 2 ? -11 : 19)).toFixed(1), "text-anchor": "middle", text: customer.id }));
    }
    return group;
  });
  const [dx, dy] = points[0];
  const depot = svg("g", {
    class: "stop", tabindex: 0, role: "button", "aria-label": "Depot",
    onmouseenter: (event) => showTip(event, 0), onfocus: (event) => showTip(event, 0), onmouseleave: hideTip, onblur: hideTip,
  },
  svg("rect", { class: "depot", x: (dx - 8).toFixed(1), y: (dy - 8).toFixed(1), width: 16, height: 16, rx: 2, transform: `rotate(45 ${dx.toFixed(1)} ${dy.toFixed(1)})` }),
  svg("text", { class: "label", x: dx.toFixed(1), y: (dy - 15).toFixed(1), "text-anchor": "middle", text: "Depot" }));
  map.replaceChildren(...layers, ...stops, depot);
}

function showTip(event, node, mainVisits = new Map(), ghostVisits = new Map(), mainName = "Plan") {
  const tip = $("tooltip");
  const wrap = tip.parentElement.getBoundingClientRect();
  const target = event.currentTarget.getBoundingClientRect();
  const lines = [];
  if (node === 0) {
    lines.push(el("b", { text: "Depot" }), el("br"), `Shift: 0–${state.problem.shift_minutes} min`);
  } else {
    const c = customerAt(node);
    lines.push(el("b", { text: c.id }), el("br"), `Demand ${c.demand} · service ${c.service_minutes} min`, el("br"),
      `Window ${c.window.start}–${c.window.end} min`);
    const visit = mainVisits.get(node);
    if (visit) lines.push(el("br"), `${mainName}: ${visit.vehicle}, starts at ${visit.minute} min`);
    const ghost = ghostVisits.get(node);
    if (ghost) lines.push(el("br"), `Original: ${ghost.vehicle}, starts at ${ghost.minute} min`);
  }
  tip.replaceChildren(...lines);
  tip.style.left = `${target.left + target.width / 2 - wrap.left}px`;
  tip.style.top = `${target.top - wrap.top}px`;
  tip.hidden = false;
}

function hideTip() { $("tooltip").hidden = true; }

function renderLegend() {
  const legend = $("legend");
  if (!state.problem) { legend.replaceChildren(); return; }
  const { main, ghost } = shownPlans();
  const items = [];
  if (hasPlan(main)) {
    for (const route of main.routes) {
      const id = route.vehicle_id;
      items.push(el("button", {
        type: "button", "aria-pressed": String(state.focus === id),
        title: "Highlight this route",
        onclick: () => { state.focus = state.focus === id ? null : id; renderMap(); renderLegend(); },
      }, el("span", { class: "swatch", style: `background:${vehicleColor(id)}` }), id,
      el("small", { text: `${route.stops.length - 2} stops` })));
    }
  }
  if (ghost) items.push(el("span", { class: "legend-ghost" }, el("span", { class: "swatch ghost" }), " Original routes"));
  if (!items.length && state.baseline) items.push(el("span", { class: "fine", text: "No routes to draw: there is no workable plan." }));
  legend.replaceChildren(...items);
}

function renderViewPicker() {
  const hasScenario = Boolean(state.comparison);
  for (const button of $("view-picker").querySelectorAll("button")) {
    const view = button.dataset.view;
    button.setAttribute("aria-checked", String(state.view === view));
    button.disabled = view !== "baseline" && !hasScenario;
  }
}

/* ---------- timeline ---------- */

function niceStep(span) {
  const raw = span / 6;
  const pow = 10 ** Math.floor(Math.log10(raw));
  return [1, 2, 5, 10].map((m) => m * pow).find((s) => s >= raw) || raw;
}

function timelineFor(title, result) {
  const shift = state.problem.shift_minutes;
  const pct = (minute) => `${Math.min(Math.max((minute / shift) * 100, 0), 100).toFixed(2)}%`;
  const block = el("section", { class: "tl-plan" }, el("h4", { text: title }));
  if (!hasPlan(result)) {
    block.append(el("p", { class: "tl-empty", text: `No schedule: ${(STATUS[result.status] || [result.status])[0].toLowerCase()}.` }));
    return block;
  }
  const grid = el("div", { class: "tl-grid" });
  const showLabels = state.problem.customers.length <= 20;
  for (const route of result.routes) {
    const color = vehicleColor(route.vehicle_id);
    const track = el("div", { class: "tl-track" });
    const first = route.stops[0].minute;
    const last = route.stops[route.stops.length - 1].minute;
    track.append(el("div", { class: "tl-travel", style: `left:${pct(first)};width:calc(${pct(last)} - ${pct(first)});background:${color}` }));
    for (const stop of route.stops) {
      if (!stop.node) continue;
      const c = customerAt(stop.node);
      const windowBand = el("div", { class: "tl-window", hidden: true,
        style: `left:${pct(c.window.start)};width:calc(${pct(c.window.end)} - ${pct(c.window.start)});background:${color}` });
      const end = stop.minute + c.service_minutes;
      const bar = el("div", {
        class: "tl-stop", tabindex: 0,
        title: `${c.id}: service ${stop.minute}–${end} min, window ${c.window.start}–${c.window.end} min`,
        style: `left:${pct(stop.minute)};width:calc(${pct(end)} - ${pct(stop.minute)});background:${color}`,
        onmouseenter: () => { windowBand.hidden = false; }, onmouseleave: () => { windowBand.hidden = true; },
        onfocus: () => { windowBand.hidden = false; }, onblur: () => { windowBand.hidden = true; },
      }, showLabels ? el("span", { text: c.id }) : null);
      track.append(windowBand, bar);
    }
    grid.append(el("div", { class: "tl-name" }, el("i", { style: `background:${color}` }), route.vehicle_id), track);
  }
  const step = niceStep(shift);
  const ticks = [];
  for (let m = 0; m < shift - step / 3; m += step) ticks.push(m);
  ticks.push(shift);
  grid.append(el("div", { class: "tl-axis", "aria-hidden": "true" },
    ticks.map((m) => el("span", { style: `left:${pct(m)}`, text: m === shift ? `${m} min` : String(m) }))));
  block.append(grid);
  return block;
}

function renderTimeline() {
  const box = $("timeline");
  if (!state.baseline) { box.replaceChildren(el("p", { class: "tl-empty", text: "The schedule appears once a plan is solved." })); return; }
  const parts = [timelineFor("Original plan", state.baseline)];
  if (state.comparison) parts.push(timelineFor(`What-if: ${state.comparisonLabel}`, state.comparison.changed));
  box.replaceChildren(...parts);
}

function renderRaw() {
  const payload = state.comparison
    ? { applied_change: state.comparison.scenario, original: state.comparison.baseline, what_if: state.comparison.changed, explanation: state.comparison.explanation }
    : { original: state.baseline };
  $("raw").textContent = JSON.stringify(payload, null, 2);
}

function render() {
  renderSamplePicker();
  renderDataSummary();
  renderControls();
  renderSummary();
  renderKpis();
  renderViewPicker();
  renderMap();
  renderLegend();
  renderTimeline();
  renderRaw();
}

/* ---------- wiring ---------- */

function setupTabs() {
  const tabs = [...document.querySelectorAll('[role="tab"]')];
  const select = (tab) => {
    for (const t of tabs) {
      const on = t === tab;
      t.setAttribute("aria-selected", String(on));
      t.tabIndex = on ? 0 : -1;
      $(t.getAttribute("aria-controls")).hidden = !on;
    }
  };
  tabs.forEach((tab, i) => {
    tab.addEventListener("click", () => select(tab));
    tab.addEventListener("keydown", (event) => {
      const move = { ArrowRight: 1, ArrowLeft: -1 }[event.key];
      if (!move) return;
      const next = tabs[(i + move + tabs.length) % tabs.length];
      select(next);
      next.focus();
    });
  });
}

function setup() {
  setupTabs();
  $("upload").addEventListener("change", (event) => loadUpload(event.target.files[0]));
  $("change-type").addEventListener("change", () => { if (state.problem) buildCustomFields(); });
  $("panel-custom").addEventListener("submit", (event) => {
    event.preventDefault();
    if (state.api !== "live" || state.busy) return;
    try {
      const [change, label] = readCustomChange();
      state.activePreset = null;
      runCompare({ scenario_name: "custom_change", changes: [change] }, label);
    } catch (error) {
      $("custom-hint").textContent = error.message;
    }
  });
  $("panel-ask").addEventListener("submit", (event) => {
    event.preventDefault();
    const prompt = $("ask-text").value.trim();
    if (prompt && state.api === "live" && state.askEnabled && !state.busy) runAsk(prompt);
  });
  for (const button of $("view-picker").querySelectorAll("button")) {
    button.addEventListener("click", () => {
      if (button.disabled) return;
      state.view = button.dataset.view;
      state.focus = null;
      renderViewPicker();
      renderMap();
      renderLegend();
    });
  }
  setApi(state.api);
  loadSample(state.sample);
  wakeApi();
}

setup();
