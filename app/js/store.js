// Shared state for both views, plus small helpers for reading the UN data.

export const CONTROL_YEARS = [2030, 2050, 2075, 2100];

// Keys used in index.json, and the names the simulator's overrides use.
export const SERIES = {
  tfr: { label: "Fertility rate", bridgeKey: "fertility", digits: 2, min: 0, max: 8 },
  lifeExp: { label: "Life expectancy", bridgeKey: "life_exp", digits: 1, min: 20, max: 100 },
  netMigration: { label: "Net migration", bridgeKey: "net_migration", digits: 0 },
};

const listeners = {};

export const store = {
  index: null,          // index.json
  byId: new Map(),      // ISO3 -> country record
  world: null,          // GeoJSON
  meta: null,           // from the simulator: mode, countries, startYear...
  simIndex: new Map(),  // ISO3 -> position in the simulator's country list
  mode: "un",           // "un": UN assumptions + edits, "model": the model's own forecast + edits
  edits: { un: {}, model: {} },  // per mode: ISO3 -> {series: [values at CONTROL_YEARS]}
  forecast: null,       // the model's own forecast: {years, fertility: {ISO3: [...]}, life_exp, net_migration}
  ensembleRuns: 20,
  focus: null,          // ISO3 shown in the country view
  result: null,         // latest deterministic run
  resultFocus: null,    // ISO3 whose pyramid is included in result
  quantiles: null,      // {iso, values: [5][T]} from the latest ensemble
  quantilesStale: false,
  dirty: false,         // true when edits or settings haven't been run yet
  pyramids: new Map(),  // ISO3 -> {male, female} history + UN projection
  status: { state: "loading", text: "Loading model…", detail: "" },
};

export function on(event, fn) {
  (listeners[event] ||= []).push(fn);
}

export function emit(event, data) {
  (listeners[event] || []).forEach((fn) => fn(data));
}

export function yearIndex(year) {
  return year - store.index.years[0];
}

export const lastHistoryYear = () => store.index.lastHistoryYear;

// UN value (history or projection) for a country, series and year.
export function unValue(country, key, year) {
  const arr = country[key];
  return arr ? arr[yearIndex(year)] : null;
}

export function isModelled(iso) {
  return store.simIndex.has(iso);
}

export function editsFor(iso, mode = store.mode) {
  return store.edits[mode][iso];
}

export function isEdited(iso, key, mode = store.mode) {
  const e = store.edits[mode][iso];
  return Boolean(e && e[key]);
}

// The model's own forecast for one country and series, as [year, value] pairs (or null).
export function forecastSeries(iso, key) {
  const f = store.forecast;
  const values = f && f[SERIES[key].bridgeKey] && f[SERIES[key].bridgeKey][iso];
  return values ? f.years.map((y, i) => [y, values[i]]) : null;
}

// The path the model uses when nothing is edited: the UN projection or the model's forecast.
export function baselineValue(iso, key, year, mode = store.mode) {
  if (mode === "model") {
    const s = forecastSeries(iso, key);
    const hit = s && s.find((d) => d[0] === year);
    return hit ? hit[1] : null;
  }
  return unValue(store.byId.get(iso), key, year);
}

export function hasBaseline(iso, key, mode = store.mode) {
  if (mode === "model") return Boolean(forecastSeries(iso, key));
  const c = store.byId.get(iso);
  return Boolean(c && c[key]);
}

// The control-point values currently in effect: the user's edits, or the baseline.
export function controlValues(iso, key, mode = store.mode) {
  const edited = store.edits[mode][iso] && store.edits[mode][iso][key];
  if (edited) return edited;
  return CONTROL_YEARS.map((y) => baselineValue(iso, key, y, mode));
}

// Yearly path from the last observed year through the control points (straight lines between).
export function pathFromControls(iso, key, fromYear, toYear, mode = store.mode) {
  const c = store.byId.get(iso);
  const last = lastHistoryYear();
  const xs = [last, ...CONTROL_YEARS];
  const ys = [unValue(c, key, last), ...controlValues(iso, key, mode)];
  const out = [];
  for (let y = fromYear; y <= toYear; y++) {
    let k = 0;
    while (k < xs.length - 2 && y > xs[k + 1]) k++;
    const t = (y - xs[k]) / (xs[k + 1] - xs[k]);
    out.push(ys[k] + Math.max(0, Math.min(1, t)) * (ys[k + 1] - ys[k]));
  }
  return out;
}

// What the model actually uses for a series, as [year, value] pairs from the last observed year.
export function currentPath(iso, key, mode = store.mode) {
  const last = lastHistoryYear();
  const c = store.byId.get(iso);
  if (isEdited(iso, key, mode)) {
    const v = pathFromControls(iso, key, last, 2100, mode);
    return v.map((x, i) => [last + i, x]);
  }
  if (mode === "model") {
    const s = forecastSeries(iso, key);
    return s ? [[last, unValue(c, key, last)], ...s.filter((d) => d[0] > last)] : null;
  }
  const out = [];
  for (let y = last; y <= 2100; y++) out.push([y, unValue(c, key, y)]);
  return out;
}

// Population for the map: UN history, then the simulation (or the UN projection if not modelled).
export function populationAt(iso, year) {
  const c = store.byId.get(iso);
  if (!c) return null;
  if (year <= lastHistoryYear()) return unValue(c, "pop", year);
  const r = store.result;
  if (r && store.simIndex.has(iso)) {
    const t = year - r.years[0];
    if (t >= 0 && t < r.years.length) return r.totals[t][store.simIndex.get(iso)];
  }
  return unValue(c, "pop", year);
}
