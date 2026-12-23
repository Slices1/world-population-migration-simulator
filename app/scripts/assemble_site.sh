#!/usr/bin/env bash
# Assembles the website into _site/ (used by the GitHub Pages workflow and for local previews).
# The team's simulator and parameters are copied in unchanged.
set -euo pipefail
cd "$(dirname "$0")/../.."

rm -rf _site
mkdir -p _site/model
cp -r app/index.html app/css app/js app/py app/assets _site/
for f in model/population_simulator.py model/params.npz; do
  if [ -f "$f" ]; then cp "$f" _site/model/; fi
done
echo "Site assembled in _site/"
