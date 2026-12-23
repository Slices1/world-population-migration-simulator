import { store, on, populationAt, lastHistoryYear } from "./store.js";
import { people, percent } from "./format.js";

const d3 = window.d3;
const W = 960;
const H = 500;

// Migration arcs: the same scales every year, so arcs visibly grow and shrink as the map plays.
const MIN_FLOW = 5000;       // smaller flows are not drawn
const MAX_ARCS = 400;
const FLOW_MAX = 800000;     // flows this large get the thickest, most opaque arcs
const arcWidth = d3.scaleSqrt().domain([MIN_FLOW, FLOW_MAX]).range([0.5, 9]).clamp(true);
const arcOpacity = d3.scaleSqrt().domain([MIN_FLOW, FLOW_MAX]).range([0.14, 0.92]).clamp(true);
const BANDED_ARCS = 50;      // the largest flows get soft bands drifting from origin to destination
const BAND = { length: 7, gap: 26, speed: 15 };   // in map units; speed per second
// Zooming in, arcs shrink relative to the map but grow on screen (by zoom^(1 - ARC_SHRINK)), so they
// stay easy to hover. ARC_SHRINK = 1 would keep them the same on-screen width at every zoom.
const MAX_ZOOM = 40;
const ARC_SHRINK = 0.6;
// Arcs always taper to fine points at both ends. Zoomed out the taper runs along the whole arc;
// zooming in, it squeezes up to the very ends, so the big flows stay thick (easy to spot and hover)
// right up to the country. TAPER is the exponent of the width profile: lower = sharper ends.
const TAPER_FADE = [1.5, 10];   // zoom where the taper starts to squeeze, and where it is fully squeezed
const TAPER = [0.9, 0.12];      // exponent zoomed out, and fully zoomed in
const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

// Map colours chosen so the green arcs stand out: cool lavender-to-indigo for population,
// orange (shrinking) to purple (growing) for change.
const popColours = d3.interpolateRgbBasis(["#f4f2f8", "#cdd3ea", "#8e9fcf", "#4f62a3", "#26326b", "#141b3d"]);
const changeColours = (t) => d3.interpolatePuOr(1 - t);

export class MapView {
  constructor() {
    this.svg = d3.select("#map").attr("viewBox", `0 0 ${W} ${H}`);
    this.tooltip = d3.select("#map-tooltip");
    this.metric = "pop";
    this.projectionName = "equalEarth";
    this.year = 2023;
    this.showArcs = true;
    this.playing = null;

    this.zoomLayer = this.svg.append("g");
    this.sphere = this.zoomLayer.append("path").attr("class", "sphere");
    this.graticule = this.zoomLayer.append("path").attr("class", "graticule");
    this.countryLayer = this.zoomLayer.append("g");
    this.defs = this.svg.append("defs");
    this.defs.append("filter").attr("id", "soft-bands")
      .attr("x", "-20%").attr("y", "-20%").attr("width", "140%").attr("height", "140%")
      .append("feGaussianBlur").attr("stdDeviation", 1.1);
    this.arcLayer = this.zoomLayer.append("g").attr("class", "arcs");
    this.bandLayer = this.zoomLayer.append("g").attr("class", "bands").attr("filter", "url(#soft-bands)");
    this.zoomK = 1;
    this.arcGeomCache = new Map();
    this.arcCacheZoom = null;
    this.legendDirty = true;
    this.zoom = d3.zoom().scaleExtent([1, MAX_ZOOM]).translateExtent([[0, 0], [W, H]])
      .on("zoom", (e) => {
        this.zoomLayer.attr("transform", e.transform);
        if (e.transform.k !== this.zoomK) {
          this.zoomK = e.transform.k;
          this.renderArcs();
        }
      });
    this.svg.call(this.zoom);

    this.paths = this.countryLayer.selectAll("path")
      .data(store.world.features)
      .join("path")
      .attr("class", (d) => "country" + (store.byId.has(d.id) ? "" : " nodata"))
      .on("mousemove", (e, d) => this.hoverCountry(e, d))
      .on("mouseleave", () => this.tooltip.attr("hidden", true))
      .on("click", (e, d) => {
        if (store.byId.has(d.id)) location.hash = `#/country/${d.id}`;
      });

    this.bindControls();
    this.setProjection("equalEarth");
    on("result", () => { if (this.visible) this.render(); });
  }

