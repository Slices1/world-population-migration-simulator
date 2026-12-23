import {
  store, on, emit, SERIES, CONTROL_YEARS, unValue, controlValues, currentPath, forecastSeries,
  hasBaseline, isEdited, isModelled, lastHistoryYear,
} from "./store.js";
import { people, short, value as fmtValue } from "./format.js";

const d3 = window.d3;
const FIRST = 1950;
const LAST = 2100;

export class CountryView {
  constructor({ requestRun }) {
    this.requestRun = requestRun;
    this.iso = null;
    this.year = 2023;
    this.visible = false;
    this.popChart = new PopulationChart(this);
    this.pyramid = new Pyramid(this);
    this.assumptions = Object.keys(SERIES).map((key) => new AssumptionChart(this, key));

    d3.selectAll("[data-mode]").on("click", (e) => {
      store.mode = e.currentTarget.dataset.mode;
      d3.selectAll("[data-mode]").classed("active", function () { return this.dataset.mode === store.mode; });
      this.render();
      emit("settings");
    });
    d3.select("#ensemble-runs").on("change", (e) => {
      store.ensembleRuns = +e.target.value;
      if (!store.ensembleRuns) store.quantiles = null;
      emit("settings");
      this.render();
    });
    d3.select("#run-sim").on("click", () => {
      if (this.requestRun) this.requestRun();
    });
    d3.select("#reset-all").on("click", () => {
      delete store.edits[store.mode][this.iso];
      this.render();
      emit("editEnd");
    });
    on("result", () => { if (this.visible) this.renderResults(); });
    on("meta", () => { if (this.visible) this.render(); });
    on("forecast", () => {
      this.assumptions.forEach((a) => a.resetDomain());
      if (this.visible) this.render();
    });
  }

  show(iso) {
    const changed = iso !== this.iso;
    this.iso = iso;
    this.visible = true;
    if (changed) {
      this.setYear(Math.max(this.year, 2023));
      this.assumptions.forEach((a) => a.resetDomain());
    }
    this.loadPyramid(iso);
    this.render();
  }

  hide() {
    this.visible = false;
    this.pyramid.stop();
  }

  async loadPyramid(iso) {
    if (store.pyramids.has(iso)) return;
    const data = await d3.json(`assets/data/pyramids/${iso}.json`);
    store.pyramids.set(iso, data);
    if (this.iso === iso) this.pyramid.render();
  }

  get country() {
    return store.byId.get(this.iso);
  }

  setYear(year) {
    this.year = year;
    d3.select("#pyramid-slider").property("value", year);
    d3.select("#pyramid-year").text(year);
    this.pyramid.render();
    this.popChart.markYear(year);
  }

  // Simulated total population for this country, by year, from the latest run.
  simSeries() {
    const r = store.result;
    if (!r || !isModelled(this.iso)) return null;
    const i = store.simIndex.get(this.iso);
    return r.years.map((y, t) => [y, r.totals[t][i]]);
  }

  render() {
    if (!this.visible || !this.iso) return;
    const c = this.country;
    d3.select("#country-name").text(c.name);
    document.title = `${c.name} – Population Simulator`;
    const modelled = isModelled(this.iso);
    const note = !store.meta ? "The model is loading; the charts show UN data until it is ready."
      : !modelled ? `${c.name} is not simulated (no migration data), so only the UN projection is shown.`
      : store.mode === "model" ? "The model runs on its own fitted forecasts of fertility, life expectancy and migration. Drag the points to change them; Reset returns to the model's forecast. The whole world is re-simulated."
      : "The model runs on the UN's projected fertility, life expectancy and migration. Drag the points to change them; Reset returns to the UN projection. The whole world is re-simulated.";
    d3.select("#country-note").text(note);
    d3.select("#reset-all").property("disabled", !store.edits[store.mode][this.iso]);
    this.renderAssumptionLegend();
    this.assumptions.forEach((a) => a.render());
    this.renderResults();
  }

  renderAssumptionLegend() {
    const keys = [
      `<span class="key"><span class="line" style="border-color:var(--history)"></span>UN estimates</span>`,
      `<span class="key"><span class="line dashed" style="border-color:var(--un)"></span>UN projection</span>`,
    ];
    if (store.forecast && isModelled(this.iso)) {
      keys.push(`<span class="key"><span class="line dotted" style="border-color:var(--forecast)"></span>Model's own forecast</span>`);
    }
    keys.push(`<span class="key"><span class="line" style="border-color:var(--sim)"></span>Used in the simulation (drag the points)</span>`);
    d3.select("#assumption-legend").html(keys.join(""));
  }

