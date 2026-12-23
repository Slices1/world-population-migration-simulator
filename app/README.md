# Website (AI-generated)

Everything in `app/` is AI-generated and contains no model logic. The site runs the team's
`model/population_simulator.py` unchanged in the browser using Pyodide (Python compiled to
WebAssembly), with `model/params.npz` as its parameters.

Until the simulator has the interface below, the site runs `py/placeholder_simulator.py`. It just
follows the UN projection and reacts crudely to edits, so the interface can be tested. The status
pill in the top right says which one is running; click it to see why.

## What the site needs from `population_simulator.py`

The full contract is the docstring at the top of `py/bridge.py`. In short:

- `load_params(path)` returns a dict of arrays, including `"countries"`: ISO3 codes in the
  simulator's order.
- `simulate(params, years, seed=None, stochastic=True, dt=0.25, overrides=None)` returns
  `{"years", "N", "flows", "fertility", "life_exp", "net_migration"}`.
  - `N` has shape `(T, C, 2, 101)`: population on 1 January.
  - `flows` has shape `(T, C, C)`: migrants from country i to country j.
  - `fertility`, `life_exp` and `net_migration` each have shape `(T, C)`: the rates the run actually
    used. With `overrides=None` they are the model's own forecast, which the
    "Model's own forecast" points start from and Reset returns to. If `net_migration` is missing,
    the site works it out from `flows`. If `fertility` or `life_exp` is missing, that chart can't be
    edited in that mode.
- `run_ensemble(params, n_runs, years, seed=None, overrides=None)` returns
  `{"years", "total_quantiles"}`, where `total_quantiles` has shape `(5, T, C)`.
- `overrides` maps an ISO3 code to any of `"fertility"`, `"life_exp"` and `"net_migration"`. Each value
  is a `(years, values)` pair covering every year from the start year to 2100. In the default
  "UN assumptions" mode, every country gets the UN paths, plus any points the user has dragged. In
  "Model's own forecast" mode, only the series the user has dragged are overridden (`None` if
  nothing has been dragged).

The simulator must import only numpy, and must not load files when imported. Python 3.13 and
numpy 2.2 run in the browser.

## Files

| Path | What it is |
|---|---|
| `index.html`, `css/`, `js/` | The page: map view, country view, draggable assumption charts |
| `js/sim-worker.js` | Runs Python in a background thread so the page stays responsive |
| `py/bridge.py` | Calls the simulator and shrinks its output for the page |
| `py/placeholder_simulator.py`, `py/placeholder_params.npz` | Stand-in model until the real one exists |
| `assets/world.json` | Simplified Natural Earth country shapes |
| `assets/data/` | UN history and projection per country, for the charts and Reset values |
| `scripts/build_app_data.py` | Rebuilds `assets/` and the placeholder inputs from `model/data/` |
| `scripts/assemble_site.sh` | Copies the site and the team's model into `_site/`; used by the deploy workflow |

## Running locally

```bash
bash app/scripts/assemble_site.sh
```

```bash
python3 -m http.server 8766 --directory _site
```

Then open http://localhost:8766. Add `?placeholder` to the address to force the placeholder model.

To rebuild the data files after changing the raw downloads:

```bash
.venv/bin/python app/scripts/build_app_data.py
```
