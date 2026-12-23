"""World population and migration simulator. numpy only, since it also runs in the browser.

params keys, written by fit_models.ipynb. add new keys here first so both sides agree.

    countries           (C,)       iso3 codes, the order of every country axis
    start_year          ()         first simulated year, population is on 1 january of it

    population (McKendrick-von Foerster along characteristics)
    pop_start           (C, 2, 101)  population on 1 january of start_year, sex 0 male / 1 female
    migration_male_share ()          share of migrants who are male (from historical flows)
    migration_age_shape (101,)       relative migrant age propensity, sums to 1

    fertility rate F = children per woman
    fertility_start     (C,)       F in the year before start_year
    fertility_change    (C,)       change in ln F over that year
    fertility_target    ()         F*, the rate every country is pulled towards
    fertility_momentum  ()         phi, share of last year's change that carries on
    fertility_pull      ()         kappa, how hard ln F is pulled towards ln F*
    fertility_noise     ()         sd of the yearly random shock to the change in ln F
    birth_shape         (C, 101)   share of births by mother's age, rows sum to 1
    boys_per_girl       (C,)       at birth

    mortality (Lee-Carter): ln m_{x,t} = a_x + b_x * k_t, sex 0 male / 1 female
    mort_a              (C, 2, 101)  average log death rate by country, sex and age
    mort_b              (C, 2, 101)  age sensitivity, sums to 1 over age
    mort_k_start        (C, 2)       k in the year before start_year
    mort_drift          (C, 2)       yearly drift d of k
    mort_drift_se       (C, 2)       standard error of the estimated drift d
    mort_noise          (C, 2)       sd of the yearly random shock to k

    migration (GDP-adjusted bilateral flows)
    migration_base      (C, C)     baseline annual flow from origin i to destination j
    gdp_slope           (C,)       fitted annual growth slope of log GDP per person (clipped)
    gdp_intercept       (C,)       fitted log GDP per person at start_year - 1 (for plotting)
    migration_beta      ()         shared sensitivity to relative log-GDP growth
    migration_noise     ()         sd of historical 5-year log-flow residuals - yearly shocks use migration_noise/sqrt(5) [random walk]
"""
import numpy as np


def load_params(path):
    with np.load(path) as f:
        return {k: f[k] for k in f.files}


def dragged_paths(params, overrides, key, years):
    # the app's dragged values for one key, as {country index: value in each year}
    out = {}
    for iso, series in (overrides or {}).items():
        if key in series:
            out[list(params["countries"]).index(iso)] = np.interp(years, *series[key])
    return out


def fertility_paths(params, years, rng=None, overrides=None):
    # (years + 1, C), first row is start_year. rng=None turns the randomness off.
    # works on the gap between ln F and the target, so a dragged path (which replaces the target)
    # is followed with the same momentum and wobble
    sim_years = params["start_year"] + np.arange(years + 1)
    target = np.full((years + 1, len(params["countries"])), np.log(params["fertility_target"]))
    for c, path in dragged_paths(params, overrides, "fertility", sim_years).items():
        target[:, c] = np.log(np.maximum(path, 0.05))

    phi, kappa = params["fertility_momentum"], params["fertility_pull"]
    gap = np.log(params["fertility_start"]) - target[0]
    change = params["fertility_change"]
    out = np.empty_like(target)
    for t in range(years + 1):
        change = phi * change - kappa * gap
        if rng is not None:
            change = change + params["fertility_noise"] * rng.standard_normal(gap.shape)
        gap = gap + change
        out[t] = np.exp(target[t] + gap)
    return out


def births(params, fertility, women):
    # births per year by sex (C, 2) from one year's fertility rate (C,) and women by age (C, 101)
    total = (fertility[:, None] * params["birth_shape"] * women).sum(axis=1)
    boys = params["boys_per_girl"] / (1 + params["boys_per_girl"])
    return np.stack([total * boys, total * (1 - boys)], axis=1)