  renderResults() {
    if (!this.visible) return;
    this.popChart.render();
    this.pyramid.render();
    this.renderSummary();
  }

  renderSummary() {
    const c = this.country;
    const now = unValue(c, "pop", lastHistoryYear());
    const un2100 = unValue(c, "pop", LAST);
    const sim = this.simSeries();
    let html = `Population in ${lastHistoryYear()}: <strong>${people(now)}</strong>.`;
    if (sim) {
      const last = sim[sim.length - 1][1];
      html += ` In 2100: <strong>${people(last)}</strong> projected by the model (UN: ${people(un2100)}).`;
    } else {
      html += ` UN projection for 2100: <strong>${people(un2100)}</strong>.`;
    }
    d3.select("#country-summary").html(html);
  }
}

// ------------------------------------------------------------------ population chart

class PopulationChart {
  constructor(view) {
    this.view = view;
    this.W = 720; this.H = 330;
    this.m = { top: 14, right: 18, bottom: 26, left: 58 };
    this.svg = d3.select("#pop-chart").attr("viewBox", `0 0 ${this.W} ${this.H}`);
    this.x = d3.scaleLinear().domain([FIRST, LAST]).range([this.m.left, this.W - this.m.right]);
    this.y = d3.scaleLinear().range([this.H - this.m.bottom, this.m.top]);
    this.gGrid = this.svg.append("g").attr("class", "grid");
    this.gx = this.svg.append("g").attr("class", "axis").attr("transform", `translate(0,${this.H - this.m.bottom})`);
    this.gy = this.svg.append("g").attr("class", "axis").attr("transform", `translate(${this.m.left},0)`);
    this.divider = this.svg.append("line").attr("class", "divider");
    this.dividerLabels = this.svg.append("g");
    this.band95 = this.svg.append("path").attr("class", "band95");
    this.band80 = this.svg.append("path").attr("class", "band80");
    this.unLine = this.svg.append("path").attr("class", "un");
    this.histLine = this.svg.append("path").attr("class", "history");
    this.simLine = this.svg.append("path").attr("class", "sim");
    this.rule = this.svg.append("line").attr("class", "hover-rule").attr("y1", this.m.top).attr("y2", this.H - this.m.bottom);
    this.tooltip = d3.select("#pop-tooltip");
    this.svg.append("rect").attr("fill", "transparent")
      .attr("x", this.m.left).attr("y", this.m.top)
      .attr("width", this.W - this.m.left - this.m.right).attr("height", this.H - this.m.top - this.m.bottom)
      .on("mousemove", (e) => this.hover(e))
      .on("mouseleave", () => this.tooltip.attr("hidden", true))
      .on("click", (e) => this.view.setYear(this.yearAt(e)));
    this.renderLegend();
  }

  yearAt(event) {
    const [mx] = d3.pointer(event, this.svg.node());
    return Math.max(FIRST, Math.min(LAST, Math.round(this.x.invert(mx))));
  }

  data() {
    const c = this.view.country;
    const last = lastHistoryYear();
    const hist = d3.range(FIRST, last + 1).map((y) => [y, unValue(c, "pop", y)]);
    const un = d3.range(last, LAST + 1).map((y) => [y, unValue(c, "pop", y)]);
    let sim = this.view.simSeries();
    if (sim) sim = [[last, unValue(c, "pop", last)], ...sim.filter(([y]) => y > last)];
    const q = store.quantiles && store.quantiles.iso === this.view.iso && isModelled(this.view.iso)
      ? store.quantiles : null;
    let bands = null;
    if (q) {
      bands = q.years.map((y, t) => ({ y, q: q.values.map((row) => row[t]) })).filter((d) => d.y >= last);
    }
    return { hist, un, sim, bands };
  }