  bindControls() {
    d3.select("#map-metric").on("change", (e) => { this.metric = e.target.value; this.legendDirty = true; this.render(); });
    d3.selectAll("[data-projection]").on("click", (e) => {
      d3.selectAll("[data-projection]").classed("active", false);
      d3.select(e.currentTarget).classed("active", true);
      this.setProjection(e.currentTarget.dataset.projection);
    });
    d3.select("#show-arcs").on("change", (e) => { this.showArcs = e.target.checked; this.legendDirty = true; this.renderArcs(); this.renderLegend(this.colour()); });
    d3.select("#map-year").on("input", (e) => { this.stop(); this.setYear(+e.target.value); });
    d3.select("#map-play").on("click", () => (this.playing ? this.stop() : this.play()));
  }

  show() {
    this.visible = true;
    this.legendDirty = true;
    this.render();
  }

  hide() {
    this.visible = false;
    this.stop();
    this.tooltip.attr("hidden", true);
    this.renderArcs();
  }

  setProjection(name) {
    this.projectionName = name;
    const outline = { type: "Sphere" };
    if (name === "mercator") {
      this.projection = d3.geoMercator();
      const bounds = { type: "MultiPoint", coordinates: [[-179.9, -58], [179.9, 84], [0, -58], [0, 84]] };
      this.projection.fitExtent([[4, 4], [W - 4, H - 4]], bounds);
      this.sphere.attr("d", null);
    } else {
      this.projection = d3.geoEqualEarth().fitExtent([[4, 4], [W - 4, H - 4]], outline);
      this.sphere.attr("d", d3.geoPath(this.projection)(outline));
    }
    this.path = d3.geoPath(this.projection);
    this.graticule.attr("d", this.path(d3.geoGraticule10()));
    this.paths.attr("d", this.path);
    this.arcGeomCache.clear();
    this.svg.call(this.zoom.transform, d3.zoomIdentity);
    this.renderArcs();
  }

  setYear(year) {
    this.year = year;
    d3.select("#map-year").property("value", year);
    d3.select("#map-year-label").text(year);
    this.render();
  }

  play() {
    if (this.year >= 2100) this.setYear(1950);
    d3.select("#map-play").text("❚❚").attr("aria-label", "Pause");
    // Skip the expensive SVG Gaussian-blur animated bands while stepping years so playback stays smooth.
    this.bandLayer.attr("filter", null);
    this.playing = d3.interval(() => {
      if (this.year >= 2100) return this.stop();
      this.setYear(this.year + 1);
    }, 180);
  }

  stop() {
    if (!this.playing) return;
    this.playing.stop();
    this.playing = null;
    d3.select("#map-play").text("▶").attr("aria-label", "Play");
    this.bandLayer.attr("filter", "url(#soft-bands)");
    this.renderArcs();
  }

  value(iso) {
    const p = populationAt(iso, this.year);
    if (this.metric === "pop") return p;
    const base = populationAt(iso, 2023);
    return p != null && base ? p / base - 1 : null;
  }

  colour() {
    if (this.metric === "pop") {
      return d3.scaleSequentialLog(popColours).domain([1e5, 1.5e9]).clamp(true);
    }
    return d3.scaleDiverging(changeColours).domain([-0.6, 0, 0.6]).clamp(true);
  }

  render() {
    if (!this.visible) return;
    const scale = this.colour();
    this.paths.attr("fill", (d) => {
      if (!store.byId.has(d.id)) return null;
      const v = this.value(d.id);
      return v == null ? "#e3e5e8" : scale(v);
    });
    if (this.legendDirty) {
      this.renderLegend(scale);
      this.legendDirty = false;
    }
    this.renderArcs();
    this.renderNote();
  }

  flowsForYear() {
    const y = this.year;
    const r = store.result;
    if (y <= lastHistoryYear() || !r || y < r.years[0]) {
      const list = store.flows && store.flows[y];
      if (!list) return [];
      return list.map(([o, d, v]) => [store.index.countries[o].id, store.index.countries[d].id, v]);
    }
    const t = y - r.years[0];
    if (!r.flows[t]) return [];
    return r.flows[t].map(([o, d, v]) => [store.meta.countries[o], store.meta.countries[d], v]);
  }