def _rates_from_k(k, a, b):
    # central death rates exp(a + b * k), clipped to avoid overflow in extreme stochastic runs
    return np.exp(np.clip(a + b * k[..., None], -14.0, 2.0))


def life_expectancy(rates, boys_per_girl):
    # both-sexes period life expectancy at birth from death rates (..., 2, 101)
    # Uses l_x * (1 - exp(-m_x)) = l_x - l_{x+1} so only one exp() call is needed.
    m = np.maximum(rates, 0.0)
    m_open = m[..., :100]
    surv = np.exp(-np.cumsum(m_open, axis=-1))          # l_1 .. l_100
    l_shape = (*m.shape[:-1], 101)
    l = np.empty(l_shape, dtype=m.dtype)
    l[..., 0] = 1.0
    l[..., 1:] = surv
    deaths_x = l[..., :100] - surv
    safe_m = np.maximum(m_open, 1e-12)
    # For tiny m_x, use 1 - m_x/2 to avoid 0/0 cancellation
    L_x = np.where(m_open > 1e-9, deaths_x / safe_m, l[..., :100] * (1.0 - 0.5 * m_open))
    e0_sex = L_x.sum(axis=-1) + surv[..., -1] / np.maximum(m[..., 100], 1e-6)
    boys = boys_per_girl / (1.0 + boys_per_girl)
    return boys * e0_sex[..., 0] + (1.0 - boys) * e0_sex[..., 1]


def _shift_k_for_life_exp(k_base, a, b, boys_per_girl, target, tol=0.005):
    # finds a scalar shift added to both sexes' k so that life_expectancy equals target.
    # lower k means lower mortality and higher life expectancy.
    # Supports both (K,) (fit_models base-year anchoring) and (T, K) (time-series overrides).
    tgt = np.asarray(target, dtype=float)
    squeeze = tgt.ndim == 1
    if squeeze:
        kb = np.asarray(k_base, dtype=float)[None]
        tgt = tgt[None]
    else:
        kb = np.asarray(k_base, dtype=float)

    T, K = tgt.shape
    out = np.empty_like(kb, dtype=float)
    a_arr = np.asarray(a, dtype=float)
    b_arr = np.asarray(b, dtype=float)
    bpg_arr = np.asarray(boys_per_girl, dtype=float)
    for c in range(K):
        kb_c = kb[:, c]                              # (T, 2)
        a_c = a_arr[0, c][None] if a_arr.ndim == 4 else a_arr[c][None]
        b_c = b_arr[0, c][None] if b_arr.ndim == 4 else b_arr[c][None]
        bpg_c = bpg_arr[0, c] if bpg_arr.ndim == 2 else bpg_arr[c]
        tgt_c = tgt[:, c]
        lo = np.full(T, -500.0)
        hi = np.full(T, 500.0)
        mid = np.zeros(T)
        idx = np.arange(T)
        for _ in range(25):
            if idx.size == 0:
                break
            r = _rates_from_k(kb_c[idx] + mid[idx, None], a_c, b_c)
            err = life_expectancy(r, bpg_c) - tgt_c[idx]
            too_high = err > 0.0
            lo[idx] = np.where(too_high, mid[idx], lo[idx])
            hi[idx] = np.where(too_high, hi[idx], mid[idx])
            keep = (np.abs(err) > tol) & ((hi[idx] - lo[idx]) > 1e-3)
            idx = idx[keep]
            mid[idx] = 0.5 * (lo[idx] + hi[idx])
        out[:, c] = kb_c + mid[:, None]
    return out[0] if squeeze else out


def _mortality_k_det(params, years, overrides=None):
    sim_years = params["start_year"] + np.arange(years + 1)
    t_idx = np.arange(1, years + 2)[:, None, None]
    k_det = params["mort_k_start"][None] + t_idx * params["mort_drift"][None]

    life_exp_overrides = dragged_paths(params, overrides, "life_exp", sim_years)
    if life_exp_overrides:
        cols = list(life_exp_overrides.keys())
        targets = np.stack([life_exp_overrides[c] for c in cols], axis=1)  # (T, K)
        k_det[:, cols] = _shift_k_for_life_exp(
            k_det[:, cols], params["mort_a"][None, cols], params["mort_b"][None, cols],
            params["boys_per_girl"][None, cols], targets
        )
    return k_det, t_idx


