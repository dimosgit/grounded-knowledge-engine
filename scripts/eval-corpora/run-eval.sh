#!/bin/bash
# Run the retrieval evaluator on one prepared corpus and print the headline numbers.
#   scripts/eval-corpora/run-eval.sh <label> <backend: sqlite|bm25> [tag]
# <label> names both the case file ($root/cases/<label>.json) and the workspace
# ($root/ws/<label>), where root is $GKE_EVAL_CORPORA (default ~/.cache/gke-eval-corpora). Telemetry is sent only when the caller
# has already set GKE_OTEL=1 and an OTLP endpoint (see docs/integrations/dash0.md);
# GKE_EVAL_LABEL is set to <label> so runs can be compared in the backend.
set -euo pipefail
label="$1"; backend="$2"; tag="${3:-}"
root="${GKE_EVAL_CORPORA:-$HOME/.cache/gke-eval-corpora}"
scan=docs; [ -d "$root/ws/$label/notes" ] && scan=notes
out="$root/results/$label-$backend${tag:+-$tag}"
mkdir -p "$root/results"
GKE_EVAL_LABEL="$label" npx tsx tools/grounding/evaluate-retrieval.ts \
  --file "$root/cases/$label.json" --repo-root "$root/ws/$label" --scan-root "$scan" \
  --backend "$backend" --k 5 --json >"$out.json" 2>"$out.err" || true
python3 -I scripts/eval-corpora/summarize.py "$out.json"