  render() {
    const { hist, un, sim, bands } = this.data();
    const all = [...hist, ...un, ...(sim || [])].map((d) => d[1]);
    if (bands) bands.forEach((b) => all.push(b.q[4]));
    this.y.domain([0, (d3.max(all) || 1) * 1.08]).nice();
    const x = this.x, y = this.y;
    const innerW = this.W - this.m.left - this.m.right;
    this.gGrid.call(d3.axisLeft(y).ticks(5).tickSize(-innerW).tickFormat(""))
      .attr("transform", `translate(${this.m.left},0)`);
    this.gx.call(d3.axisBottom(x).tickValues(d3.range(1950, 2101, 25)).tickFormat(d3.format("d")));
    this.gy.call(d3.axisLeft(y).ticks(5).tickFormat(short));

    const last = lastHistoryYear();
    this.divider.attr("x1", x(last)).attr("x2", x(last)).attr("y1", this.m.top).attr("y2", this.H - this.m.bottom);
    this.dividerLabels.selectAll("text").data([["Estimates", -6, "end"], ["Projections", 6, "start"]])
      .join("text").attr("class", "divider-label").attr("x", (d) => x(last) + d[1]).attr("y", this.m.top + 10)
      .attr("text-anchor", (d) => d[2]).text((d) => d[0]);

    const line = d3.line().defined((d) => d[1] != null).x((d) => x(d[0])).y((d) => y(d[1]));
    this.histLine.attr("d", line(hist));
    this.unLine.attr("d", line(un));
    this.simLine.attr("d", sim ? line(sim) : null);
    if (bands) {
      const area = (lo, hi) => d3.area().x((d) => x(d.y)).y0((d) => y(d.q[lo])).y1((d) => y(d.q[hi]))(bands);
      this.band95.attr("d", area(0, 4)).classed("stale", store.quantilesStale);
      this.band80.attr("d", area(1, 3)).classed("stale", store.quantilesStale);
    } else {
      this.band95.attr("d", null);
      this.band80.attr("d", null);
    }
    this.markYear(this.view.year);
    this.renderLegend(Boolean(sim), Boolean(bands));
  }

  markYear(year) {
    this.rule.attr("x1", this.x(year)).attr("x2", this.x(year));
  }

  renderLegend(hasSim = false, hasBands = false) {
    const keys = [
      `<span class="key"><span class="line" style="border-color:var(--history)"></span>UN estimates</span>`,
      `<span class="key"><span class="line dashed" style="border-color:var(--un)"></span>UN projection</span>`,
    ];
    if (hasSim) keys.push(`<span class="key"><span class="line" style="border-color:var(--sim)"></span>Model projection</span>`);
    if (hasBands) keys.push(`<span class="key"><span class="band"></span>80% and 95% ranges (${store.quantiles.values.length && store.lastTiming?.ensembleRuns || store.ensembleRuns} runs)</span>`);
    d3.select("#pop-legend").html(keys.join(""));
  }

  hover(event) {
    const year = this.yearAt(event);
    const { hist, un, sim, bands } = this.data();
    const at = (series) => series && (series.find((d) => d[0] === year) || [])[1];
    const rows = [];
    if (year <= lastHistoryYear()) rows.push(["UN estimate", at(hist), "var(--history)"]);
    else {
      rows.push(["UN projection", at(un), "var(--un)"]);
      if (sim) rows.push(["Model", at(sim), "var(--sim)"]);
    }
    let html = `<strong>${year}</strong><table>` + rows.map(([k, v, col]) =>
      `<tr><td><span class="swatch" style="background:${col}"></span>${k}</td><td class="num">${people(v)}</td></tr>`).join("") + "</table>";
    const b = bands && bands.find((d) => d.y === year);
    if (b && year > lastHistoryYear()) html += `<span class="muted">80% range: ${short(b.q[1])} – ${short(b.q[3])}</span>`;
    const box = this.svg.node().parentNode.getBoundingClientRect();
    const [mx, my] = [event.clientX - box.left, event.clientY - box.top];
    this.tooltip.attr("hidden", null).html(html)
      .style("left", `${Math.min(mx + 14, box.width - 200)}px`).style("top", `${my + 10}px`);
    this.markYear(year);
    if (!this.view.pyramid.playing) {
      this.view.year = year;
      d3.select("#pyramid-slider").property("value", year);
      d3.select("#pyramid-year").text(year);
      this.view.pyramid.render();
    }
  }
}

// ------------------------------------------------------------------ population pyramid