def _rates_from_k_det(params, k_det, t_idx, rng=None):
    if rng is None:
        k = k_det
    else:
        drift_shock = params["mort_drift_se"][None] * rng.standard_normal((1, k_det.shape[1], 2))
        shocks = params["mort_noise"][None] * rng.standard_normal(k_det.shape)
        k = k_det + t_idx * drift_shock + np.cumsum(shocks, axis=0)
    return _rates_from_k(k, params["mort_a"][None], params["mort_b"][None])


def mortality_paths(params, years, rng=None, overrides=None):
    # returns (rates, life_exp) with shapes (years + 1, C, 2, 101) and (years + 1, C).
    # first row is start_year. rng=None turns the randomness off.
    # dragged life_exp paths shift the central k path to match exactly, keeping any random wobble.
    k_det, t_idx = _mortality_k_det(params, years, overrides=overrides)
    rates = _rates_from_k_det(params, k_det, t_idx, rng=rng)
    return rates, life_expectancy(rates, params["boys_per_girl"][None])


def _migration_det_sparse(params, years):
    # Precomputes deterministic flows only on non-zero off-diagonal corridors.
    base = np.array(params["migration_base"], dtype=float, copy=True)
    np.fill_diagonal(base, 0.0)
    nz_i, nz_j = np.nonzero(base)
    nz_base = base[nz_i, nz_j]
    slopes = params["gdp_slope"]
    beta = params["migration_beta"]
    years_ahead = np.arange(1, years + 2, dtype=float)[:, None]
    nz_det = nz_base[None, :] * np.exp(beta * (slopes[nz_j] - slopes[nz_i])[None, :] * years_ahead)
    return nz_i, nz_j, nz_det


def _sample_nz_flows(nz_det, sd, rng=None):
    if rng is None:
        return nz_det
    shocks = sd * rng.standard_normal(nz_det.shape) - 0.5 * sd * sd
    np.cumsum(shocks, axis=0, out=shocks)
    np.exp(shocks, out=shocks)
    shocks *= nz_det
    return shocks


def migration_flows(params, years, rng=None):
    # (years + 1, C, C), [t, i, j] = migrants from origin i to destination j in start_year + t.
    # start_year is CUTOFF_YEAR + 1, so t = 0 is 1 year ahead of the base year.
    C = len(params["countries"])
    nz_i, nz_j, nz_det = _migration_det_sparse(params, years)
    sd = float(params["migration_noise"]) / np.sqrt(5.0)
    nz_f = _sample_nz_flows(nz_det, sd, rng=rng)
    out = np.zeros((years + 1, C, C), dtype=float)
    out[:, nz_i, nz_j] = nz_f
    return out


def _migrant_weights(params):
    # (2, 101) sex-by-age migrant propensity profile, sums to 1
    male_share = float(params["migration_male_share"])
    age_shape = np.asarray(params["migration_age_shape"], dtype=float)
    age_shape = age_shape / age_shape.sum()
    return np.stack([male_share * age_shape, (1.0 - male_share) * age_shape], axis=0)


def _net_migration_by_age(N_cur, flows_t, mig_w, target_net=None):
    # Conserves migrants across age and sex by taking emigrants in proportion to each origin's
    # weighted population (N_cur * mig_w) and delivering the same age-sex mix to destinations.
    # If target_net (C,) is given, any override residual for a country is applied on top.
    C = N_cur.shape[0]
    weighted = np.maximum(N_cur, 0.0) * mig_w[None, :, :]          # (C, 2, 101)
    denom = weighted.sum(axis=(1, 2), keepdims=True)                # (C, 1, 1)
    p = np.where(denom > 1e-12, weighted / np.maximum(denom, 1e-12), mig_w[None, :, :])

    departures = flows_t.sum(axis=1)                                # (C,)
    emig = departures[:, None, None] * p                            # (C, 2, 101)
    immig = (flows_t.T @ p.reshape(C, -1)).reshape(C, 2, 101)       # (C, 2, 101)
    net_age = immig - emig
    net_total = flows_t.sum(axis=0) - departures                    # (C,)

    if target_net is not None:
        extra = target_net - net_total
        has_override = np.isfinite(extra)
        if np.any(has_override):
            extra_clean = np.where(has_override, extra, 0.0)
            pos = np.maximum(extra_clean, 0.0)[:, None, None] * mig_w[None, :, :]
            neg = np.minimum(extra_clean, 0.0)[:, None, None] * p
            net_age = net_age + pos + neg
            net_total = np.where(has_override, target_net, net_total)

    return net_age, net_total


