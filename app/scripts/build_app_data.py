"""Builds the website's data files from the raw downloads in model/data/ (AI-generated).

Run from the repository root:  python app/scripts/build_app_data.py

Writes (all committed, so GitHub Pages can serve them without the raw data):
  app/assets/world.json               simplified country shapes, keyed by ISO3 code
  app/assets/data/index.json          per-country history + UN projection of totals and indicators
  app/assets/data/flows.json          the largest historical migration flows per year (map arcs)
  app/assets/data/pyramids/<ISO3>.json  population by sex and 5-year age band, every year 1950-2100
  app/py/placeholder_params.npz       inputs for the placeholder model the app runs until the team's
                                      population_simulator.py is ready

These are display data only. The team's model reads its own inputs (data.npz, params.npz).
"""
import json
from pathlib import Path

import numpy as np
import pandas as pd

ROOT = Path(__file__).resolve().parents[2]
RAW = ROOT / "model" / "data"
APP = ROOT / "app"

YEARS = np.arange(1950, 2101)
LAST_HISTORY_YEAR = 2023
BANDS = 21            # 0-4, 5-9, ..., 95-99, 100+
TOP_FLOWS = 400       # largest flows kept per historical year for the map arcs
MIN_FLOW = 5000       # smaller flows are not drawn

# Natural Earth codes that differ from the UN's ISO3 codes.
NE_FIXES = {"KOS": "XKX", "SOL": "SOM", "CYN": "CYP"}
NE_DROP = {"ATA"}     # Antarctica


def wpp(name, cols):
    keep = ["ISO3_code", "LocTypeID", "Time"] + cols
    parts = []
    for chunk in pd.read_csv(RAW / name, usecols=keep, chunksize=1_000_000, low_memory=False):
        parts.append(chunk[(chunk.LocTypeID == 4) & chunk.ISO3_code.notna()])
    return pd.concat(parts).drop(columns="LocTypeID")


# ---------------------------------------------------------------- map shapes

def simplify_ring(pts, tol):
    """Douglas-Peucker simplification of a closed ring, keeping the endpoints."""
    if len(pts) <= 4:
        return pts
    keep = np.zeros(len(pts), bool)
    keep[0] = keep[-1] = True
    stack = [(0, len(pts) - 1)]
    while stack:
        i, j = stack.pop()
        if j <= i + 1:
            continue
        a, b = pts[i], pts[j]
        seg = pts[i + 1:j]
        d = b - a
        norm = np.hypot(*d)
        if norm == 0:
            dist = np.hypot(*(seg - a).T)
        else:
            dist = np.abs(d[0] * (seg[:, 1] - a[1]) - d[1] * (seg[:, 0] - a[0])) / norm
        k = int(np.argmax(dist))
        if dist[k] > tol:
            m = i + 1 + k
            keep[m] = True
            stack += [(i, m), (m, j)]
    return pts[keep]


def signed_area(ring):
    x, y = ring[:, 0], ring[:, 1]
    return 0.5 * np.sum(x[:-1] * y[1:] - x[1:] * y[:-1])


def polygons(geom):
    return geom["coordinates"] if geom["type"] == "MultiPolygon" else [geom["coordinates"]]


