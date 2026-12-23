"""Connects the website to the simulator (AI-generated, part of the website only).

Runs inside the browser (Pyodide). It calls the team's model/population_simulator.py unchanged and
only reshapes its outputs into small JSON for the page. It contains no model maths.

Interface the website expects from population_simulator.py:

    load_params(path) -> dict of numpy arrays, including "countries" (C,) ISO3 codes
    simulate(params, years, seed=None, stochastic=True, dt=0.25, overrides=None)
        -> {"years": (T,), "N": (T, C, 2, 101), "flows": (T, C, C),
            "fertility": (T, C), "life_exp": (T, C), "net_migration": (T, C)}
           years = number of years to project after the start year
           N[t, c, s, a]: population on 1 January, sex 0 male / 1 female, age a (100 = 100+)
           flows[t, i, j]: migrants from country i to country j during year t
           fertility, life_exp, net_migration: the rates the run actually used, in the same units as
             overrides. With overrides=None these are the model's own forecast, which the website
             shows as the "Model's own forecast" points and returns to on Reset. If net_migration
             is missing it is worked out from flows; if fertility or life_exp is missing, that chart
             cannot be edited in "Model's own forecast" mode.
    run_ensemble(params, n_runs, years, seed=None, overrides=None)
        -> {"years": (T,), "total_quantiles": (5, T, C)}   # 2.5, 10, 50, 90, 97.5 %

    overrides = {"GBR": {"fertility": (years, values),      # children per woman
                         "life_exp": (years, values),       # years at birth, both sexes
                         "net_migration": (years, values)}} # people per year
    Each (years, values) pair covers every year from the start year to 2100.
"""
import importlib
import json
import time

import numpy as np

END_YEAR = 2100
TOP_FLOWS = 400      # largest flows sent to the map each year
MIN_FLOW = 5000      # smaller flows are not drawn
REQUIRED = ("load_params", "simulate", "run_ensemble")

state = {}


def _has_interface(module):
    return all(callable(getattr(module, name, None)) for name in REQUIRED)


def init(force_placeholder=False):
    """Load the team's simulator if it has the interface, otherwise the placeholder."""
    mode, problem = "team", ""
    module = None
    if not force_placeholder:
        try:
            module = importlib.import_module("population_simulator")
            if not _has_interface(module):
                missing = [n for n in REQUIRED if not callable(getattr(module, n, None))]
                problem = "population_simulator.py does not define " + ", ".join(missing)
                module = None
        except Exception as e:  # report any import error to the page
            problem = f"population_simulator.py failed to import: {type(e).__name__}: {e}"
            module = None
    params = None
    if module is not None:
        try:
            params = module.load_params("params.npz")
            if "countries" not in params:
                raise KeyError("params has no 'countries' entry")
        except Exception as e:
            problem = f"params.npz could not be loaded: {type(e).__name__}: {e}"
            module = None
    t0 = time.perf_counter()
    probe = None
    if module is not None:
        # a one-year test run, so unfinished stubs (NotImplementedError) fall back cleanly
        try:
            probe = module.simulate(params, 1, seed=0, stochastic=False)
        except Exception as e:
            problem = f"population_simulator.simulate failed: {type(e).__name__}: {e}"
            module = None
    if module is None:
        mode = "placeholder"
        module = importlib.import_module("placeholder_simulator")
        params = module.load_params("placeholder_params.npz")
        t0 = time.perf_counter()
        probe = module.simulate(params, 1, seed=0, stochastic=False)

    countries = [str(c) for c in np.asarray(params["countries"]).tolist()]
    start = int(np.asarray(probe["years"])[0])
    state.update(module=module, params=params, countries=countries, start=start,
                 n_years=END_YEAR - start, index={c: i for i, c in enumerate(countries)})
    return json.dumps({"mode": mode, "problem": problem, "countries": countries,
                       "startYear": start, "endYear": END_YEAR,
                       "probeMs": round((time.perf_counter() - t0) * 1000, 1)})


def set_un_paths(paths_json):
    """Store the UN projected paths once: {series: {iso: [values for start..2100]}}."""
    raw = json.loads(paths_json)
    un = {}
    for key, by_country in raw.items():
        for iso, values in by_country.items():
            if iso in state["index"] and values and None not in values:
                un.setdefault(iso, {})[key] = np.asarray(values, float)
    state["un"] = un
    return json.dumps({"countries": len(un)})