def _rk4_step(N, m, mig_rate, dt):
    # Integrate dN/dtau = -m * N + mig_rate over one sub-step dt with classical 4th-order RK4.
    k1 = -m * N + mig_rate
    k2 = -m * (N + 0.5 * dt * k1) + mig_rate
    k3 = -m * (N + 0.5 * dt * k2) + mig_rate
    k4 = -m * (N + dt * k3) + mig_rate
    return N + (dt / 6.0) * (k1 + 2.0 * k2 + 2.0 * k3 + k4)


def _rk4_year(N, m, mig_rate, n_steps):
    # Exact algebraic equivalent of n_steps calls to _rk4_step(N, m, mig_rate, 1/n_steps)
    # when m and mig_rate are constant over the year.
    h = 1.0 / n_steps
    x = -m * h
    x2 = x * x
    x3 = x2 * x
    A = 1.0 + x + 0.5 * x2 + (1.0 / 6.0) * x3 + (1.0 / 24.0) * (x3 * x)
    B = h * (1.0 + 0.5 * x + (1.0 / 6.0) * x2 + (1.0 / 24.0) * x3)
    N_next = N
    for _ in range(n_steps):
        N_next = A * N_next + B * mig_rate
    return N_next


def _target_net_matrix(params, overrides, sim_years):
    mig_overrides = dragged_paths(params, overrides, "net_migration", sim_years)
    if not mig_overrides:
        return None
    T = len(sim_years)
    C = len(params["countries"])
    target_net_all = np.full((T, C), np.nan)
    for c, path in mig_overrides.items():
        target_net_all[:, c] = path
    return target_net_all


def simulate(params, years, seed=None, stochastic=True, dt=0.25, overrides=None):
    # one run from start_year for `years` years. rk4 steps of dt within each year,
    # then everyone ages up on 1 january and that year's births become age 0.
    # stochastic=False turns the randomness off. overrides are the app's dragged paths, see dragged_paths.
    # returns, with T = years + 1 and the first row start_year:
    #     years          (T,)            calendar years
    #     N              (T, C, 2, 101)  population on 1 january, sex 0 male / 1 female, age 100 = 100+
    #     flows          (T, C, C)       migrants from country i to country j during the year
    #     fertility      (T, C)          children per woman the run used
    #     life_exp       (T, C)          life expectancy at birth the run used, both sexes
    #     net_migration  (T, C)          people per year the run used
    rng = np.random.default_rng(seed) if stochastic else None
    C = len(params["countries"])
    T = years + 1
    sim_years = int(params["start_year"]) + np.arange(T)

    fert = fertility_paths(params, years, rng=rng, overrides=overrides)
    rates, life_exp = mortality_paths(params, years, rng=rng, overrides=overrides)
    flows = migration_flows(params, years, rng=rng)
    mig_w = _migrant_weights(params)
    target_net_all = _target_net_matrix(params, overrides, sim_years)

    n_steps = max(1, int(round(1.0 / dt)))
    N = np.empty((T, C, 2, 101), dtype=float)
    N[0] = np.maximum(np.asarray(params["pop_start"], dtype=float), 0.0)
    net_migration = np.empty((T, C), dtype=float)
    pop0_tot = np.maximum(N[0].sum(axis=(1, 2)), 1.0)

    for t in range(T):
        N_cur = N[t]
        target_t = target_net_all[t] if target_net_all is not None else None
        # flows are emigration rates: scale each origin's flows by its population relative to the start
        flows[t] *= (N_cur.sum(axis=(1, 2)) / pop0_tot)[:, None]
        mig_rate, net_t = _net_migration_by_age(N_cur, flows[t], mig_w, target_net=target_t)
        net_migration[t] = net_t

        if t == years:
            break

        N_next = np.maximum(_rk4_year(N_cur, rates[t], mig_rate, n_steps), 0.0)
        women_mid = 0.5 * (N_cur[:, 1] + N_next[:, 1])
        year_births = births(params, fert[t], women_mid)

        # On 1 January, everyone ages up by one year (100+ is open-ended) and births enter age 0
        N[t + 1, :, :, 1:100] = N_next[:, :, 0:99]
        N[t + 1, :, :, 100] = N_next[:, :, 99] + N_next[:, :, 100]
        N[t + 1, :, :, 0] = year_births

    return {
        "years": sim_years,
        "N": N,
        "flows": flows,
        "fertility": fert,
        "life_exp": life_exp,
        "net_migration": net_migration,
    }