def build_map():
    gj = json.loads((RAW / "ne_50m_admin_0_countries.geojson").read_text())
    features, labels = [], {}
    for f in gj["features"]:
        p = f["properties"]
        code = p["ADM0_A3"]
        if code in NE_DROP:
            continue
        iso = NE_FIXES.get(code) or (p["ISO_A3_EH"] if p["ISO_A3_EH"] != "-99" else code)
        polys = []
        rings_all = [[np.asarray(r, float) for r in poly] for poly in polygons(f["geometry"])]
        biggest = max(abs(signed_area(poly[0])) for poly in rings_all)
        for poly in rings_all:
            out = []
            for k, ring in enumerate(poly):
                area = abs(signed_area(ring))
                # Drop tiny islands and holes, but always keep a country's largest piece.
                if area < 0.02 and not (k == 0 and area == biggest):
                    if k == 0:
                        break
                    continue
                r = simplify_ring(ring, 0.06)
                if len(r) < 4:
                    r = ring
                r = np.round(r, 2)
                # d3-geo expects exterior rings clockwise and holes anticlockwise.
                if (signed_area(r) > 0) == (k == 0):
                    r = r[::-1]
                out.append(r.tolist())
            if out:
                polys.append(out)
        features.append({
            "type": "Feature",
            "id": iso,
            "properties": {"name": p["NAME"]},
            "geometry": {"type": "MultiPolygon", "coordinates": polys},
        })
        if iso not in labels or code == p["ADM0_A3"] and code not in NE_FIXES:
            labels[iso] = [round(p["LABEL_X"], 3), round(p["LABEL_Y"], 3)]
    out = APP / "assets" / "world.json"
    out.write_text(json.dumps({"type": "FeatureCollection", "features": features},
                              separators=(",", ":")))
    print(f"world.json: {len(features)} shapes, {out.stat().st_size / 1e6:.2f} MB")
    return labels


# ---------------------------------------------------------------- UN data