class Pyramid {
  constructor(view) {
    this.view = view;
    this.W = 420; this.H = 330;
    this.m = { top: 8, right: 10, bottom: 24, left: 10 };
    this.mid = 34;   // gap in the middle for age labels
    this.svg = d3.select("#pyramid").attr("viewBox", `0 0 ${this.W} ${this.H}`);
    this.gAxis = this.svg.append("g").attr("class", "axis").attr("transform", `translate(0,${this.H - this.m.bottom})`);
    this.gMale = this.svg.append("g");
    this.gFemale = this.svg.append("g");
    this.gOutline = this.svg.append("g");
    this.gLabels = this.svg.append("g");
    this.playing = null;
    d3.select("#pyramid-slider").on("input", (e) => { this.stop(); this.view.setYear(+e.target.value); });
    d3.select("#pyramid-play").on("click", () => (this.playing ? this.stop() : this.play()));
  }

  play() {
    if (this.view.year >= LAST) this.view.setYear(FIRST);
    d3.select("#pyramid-play").text("❚❚");
    this.playing = d3.interval(() => {
      if (this.view.year >= LAST) return this.stop();
      this.view.setYear(this.view.year + 1);
    }, 110);
  }

  stop() {
    if (!this.playing) return;
    this.playing.stop();
    this.playing = null;
    d3.select("#pyramid-play").text("▶");
  }

  simAt(year) {
    const r = store.result;
    if (!r || !r.pyramid || !isModelled(this.view.iso) || store.resultFocus !== this.view.iso) return null;
    const t = year - r.years[0];
    if (t < 0 || t >= r.years.length) return null;
    return { male: r.pyramid.male[t], female: r.pyramid.female[t] };
  }

  render() {
    const iso = this.view.iso;
    const un = store.pyramids.get(iso);
    if (!un) return;
    const year = this.view.year;
    const t = year - FIRST;
    const unYear = { male: un.male[t], female: un.female[t] };
    const isFuture = year > lastHistoryYear();
    const sim = isFuture ? this.simAt(year) : null;
    const bars = sim || unYear;

    // Fixed scale across all years so bars move as the slider plays.
    let max = d3.max([...un.male.flat(), ...un.female.flat()]);
    const r = store.result;
    if (r && r.pyramid && store.resultFocus === iso) max = Math.max(max, d3.max([...r.pyramid.male.flat(), ...r.pyramid.female.flat()]));
    const half = (this.W - this.m.left - this.m.right - this.mid) / 2;
    const cx = this.m.left + half + this.mid / 2;
    const xr = d3.scaleLinear().domain([0, max * 1.05]).range([0, half]);
    const bands = store.index.bands;
    const yb = d3.scaleBand().domain(d3.range(bands.length).reverse())
      .range([this.m.top, this.H - this.m.bottom]).paddingInner(0.12);

    const cls = isFuture && sim ? "" : " bar-history";
    this.gMale.selectAll("rect").data(bars.male).join("rect")
      .attr("class", "bar-male" + cls)
      .attr("x", (v) => cx - this.mid / 2 - xr(v)).attr("width", (v) => xr(v))
      .attr("y", (_, i) => yb(i)).attr("height", yb.bandwidth());
    this.gFemale.selectAll("rect").data(bars.female).join("rect")
      .attr("class", "bar-female" + cls)
      .attr("x", cx + this.mid / 2).attr("width", (v) => xr(v))
      .attr("y", (_, i) => yb(i)).attr("height", yb.bandwidth());

    // UN projection outline, so the model can be compared with it.
    const outline = (values, side) => {
      let d = "";
      values.forEach((v, i) => {
        const x = side < 0 ? cx - this.mid / 2 - xr(v) : cx + this.mid / 2 + xr(v);
        d += `${i ? "L" : "M"}${x},${yb(i) + yb.bandwidth()}L${x},${yb(i)}`;
      });
      return d;
    };
    const showOutline = isFuture && sim;
    this.gOutline.selectAll("path").data(showOutline ? [[unYear.male, -1], [unYear.female, 1]] : [])
      .join("path").attr("class", "un-outline").attr("d", ([v, s]) => outline(v, s));

    this.gLabels.selectAll("text").data(bands).join("text")
      .attr("class", "pyr-label").attr("x", cx).attr("text-anchor", "middle")
      .attr("y", (_, i) => yb(i) + yb.bandwidth() / 2 + 4)
      .text((b, i) => (i % 2 === 0 ? b.replace("-", "–") : ""));

    const ticks = xr.ticks(3).filter((v) => v > 0);
    this.gAxis.selectAll("text").data([...ticks.map((v) => [v, -1]), ...ticks.map((v) => [v, 1])])
      .join("text").attr("text-anchor", "middle").attr("y", 16)
      .attr("x", ([v, s]) => (s < 0 ? cx - this.mid / 2 - xr(v) : cx + this.mid / 2 + xr(v)))
      .text(([v]) => short(v));

    const src = !isFuture ? "UN estimate"
      : sim ? "Model projection; dashed outline: UN projection" : "UN projection";
    d3.select("#pyramid-legend").html(
      `<span class="key"><span class="swatch" style="background:var(--male)"></span>Male</span>` +
      `<span class="key"><span class="swatch" style="background:var(--female)"></span>Female</span>` +
      `<span class="key">${src}</span>`);
  }
}