def run_ensemble(params, n_runs, years, seed=None, overrides=None, dt=0.25):
    # n_runs stochastic runs of simulate, summarised for the app.
    # Deterministic override paths (life_exp bisection, GDP-adjusted base flows, targets)
    # are precomputed once across the ensemble, and life_expectancy output is skipped.
    ss = np.random.SeedSequence(seed)
    child_seeds = ss.spawn(n_runs)
    C = len(params["countries"])
    T = years + 1
    sim_years = int(params["start_year"]) + np.arange(T)
    n_steps = max(1, int(round(1.0 / dt)))

    # Precompute deterministic components once
    k_det, t_idx = _mortality_k_det(params, years, overrides=overrides)
    nz_i, nz_j, nz_det = _migration_det_sparse(params, years)
    sd_mig = float(params["migration_noise"]) / np.sqrt(5.0)
    mig_w = _migrant_weights(params)
    target_net_all = _target_net_matrix(params, overrides, sim_years)
    N0 = np.maximum(np.asarray(params["pop_start"], dtype=float), 0.0)
    pop0_tot = np.maximum(N0.sum(axis=(1, 2)), 1.0)
    fmat = np.zeros((C, C), dtype=float)

    totals = np.empty((n_runs, T, C), dtype=float)
    for r in range(n_runs):
        rng = np.random.default_rng(child_seeds[r])
        fert = fertility_paths(params, years, rng=rng, overrides=overrides)
        rates = _rates_from_k_det(params, k_det, t_idx, rng=rng)
        nz_f = _sample_nz_flows(nz_det, sd_mig, rng=rng)

        N_cur = N0
        totals[r, 0] = N_cur.sum(axis=(1, 2))
        for t in range(years):
            pop_ratio = N_cur.sum(axis=(1, 2)) / pop0_tot
            fmat[nz_i, nz_j] = nz_f[t] * pop_ratio[nz_i]
            target_t = target_net_all[t] if target_net_all is not None else None
            mig_rate, _ = _net_migration_by_age(N_cur, fmat, mig_w, target_net=target_t)
            N_next = np.maximum(_rk4_year(N_cur, rates[t], mig_rate, n_steps), 0.0)

            women_mid = 0.5 * (N_cur[:, 1] + N_next[:, 1])
            year_births = births(params, fert[t], women_mid)

            N_new = np.empty_like(N_cur)
            N_new[:, :, 1:100] = N_next[:, :, 0:99]
            N_new[:, :, 100] = N_next[:, :, 99] + N_next[:, :, 100]
            N_new[:, :, 0] = year_births
            N_cur = N_new
            totals[r, t + 1] = N_cur.sum(axis=(1, 2))

    quantiles = np.percentile(totals, [2.5, 10.0, 50.0, 90.0, 97.5], axis=0)
    return {"years": sim_years, "total_quantiles": quantiles}