def build_population():
    cols = ["AgeGrpStart", "PopMale", "PopFemale"]
    pop = pd.concat([
        wpp("WPP2024_Population1JanuaryBySingleAgeSex_Medium_1950-2023.csv.gz", cols),
        wpp("WPP2024_Population1JanuaryBySingleAgeSex_Medium_2024-2100.csv.gz", cols),
    ])
    pop = pop[pop.Time <= YEARS[-1]]          # the projection file also has 1 January 2101
    pop["band"] = np.minimum(pop.AgeGrpStart // 5, BANDS - 1)
    g = pop.groupby(["ISO3_code", "Time", "band"])[["PopMale", "PopFemale"]].sum()
    return pop, g


def build_indicators():
    ind = wpp("WPP2024_Demographic_Indicators_Medium.csv.gz",
              ["Location", "TFR", "LEx", "NetMigrations"])
    return ind


def series(df, iso, col, scale=1.0, digits=3):
    s = df.get(iso)
    if s is None:
        return None
    v = s.reindex(YEARS)[col].to_numpy() * scale
    return [None if np.isnan(x) else round(float(x), digits) for x in v]


def main():
    labels = build_map()
    print("reading UN population...")
    pop, bands = build_population()
    print("reading UN indicators...")
    ind = build_indicators()
    print("reading migration flows...")
    flows = pd.read_csv(RAW / "migration_flows_annual_by_sex_1960-2024.csv")
    flows = flows.groupby(["Year", "Origin", "Destination"], as_index=False).Flow_estimate.sum()
    flows = flows[flows.Origin != flows.Destination]

    countries = sorted(ind.ISO3_code.unique())
    names = ind.drop_duplicates("ISO3_code").set_index("ISO3_code").Location
    modelled = sorted(set(flows.Origin) | set(flows.Destination))
    idx = {c: i for i, c in enumerate(countries)}

    totals = (pop.groupby(["ISO3_code", "Time"])[["PopMale", "PopFemale"]].sum().sum(axis=1)
              * 1000).rename("pop")
    tot_by = {c: d.droplevel(0) for c, d in totals.groupby(level=0)}
    ind_by = {c: d.set_index("Time") for c, d in ind.groupby("ISO3_code")}

    index = {
        "years": YEARS.tolist(),
        "lastHistoryYear": LAST_HISTORY_YEAR,
        "bands": [f"{5 * b}-{5 * b + 4}" for b in range(BANDS - 1)] + ["100+"],
        "countries": [],
        "source": "UN World Population Prospects 2024 (medium); migration flow estimates by sex",
    }
    for c in countries:
        t = tot_by[c].reindex(YEARS).to_numpy()
        index["countries"].append({
            "id": c,
            "name": names[c],
            "label": labels.get(c),
            "inMigrationData": c in modelled,
            "pop": [None if np.isnan(x) else int(round(x)) for x in t],
            "tfr": series(ind_by, c, "TFR", digits=3),
            "lifeExp": series(ind_by, c, "LEx", digits=2),
            "netMigration": series(ind_by, c, "NetMigrations", 1000, 0),
        })

    arcs = {}
    for year, d in flows.groupby("Year"):
        top = d[d.Flow_estimate >= MIN_FLOW].nlargest(TOP_FLOWS, "Flow_estimate")
        arcs[int(year)] = [[idx[o], idx[t], int(round(v))]
                                     for o, t, v in top[["Origin", "Destination", "Flow_estimate"]]
                                     .itertuples(index=False) if o in idx and t in idx]

    out = APP / "assets" / "data"
    (out / "pyramids").mkdir(parents=True, exist_ok=True)
    (out / "index.json").write_text(json.dumps(index, separators=(",", ":")))
    print(f"index.json: {(out / 'index.json').stat().st_size / 1e6:.2f} MB")
    (out / "flows.json").write_text(json.dumps(arcs, separators=(",", ":")))
    print(f"flows.json: {(out / 'flows.json').stat().st_size / 1e6:.2f} MB")

    print("writing pyramids...")
    full = pd.MultiIndex.from_product([YEARS, range(BANDS)])
    for c, d in bands.groupby(level=0):
        d = d.droplevel(0).reindex(full).fillna(0)
        arr = np.stack([d.PopMale.to_numpy().reshape(len(YEARS), BANDS),
                        d.PopFemale.to_numpy().reshape(len(YEARS), BANDS)], axis=1)
        arr = np.round(arr * 1000).astype(np.int64)      # people
        (out / "pyramids" / f"{c}.json").write_text(json.dumps(
            {"male": arr[:, 0].tolist(), "female": arr[:, 1].tolist()}, separators=(",", ":")))

    build_placeholder(pop, ind_by, tot_by, flows, modelled)


def build_placeholder(pop, ind_by, tot_by, flows, modelled):
    """Inputs for the placeholder model: UN starting population and UN projected paths."""
    start = 2024
    yrs = np.arange(start, 2101)
    C = len(modelled)
    ci = {c: i for i, c in enumerate(modelled)}
    p = pop[(pop.Time == start) & pop.ISO3_code.isin(modelled)]
    N0 = np.zeros((C, 2, 101))
    for c, a, m, f in p[["ISO3_code", "AgeGrpStart", "PopMale", "PopFemale"]].itertuples(index=False):
        N0[ci[c], 0, a] = m * 1000
        N0[ci[c], 1, a] = f * 1000

    def grid(fn):
        return np.array([fn(c) for c in modelled]).T          # (T, C)

    un_total = grid(lambda c: tot_by[c].reindex(yrs).to_numpy())
    un_tfr = grid(lambda c: ind_by[c].reindex(yrs).TFR.to_numpy())
    un_le = grid(lambda c: ind_by[c].reindex(yrs).LEx.to_numpy())
    un_mig = grid(lambda c: ind_by[c].reindex(yrs).NetMigrations.to_numpy() * 1000)

    recent = flows[(flows.Year >= 2015) & (flows.Year <= 2019)]
    base = np.zeros((C, C))
    for o, t, v in recent.groupby(["Origin", "Destination"]).Flow_estimate.mean().reset_index() \
            .itertuples(index=False):
        if o in ci and t in ci:
            base[ci[o], ci[t]] = v

    out = APP / "py" / "placeholder_params.npz"
    np.savez_compressed(out, countries=np.array(modelled), start_year=start, N0=N0.astype(np.float32),
                        un_total=un_total.astype(np.float32), un_tfr=un_tfr.astype(np.float32),
                        un_life_exp=un_le.astype(np.float32), un_net_migration=un_mig.astype(np.float32),
                        base_flows=base.astype(np.float32))
    print(f"placeholder_params.npz: {out.stat().st_size / 1e6:.2f} MB")


if __name__ == "__main__":
    main()
