// Runs Python (Pyodide) off the main thread so the page stays responsive while the model runs.
// Loads the team's model/population_simulator.py and model/params.npz unchanged, plus the bridge.

const PYODIDE_URL = "https://cdn.jsdelivr.net/pyodide/v0.28.3/full/";
importScripts(PYODIDE_URL + "pyodide.js");

const site = new URL("../", self.location.href);   // site root (this file lives in js/)
let pyodide = null;
let bridge = null;

async function fetchFile(path, binary) {
  const res = await fetch(new URL(path, site), { cache: "no-cache" });
  if (!res.ok) return null;
  return binary ? new Uint8Array(await res.arrayBuffer()) : await res.text();
}

async function init({ forcePlaceholder }) {
  pyodide = await loadPyodide({ indexURL: PYODIDE_URL });
  await pyodide.loadPackage("numpy");
  const dir = "/home/pyodide";
  const files = [
    ["model/population_simulator.py", "population_simulator.py", false],
    ["model/params.npz", "params.npz", true],
    ["py/bridge.py", "bridge.py", false],
    ["py/placeholder_simulator.py", "placeholder_simulator.py", false],
    ["py/placeholder_params.npz", "placeholder_params.npz", true],
  ];
  const fetched = await Promise.all(files.map(([src, , bin]) => fetchFile(src, bin)));
  files.forEach(([, name], i) => {
    if (fetched[i] !== null) pyodide.FS.writeFile(`${dir}/${name}`, fetched[i]);
  });
  pyodide.FS.chdir(dir);
  await pyodide.runPythonAsync(`import sys\nif "${dir}" not in sys.path: sys.path.insert(0, "${dir}")`);
  bridge = pyodide.pyimport("bridge");
  return JSON.parse(bridge.init(Boolean(forcePlaceholder)));
}

self.onmessage = async (event) => {
  const { id, type, payload } = event.data;
  try {
    let result;
    if (type === "init") result = await init(payload || {});
    else if (type === "unPaths") result = JSON.parse(bridge.set_un_paths(JSON.stringify(payload)));
    else if (type === "run") result = JSON.parse(bridge.run(JSON.stringify(payload)));
    else if (type === "forecast") result = JSON.parse(bridge.forecast());
    else throw new Error(`unknown message ${type}`);
    self.postMessage({ id, ok: true, result });
  } catch (err) {
    self.postMessage({ id, ok: false, error: String(err && err.message ? err.message : err) });
  }
};
