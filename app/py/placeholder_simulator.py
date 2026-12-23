"""PLACEHOLDER, NOT THE MODEL (AI-generated, part of the website only).

Stands in for the team's model/population_simulator.py until it is written, so the website can
be built and tested. It has the same interface but no demography: it starts from the UN projection
and nudges it crudely in the direction of any overrides. Delete nothing here when the real
simulator lands; the website switches to it automatically.
"""
import numpy as np

QUANTILES = (2.5, 10, 50, 90, 97.5)


def load_params(path):
    with np.load(path) as f:
        return {k: f[k] for k in f.files}


def _un(params, T):
    return {k: params[f"un_{u}"][:T].astype(float).copy()
            for k, u in (("fertility", "tfr"), ("life_exp", "life_exp"), ("net_migration", "net_migration"))}


def _forecast(params, T):
    """Made-up "own forecast" so the website's forecast mode can be tested: the UN paths, with
    fertility drifting towards 1.75, two extra years of life expectancy and 30% less migration
    by 2100. Not a forecast of anything."""
    un = _un(params, T)
    ramp = np.linspace(0, 1, T)[:, None]
    return {"fertility": un["fertility"] + 0.5 * (1.75 - un["fertility"]) * ramp,
            "life_exp": un["life_exp"] + 2.0 * ramp,
            "net_migration": un["net_migration"] * (1 - 0.3 * ramp)}


def _paths(params, overrides, T):
    """The placeholder's forecast, replaced by any overridden yearly values."""
    paths = _forecast(params, T)
    if overrides:
        index = {c: i for i, c in enumerate(params["countries"].tolist())}
        for iso, series in overrides.items():
            c = index.get(iso)
            if c is None:
                continue
            for key, (years, values) in series.items():
                rows = np.asarray(years) - int(params["start_year"])
                ok = (rows >= 0) & (rows < T)
                paths[key][rows[ok], c] = np.asarray(values, float)[ok]
    return paths


def _totals(params, T, rng, stochastic, overrides):
    p = _paths(params, overrides, T)
    base = _un(params, T)
    # Crude response to the overrides: compounding growth from fertility and survival changes,
    # plus the extra migrants. Purely so the interface reacts while the real model is written.
    growth = 0.006 * (p["fertility"] - base["fertility"]) + 0.002 * (p["life_exp"] - base["life_exp"])
    if stochastic:
        growth = growth + rng.normal(0, 0.004, growth.shape)
    growth[0] = 0
    extra_migrants = np.cumsum(p["net_migration"] - base["net_migration"], axis=0)
    total = params["un_total"][:T] * np.exp(np.cumsum(growth, axis=0)) + extra_migrants
    return np.maximum(total, 0)


def simulate(params, years, seed=None, stochastic=True, dt=0.25, overrides=None):
    T = min(int(years) + 1, params["un_total"].shape[0])
    rng = np.random.default_rng(seed)
    total = _totals(params, T, rng, stochastic, overrides)
    rates = _paths(params, overrides, T)

    N0 = params["N0"].astype(float)
    shape = N0 / np.maximum(N0.sum(axis=(1, 2), keepdims=True), 1)
    N = total[:, :, None, None] * shape[None]

    scale = np.sqrt(total / np.maximum(total[0], 1))
    flows = params["base_flows"][None] * scale[:, :, None]
    if stochastic:
        flows = flows * rng.lognormal(0, 0.3, flows.shape)

    start = int(params["start_year"])
    return {"years": np.arange(start, start + T), "N": N, "flows": flows, **rates}


def run_ensemble(params, n_runs, years, seed=None, overrides=None):
    T = min(int(years) + 1, params["un_total"].shape[0])
    rng = np.random.default_rng(seed)
    totals = np.array([_totals(params, T, rng, True, overrides) for _ in range(int(n_runs))])
    start = int(params["start_year"])
    return {"years": np.arange(start, start + T),
            "total_quantiles": np.percentile(totals, QUANTILES, axis=0)}
