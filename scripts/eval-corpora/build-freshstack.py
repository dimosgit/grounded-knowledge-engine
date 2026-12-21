#!/usr/bin/env python3
"""Turn a FreshStack topic into a GKE workspace and a retrieval eval set.

FreshStack (CC-BY-SA-4.0, https://huggingface.co/datasets/freshstack) pairs
real Stack Overflow questions with human-checked relevant chunks of GitHub
documentation. Each corpus chunk becomes one Markdown file with a fixed-width
name, so the evaluator's substring path matching cannot confuse two chunks.

Usage:
  python3 -I scripts/eval-corpora/build-freshstack.py <topic> [--root ~/.cache/gke-eval-corpora]

Reads  <root>/raw/freshstack/{corpus,queries}/<topic>.parquet (see fetch.sh)
Writes <root>/ws/freshstack-<topic>/docs/cNNNNNN.md
       <root>/cases/freshstack-<topic>.json
Needs pandas and pyarrow. Corpora live outside the repository ($GKE_EVAL_CORPORA, default ~/.cache/gke-eval-corpora).
"""

import argparse
import json
import os
import pathlib
import shutil

import pandas as pd


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("topic")
    parser.add_argument("--root", default=os.environ.get("GKE_EVAL_CORPORA", os.path.expanduser("~/.cache/gke-eval-corpora")))
    args = parser.parse_args()

    root = pathlib.Path(args.root)
    raw = root / "raw" / "freshstack"
    corpus = pd.read_parquet(raw / "corpus" / f"{args.topic}.parquet")
    queries = pd.read_parquet(raw / "queries" / f"{args.topic}.parquet")

    ws = root / "ws" / f"freshstack-{args.topic}"
    docs = ws / "docs"
    if ws.exists():
        shutil.rmtree(ws)
    docs.mkdir(parents=True)

    file_for = {}
    for index, row in enumerate(corpus.itertuples(index=False)):
        name = f"c{index:06d}.md"
        file_for[row._0] = name
        source = row._0.rsplit("_", 2)[0]
        url = (row.metadata or {}).get("url", "") if isinstance(row.metadata, dict) else ""
        body = row.text or ""
        (docs / name).write_text(
            f"---\ntitle: {json.dumps(source)}\nsource_url: {json.dumps(url)}\n---\n\n"
            f"# {source}\n\n{body}\n",
            encoding="utf-8",
        )

    cases = []
    skipped = 0
    for row in queries.itertuples(index=False):
        relevant = []
        for nugget in row.nuggets:
            for corpus_id in nugget["relevant_corpus_ids"]:
                name = file_for.get(corpus_id)
                if name and name not in relevant:
                    relevant.append(name)
        if not relevant:
            skipped += 1
            continue
        cases.append(
            {
                "id": f"fs-{args.topic}-{row.query_id}",
                "category": "freshstack-title",
                "query": row.query_title,
                "mode": "generic",
                "expectedPathPatterns": [f"/{name}" for name in relevant],
                "forbiddenPathPatterns": [],
            }
        )

    out = root / "cases" / f"freshstack-{args.topic}.json"
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(
        json.dumps(
            {
                "description": f"FreshStack {args.topic}: Stack Overflow titles against GitHub docs chunks (CC-BY-SA-4.0).",
                "cases": cases,
            },
            indent=2,
        ),
        encoding="utf-8",
    )
    print(f"{args.topic}: {len(file_for)} docs, {len(cases)} cases, {skipped} queries without a relevant chunk")


if __name__ == "__main__":
    main()
