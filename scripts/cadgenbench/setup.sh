#!/usr/bin/env bash
# Creates the Python env for the official CADGenBench scorer.
#
# Pinned to what the leaderboard's eval image runs: cadgenbench at 8ae1432 and
# dependencies resolved as of that image's build date (2026-06-27). Without the
# date pin, uv picks build123d 0.13 / OCP 8, whose Bnd_Box binding breaks
# analyze_step ("Unable to convert function return value ... Bnd_Box::Limits"),
# so every candidate fails the validity gate.
#
# Everything lands in $CGB_HOME (default ~/.cache/shapeitup-cadgenbench).
set -euo pipefail

CGB_HOME="${CGB_HOME:-$HOME/.cache/shapeitup-cadgenbench}"
CADGENBENCH_SHA=8ae143221935ecece1d3d4b5141f3afa4e915988
EVAL_IMAGE_DATE=2026-06-27T09:44:20Z

mkdir -p "$CGB_HOME"

UV="$(command -v uv || true)"
if [ -z "$UV" ]; then
  python3 -m venv "$CGB_HOME/uvboot"
  "$CGB_HOME/uvboot/bin/pip" install -q uv
  UV="$CGB_HOME/uvboot/bin/uv"
fi

"$UV" venv -q --allow-existing -p 3.12 "$CGB_HOME/venv"
"$UV" pip install -q -p "$CGB_HOME/venv/bin/python" \
  --exclude-newer "$EVAL_IMAGE_DATE" \
  "cadgenbench @ git+https://github.com/huggingface/cadgenbench.git@$CADGENBENCH_SHA" \
  "pyvista==0.48.4"

echo "Scorer ready. Run the benchmark with:"
echo "  $CGB_HOME/venv/bin/python scripts/cadgenbench/cgb.py --help"