def _overrides(req):
    """UN paths for every country, with the user's edited series on top.

    mode "un": the model runs on UN assumptions plus edits (the default, like Our World in Data).
    mode "model": the model uses its own fitted forecasts, except for the series the user edited.
    """
    years = np.arange(state["start"], END_YEAR + 1)
    out = {}
    if req.get("mode") != "model":
        out = {iso: {k: (years, v) for k, v in series.items()}
               for iso, series in state.get("un", {}).items()}
    for iso, series in (req.get("edits") or {}).items():
        if iso not in state["index"]:
            continue
        for key, values in series.items():
            out.setdefault(iso, {})[key] = (years, np.asarray(values, float))
    return out or None


def forecast():
    """The model's own central forecast of the rates (no overrides, no randomness)."""
    m, p = state["module"], state["params"]
    out = m.simulate(p, state["n_years"], seed=0, stochastic=False, overrides=None)
    paths = {}
    for key in ("fertility", "life_exp", "net_migration"):
        if key in out:
            paths[key] = np.asarray(out[key], float)
    if "net_migration" not in paths and "flows" in out:
        f = np.asarray(out["flows"], float)
        paths["net_migration"] = f.sum(axis=1) - f.sum(axis=2)   # arrivals minus departures
    digits = {"fertility": 3, "life_exp": 2, "net_migration": 0}
    result = {"years": [int(y) for y in np.asarray(out["years"])]}
    for key, arr in paths.items():
        result[key] = {iso: np.round(arr[:, i], digits[key]).tolist()
                       for iso, i in state["index"].items() if np.all(np.isfinite(arr[:, i]))}
    return json.dumps(result)


def _bands(N_c):
    """(T, 2, 101) single ages -> (T, 2, 21) five-year bands, last band 100+."""
    T = N_c.shape[0]
    b = N_c[:, :, :100].reshape(T, 2, 20, 5).sum(axis=3)
    return np.concatenate([b, N_c[:, :, 100:101]], axis=2)


def _top_flows(flows):
    out = []
    C = flows.shape[1]
    for f in flows:
        flat = f.ravel()
        k = min(TOP_FLOWS, flat.size)
        idx = np.argpartition(flat, -k)[-k:]
        idx = idx[np.argsort(flat[idx])[::-1]]
        out.append([[int(i // C), int(i % C), int(round(float(flat[i])))] for i in idx
                    if flat[i] >= MIN_FLOW])
    return out


def run(request_json):
    """One deterministic or stochastic run, plus an optional ensemble for the focus country."""
    req = json.loads(request_json)
    m, p = state["module"], state["params"]
    overrides = _overrides(req)
    t0 = time.perf_counter()
    out = m.simulate(p, state["n_years"], seed=req.get("seed", 0),
                     stochastic=bool(req.get("stochastic", False)), overrides=overrides)
    N = np.asarray(out["N"], float)
    totals = N.sum(axis=(2, 3))
    result = {
        "years": [int(y) for y in np.asarray(out["years"])],
        "totals": np.round(totals).astype(np.int64).tolist(),
        "flows": _top_flows(np.asarray(out["flows"], float)),
        "simMs": round((time.perf_counter() - t0) * 1000, 1),
    }
    focus = state["index"].get(req.get("focus") or "")
    if focus is not None:
        bands = np.round(_bands(N[:, focus])).astype(np.int64)
        result["pyramid"] = {"male": bands[:, 0].tolist(), "female": bands[:, 1].tolist()}

    n_runs = int(req.get("ensemble", 0))
    if n_runs > 0 and focus is not None:
        t1 = time.perf_counter()
        ens = m.run_ensemble(p, n_runs, state["n_years"], seed=req.get("seed", 0),
                             overrides=overrides)
        q = np.asarray(ens["total_quantiles"], float)
        result["quantiles"] = np.round(q[:, :, focus]).astype(np.int64).tolist()
        result["ensembleMs"] = round((time.perf_counter() - t1) * 1000, 1)
        result["ensembleRuns"] = n_runs
    return json.dumps(result)