  renderArcs() {
    if (!this.path) return;
    const s = Math.pow(this.zoomK, -ARC_SHRINK);   // arc size in map units, relative to no zoom
    const [z0, z1] = TAPER_FADE;
    const u = Math.min(1, Math.max(0, Math.log(this.zoomK / z0) / Math.log(z1 / z0)));
    const taper = TAPER[0] + (TAPER[1] - TAPER[0]) * u * u * (3 - 2 * u);   // eases in and out, so no sudden change
    const zoomChanged = this.arcCacheZoom !== this.zoomK;
    this.arcCacheZoom = this.zoomK;
    const flows = this.showArcs && this.visible
      ? this.flowsForYear().filter((f) => f[2] >= MIN_FLOW).sort((a, b) => b[2] - a[2]).slice(0, MAX_ARCS)
      : [];
    const items = [];
    for (const [o, d, v] of flows) {
      const id = `arc-${o}-${d}`;
      let geom = this.arcGeomCache.get(id);
      if (!geom) {
        const a = store.byId.get(o), b = store.byId.get(d);
        if (!a || !b || !a.label || !b.label) continue;
        const p0 = this.projection(a.label), p1 = this.projection(b.label);
        if (!p0 || !p1) continue;
        geom = precomputeArc(p0, p1);
        this.arcGeomCache.set(id, geom);
      }
      const w = arcWidth(v) * s;
      items.push({ id, o, d, v, geom, shape: buildTaperedPath(geom, w, 0.35 * s, taper) });
    }
    items.reverse();   // small flows underneath, large ones on top

    // One gradient per arc, from pale mint at the origin to deep green at the destination.
    // Endpoints never move within a projection, so only set coordinates on enter.
    this.defs.selectAll("linearGradient")
      .data(items, (x) => x.id)
      .join((enter) => {
        const g = enter.append("linearGradient")
          .attr("gradientUnits", "userSpaceOnUse")
          .attr("id", (x) => x.id)
          .attr("x1", (x) => x.geom.x0).attr("y1", (x) => x.geom.y0)
          .attr("x2", (x) => x.geom.x1).attr("y2", (x) => x.geom.y1);
        g.append("stop").attr("offset", "0%").attr("stop-color", "#c7efd6").attr("stop-opacity", 0.55);
        g.append("stop").attr("offset", "50%").attr("stop-color", "#4fbf85").attr("stop-opacity", 0.9);
        g.append("stop").attr("offset", "100%").attr("stop-color", "#13784a").attr("stop-opacity", 1);
        return g;
      });

    this.arcLayer.selectAll("path")
      .data(items, (x) => x.id)
      .join("path")
      .attr("class", "arc")
      .attr("d", (x) => x.shape)
      .attr("fill", (x) => `url(#${x.id})`)
      .attr("fill-opacity", (x) => arcOpacity(x.v))
      .on("mousemove", (e, x) => {
        const from = store.byId.get(x.o).name, to = store.byId.get(x.d).name;
        this.showTooltip(e, `<strong>${from} → ${to}</strong><br>${people(x.v)} migrants in ${this.year}`);
      })
      .on("mouseleave", () => this.tooltip.attr("hidden", true));

    // Soft light bands drift along the larger arcs from origin to destination. While playing years,
    // hide the animated clip-masked bands to avoid re-rasterizing them on every year tick.
    const banded = (reducedMotion || this.playing) ? [] : items.slice(-BANDED_ARCS);
    this.defs.selectAll("clipPath")
      .data(banded, (x) => x.id)
      .join((enter) => enter.append("clipPath").attr("id", (x) => `clip-${x.id}`).call((c) => c.append("path")))
      .select("path").attr("d", (x) => x.shape);
    const period = (BAND.length + BAND.gap) * s;
    const bandJoin = this.bandLayer.selectAll("path")
      .data(banded, (x) => x.id)
      .join((enter) => {
        const p = enter.append("path").attr("class", "band")
          .attr("d", (x) => x.geom.centre)
          .attr("clip-path", (x) => `url(#clip-${x.id})`);
        p.append("animate")
          .attr("attributeName", "stroke-dashoffset")
          .attr("repeatCount", "indefinite")
          .attr("from", 0)
          .attr("to", -period)
          .attr("dur", `${((BAND.length + BAND.gap) / BAND.speed).toFixed(2)}s`)
          .attr("begin", (x) => `${(-((x.v * 7919) % 2000) / 1000).toFixed(2)}s`);
        return p;
      });
    bandJoin
      .attr("stroke-width", (x) => arcWidth(x.v) * s)
      .attr("stroke-dasharray", `${BAND.length * s} ${BAND.gap * s}`)
      .attr("stroke-opacity", (x) => 0.25 + 0.35 * arcOpacity(x.v));
    if (zoomChanged) {
      bandJoin.select("animate").attr("to", -period);
    }
  }