// ------------------------------------------------------------------ draggable assumption charts

class AssumptionChart {
  constructor(view, key) {
    this.view = view;
    this.key = key;
    this.spec = SERIES[key];
    this.card = d3.select(`.assumption[data-series="${key}"]`);
    this.W = 380; this.H = 210;
    this.m = { top: 12, right: 14, bottom: 24, left: key === "netMigration" ? 50 : 36 };
    this.svg = this.card.select("svg").attr("viewBox", `0 0 ${this.W} ${this.H}`);
    this.x = d3.scaleLinear().domain([FIRST, LAST]).range([this.m.left, this.W - this.m.right]);
    this.y = d3.scaleLinear().range([this.H - this.m.bottom, this.m.top]);
    this.gGrid = this.svg.append("g").attr("class", "grid");
    this.gx = this.svg.append("g").attr("class", "axis").attr("transform", `translate(0,${this.H - this.m.bottom})`);
    this.gy = this.svg.append("g").attr("class", "axis").attr("transform", `translate(${this.m.left},0)`);
    this.divider = this.svg.append("line").attr("class", "divider");
    this.unLine = this.svg.append("path").attr("class", "un");
    this.forecastLine = this.svg.append("path").attr("class", "forecast");
    this.histLine = this.svg.append("path").attr("class", "history");
    this.simLine = this.svg.append("path").attr("class", "sim");
    this.gHandles = this.svg.append("g");
    this.label = this.svg.append("text").attr("class", "handle-label").attr("text-anchor", "middle");
    this.offNote = this.svg.append("text").attr("class", "off-note").attr("text-anchor", "end");
    this.card.select(".reset").on("click", () => {
      const edits = store.edits[store.mode];
      if (edits[this.view.iso]) {
        delete edits[this.view.iso][this.key];
        if (!Object.keys(edits[this.view.iso]).length) delete edits[this.view.iso];
      }
      this.resetDomain();
      this.view.render();
      emit("editEnd");
    });
  }

  get editable() {
    return Boolean(store.meta) && isModelled(this.view.iso) && hasBaseline(this.view.iso, this.key);
  }

  resetDomain() {
    this.domain = null;
  }

  computeDomain() {
    const c = this.view.country;
    const vals = (c[this.key] || []).filter((v) => v != null);
    const fc = forecastSeries(this.view.iso, this.key);
    if (fc) fc.forEach((d) => vals.push(d[1]));
    if (!vals.length) return [0, 1];
    const lo = d3.min(vals), hi = d3.max(vals);
    if (this.key === "tfr") return [0, Math.max(4, Math.ceil(hi * 1.25))];
    if (this.key === "lifeExp") return [Math.max(10, Math.floor((lo - 8) / 5) * 5), Math.min(105, Math.max(90, Math.ceil((hi + 6) / 5) * 5))];
    const a = Math.max(Math.abs(lo), Math.abs(hi), 1000) * 1.4;
    return [-a, a];
  }

