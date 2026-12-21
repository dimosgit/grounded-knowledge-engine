#!/bin/bash
# Download the public corpora used for GKE's real-text retrieval evaluation.
# Markdown and Parquet only, shallow and sparse; ~145 MB in total.
# Everything lands in $GKE_EVAL_CORPORA/raw (default ~/.cache/gke-eval-corpora), outside
# the repository, so it is never committed or scanned by the sanitization gate.
#
#   community-archive/obsidian-hub   6,586 notes   (no licence stated; local testing only)
#   jimbrig/KaaS                     1,890 notes   (no licence stated; local testing only)
#   obsidianmd/obsidian-help  en/      181 notes   (no licence stated; local testing only)
#   kubernetes/website content/en/docs 1,792 pages (CC-BY-4.0)
#   freshstack corpus + queries      LangChain, Godot (CC-BY-SA-4.0, Hugging Face)
set -euo pipefail
root="${1:-${GKE_EVAL_CORPORA:-$HOME/.cache/gke-eval-corpora}}/raw"
mkdir -p "$root" && cd "$root"

clone() { # repo dir pattern
  [ -d "$2" ] && return 0
  git clone -q --depth 1 --filter=blob:none --sparse "https://github.com/$1.git" "$2"
  git -C "$2" sparse-checkout set --no-cone "$3"
  echo "$2: $(find "$2" -name '*.md' | wc -l | tr -d ' ') Markdown files"
}
clone community-archive/obsidian-hub obsidian-hub '/**/*.md'
clone jimbrig/KaaS kaas '/**/*.md'
clone obsidianmd/obsidian-help obsidian-help '/en/**/*.md'
clone kubernetes/website kubernetes '/content/en/docs/**/*.md'

hf=https://huggingface.co/datasets/freshstack
for topic in langchain godot; do
  mkdir -p freshstack/corpus freshstack/queries
  [ -f "freshstack/corpus/$topic.parquet" ] ||
    curl -sfL -o "freshstack/corpus/$topic.parquet" "$hf/corpus-oct-2024/resolve/main/$topic/train-00000-of-00001.parquet"
  [ -f "freshstack/queries/$topic.parquet" ] ||
    curl -sfL -o "freshstack/queries/$topic.parquet" "$hf/queries-oct-2024/resolve/main/$topic/test-00000-of-00001.parquet"
  echo "freshstack/$topic: downloaded"
done