  renderLegend(scale) {
    const el = d3.select("#map-legend");
    const title = this.metric === "pop" ? "Population" : "Change since 2023";
    const ticks = this.metric === "pop" ? [1e5, 1e6, 1e7, 1e8, 1e9] : [-0.6, -0.3, 0, 0.3, 0.6];
    const fmt = this.metric === "pop" ? (v) => d3.format("~s")(v).replace("G", "B") : (v) => percent(v);
    const w = 220, h = 10;
    const x = this.metric === "pop"
      ? d3.scaleLog().domain([1e5, 1.5e9]).range([0, w])
      : d3.scaleLinear().domain([-0.6, 0.6]).range([0, w]);
    el.html(`<div class="title">${title}</div>`);
    const svg = el.append("svg").attr("width", w + 36).attr("height", h + 18);
    const g = svg.append("g").attr("transform", "translate(18,0)");
    const n = 60;
    g.selectAll("rect").data(d3.range(n)).join("rect")
      .attr("x", (i) => (i * w) / n).attr("width", w / n + 1).attr("height", h)
      .attr("fill", (i) => scale(x.invert(((i + 0.5) * w) / n)));
    g.selectAll("text").data(ticks).join("text")
      .attr("x", (v) => x(v)).attr("y", h + 13).attr("text-anchor", "middle")
      .attr("font-size", 10).attr("fill", "#6b7380").text(fmt);
    if (this.showArcs) {
      el.append("div").attr("class", "title").style("margin-top", "4px")
        .html(`<span class="swatch" style="background:linear-gradient(90deg,#c7efd6,#13784a)"></span>Migration: thicker = more people, bands move from origin to destination; under ${d3.format(",")(MIN_FLOW)} a year not shown`);
    }
  }

  renderNote() {
    const meta = store.meta;
    let text;
    if (this.year <= lastHistoryYear()) {
      text = `${this.year}: UN estimates.`;
    } else if (!meta || !store.result) {
      text = `${this.year}: UN projection (the model is still loading).`;
    } else {
      const who = meta.mode === "team" ? "the team's model" : "the placeholder model";
      const how = store.mode === "un" ? "on UN assumptions plus your edits" : "on its own forecasts plus your edits";
      text = `${this.year}: central projection from ${who}, run ${how}. Countries without migration data show the UN projection.`;
    }
    d3.select("#map-note").text(text);
  }

  hoverCountry(event, d) {
    const c = store.byId.get(d.id);
    if (!c) {
      this.showTooltip(event, `<strong>${d.properties.name}</strong><br><span class="muted">No UN data</span>`);
      return;
    }
    const p = populationAt(d.id, this.year);
    const base = populationAt(d.id, 2023);
    const src = this.year <= lastHistoryYear() ? "UN estimate"
      : store.simIndex.has(d.id) && store.result ? "Model projection" : "UN projection";
    let html = `<strong>${c.name}</strong> <span class="muted">${this.year}</span><br>${people(p)}` +
      `<br><span class="muted">${src}</span>`;
    if (this.year > 2023) html += `<br><span class="muted">${percent(p / base - 1)} since 2023</span>`;
    this.showTooltip(event, html);
  }

  showTooltip(event, html) {
    const box = this.svg.node().parentNode.getBoundingClientRect();
    const x = event.clientX - box.left, y = event.clientY - box.top;
    this.tooltip.attr("hidden", null).html(html)
      .style("left", `${Math.min(x + 14, box.width - 190)}px`).style("top", `${y + 14}px`);
  }
}

// Precompute curve points, unit normals, and sin(pi*t) once per (origin, destination) per projection.
function precomputeArc([x0, y0], [x1, y1]) {
  const dx = x1 - x0, dy = y1 - y0;
  const bend = 0.22;
  const cx = (x0 + x1) / 2 - dy * bend, cy = (y0 + y1) / 2 + dx * bend;
  const n = 24;
  const pts = new Array(n + 1);
  for (let i = 0; i <= n; i++) {
    const t = (1 - Math.cos((Math.PI * i) / n)) / 2, u = 1 - t;
    const x = u * u * x0 + 2 * u * t * cx + t * t * x1;
    const y = u * u * y0 + 2 * u * t * cy + t * t * y1;
    const tx = 2 * u * (cx - x0) + 2 * t * (x1 - cx);
    const ty = 2 * u * (cy - y0) + 2 * t * (y1 - cy);
    const norm = Math.hypot(tx, ty) || 1;
    pts[i] = [x, y, -ty / norm, tx / norm, Math.sin(Math.PI * t)];
  }
  return { x0, y0, x1, y1, pts, centre: `M${x0},${y0}Q${cx},${cy} ${x1},${y1}` };
}

function buildTaperedPath(geom, maxWidth, minWidth, taper) {
  const pts = geom.pts;
  const n = pts.length;
  const span = maxWidth - minWidth;
  const left = new Array(n);
  const right = new Array(n);
  for (let i = 0; i < n; i++) {
    const [x, y, nx, ny, s] = pts[i];
    const half = (minWidth + span * Math.pow(s, taper)) * 0.5;
    left[i] = `${(x + nx * half).toFixed(1)},${(y + ny * half).toFixed(1)}`;
    right[n - 1 - i] = `${(x - nx * half).toFixed(1)},${(y - ny * half).toFixed(1)}`;
  }
  return `M${left.join("L")}L${right.join("L")}Z`;
}