  render() {
    const c = this.view.country;
    if (!c) return;
    if (!this.domain) this.domain = this.computeDomain();
    this.y.domain(this.domain);
    const x = this.x, y = this.y;
    const editable = this.editable;
    this.card.classed("disabled", !editable);
    this.card.select(".reset").property("disabled", !isEdited(this.view.iso, this.key));

    const innerW = this.W - this.m.left - this.m.right;
    const fmtAxis = this.key === "netMigration" ? short : d3.format("~g");
    this.gGrid.call(d3.axisLeft(y).ticks(4).tickSize(-innerW).tickFormat("")).attr("transform", `translate(${this.m.left},0)`);
    this.gx.call(d3.axisBottom(x).tickValues([1950, 2000, 2050, 2100]).tickFormat(d3.format("d")));
    this.gy.call(d3.axisLeft(y).ticks(4).tickFormat(fmtAxis));

    const last = lastHistoryYear();
    this.divider.attr("x1", x(last)).attr("x2", x(last)).attr("y1", this.m.top).attr("y2", this.H - this.m.bottom);
    const line = d3.line().defined((d) => d[1] != null).x((d) => x(d[0])).y((d) => y(Math.max(this.domain[0], Math.min(this.domain[1], d[1]))));
    this.histLine.attr("d", line(d3.range(FIRST, last + 1).map((yr) => [yr, unValue(c, this.key, yr)])));
    this.unLine.attr("d", line(d3.range(last, LAST + 1).map((yr) => [yr, unValue(c, this.key, yr)])));
    const fc = isModelled(this.view.iso) ? forecastSeries(this.view.iso, this.key) : null;
    this.forecastLine.attr("d", fc ? line([[last, unValue(c, this.key, last)], ...fc.filter((d) => d[0] > last)]) : null);

    if (!editable) {
      this.simLine.attr("d", null);
      this.gHandles.selectAll("*").remove();
      this.label.text("");
      const msg = !store.meta ? ""
        : !isModelled(this.view.iso) ? "Not simulated"
        : store.mode === "model" && !store.forecast ? "Loading the model's forecast…"
        : store.mode === "model" ? "The simulator doesn't report this rate"
        : "";
      this.offNote.attr("x", this.W - this.m.right - 4).attr("y", this.m.top + 12).text(msg);
      return;
    }
    this.offNote.text("");
    const path = currentPath(this.view.iso, this.key);
    this.simLine.attr("d", path ? line(path) : null);

    const points = controlValues(this.view.iso, this.key).map((v, i) => ({ year: CONTROL_YEARS[i], v, i }));
    const g = this.gHandles.selectAll("g.handle-group").data(points).join((enter) => {
      const gg = enter.append("g").attr("class", "handle-group");
      gg.append("circle").attr("class", "handle-hit").attr("r", 14);
      gg.append("circle").attr("class", "handle").attr("r", 6);
      return gg;
    });
    g.attr("transform", (d) => `translate(${x(d.year)},${y(d.v)})`)
      .attr("tabindex", 0).attr("role", "slider")
      .attr("aria-label", (d) => `${this.spec.label} in ${d.year}`)
      .attr("aria-valuenow", (d) => d.v);
    g.call(d3.drag()
      .subject((e, d) => ({ x: x(d.year), y: y(controlValues(this.view.iso, this.key)[d.i]) }))
      .on("start", (e, d) => { d3.select(e.sourceEvent.target.parentNode).select(".handle").classed("dragging", true); this.showLabel(d); })
      .on("drag", (e, d) => this.dragTo(d, e.y, false))
      .on("end", (e, d) => {
        d3.select(e.sourceEvent.target.parentNode).select(".handle").classed("dragging", false);
        this.label.text("");
        emit("editEnd");
      }));
    g.on("keydown", (e, d) => {
      const step = this.key === "tfr" ? 0.05 : this.key === "lifeExp" ? 0.5 : (this.domain[1] - this.domain[0]) / 100;
      if (e.key === "ArrowUp" || e.key === "ArrowDown") {
        e.preventDefault();
        this.setValue(d.i, d.v + (e.key === "ArrowUp" ? step : -step));
        emit("editEnd");
      }
    });
  }

  dragTo(d, py, final) {
    const v = this.y.invert(Math.max(this.m.top, Math.min(this.H - this.m.bottom, py)));
    this.setValue(d.i, v);
    this.showLabel({ ...d, v });
    if (!final) emit("edit");
  }

  setValue(i, v) {
    const iso = this.view.iso;
    const vals = controlValues(iso, this.key).slice();
    const [lo, hi] = this.domain;
    vals[i] = Math.max(lo, Math.min(hi, v));
    if (this.key === "tfr") vals[i] = Math.max(0, vals[i]);
    const edits = store.edits[store.mode];
    edits[iso] ||= {};
    edits[iso][this.key] = vals;
    d3.select("#reset-all").property("disabled", false);
    this.render();
  }

  showLabel(d) {
    const vals = controlValues(this.view.iso, this.key);
    const v = vals[d.i];
    this.label.attr("x", this.x(d.year)).attr("y", this.y(v) - 12).text(fmtValue(this.key, v));
    const x = this.x(d.year);
    this.label.attr("text-anchor", x > this.W - 40 ? "end" : "middle");
  }
}
