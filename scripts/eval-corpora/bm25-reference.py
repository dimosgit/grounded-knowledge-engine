#!/usr/bin/env python3
"""Plain Okapi BM25 over a workspace, as a reference point for GKE's retrieval.

Scores each case's query against every Markdown file under <workspace>/<scan-root>
with textbook BM25 (k1=1.2, b=0.75, lowercase word tokens, no stemming, no
stopword list) and reports recall@k, top-1 and MRR@k with the same substring
path matching the GKE evaluator uses. No dependencies beyond the standard library.

Usage:
  python3 -I scripts/eval-corpora/bm25-reference.py <cases.json> <workspace> <scan-root> [--k 5]
"""

import argparse
import collections
import json
import math
import pathlib
import re

TOKEN = re.compile(r"[a-z0-9_]+")


def tokens(text: str) -> list[str]:
    return TOKEN.findall(text.lower())


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("cases")
    parser.add_argument("workspace")
    parser.add_argument("scan_root")
    parser.add_argument("--k", type=int, default=5)
    parser.add_argument("--dump", help="write per-case ranks and top paths to this JSON file")
    args = parser.parse_args()

    root = pathlib.Path(args.workspace)
    paths, lengths, postings = [], [], collections.defaultdict(list)
    for file in sorted((root / args.scan_root).rglob("*.md")):
        counts = collections.Counter(tokens(file.read_text(encoding="utf-8", errors="ignore")))
        doc = len(paths)
        paths.append(str(file.relative_to(root)))
        lengths.append(sum(counts.values()))
        for term, tf in counts.items():
            postings[term].append((doc, tf))
    n = len(paths)
    avg = sum(lengths) / max(1, n)
    k1, b = 1.2, 0.75

    cases = json.load(open(args.cases))["cases"]
    hits = top1 = 0
    rr = 0.0
    positives = 0
    per_case = []
    for case in cases:
        patterns = [p.lower() for p in case.get("expectedPathPatterns", [])]
        if not patterns:
            continue
        positives += 1
        scores = collections.defaultdict(float)
        for term in set(tokens(case["query"])):
            plist = postings.get(term)
            if not plist:
                continue
            idf = math.log(1 + (n - len(plist) + 0.5) / (len(plist) + 0.5))
            for doc, tf in plist:
                scores[doc] += idf * tf * (k1 + 1) / (tf + k1 * (1 - b + b * lengths[doc] / avg))
        ranked = sorted(scores, key=scores.get, reverse=True)[: args.k]
        rank = next(
            (i + 1 for i, doc in enumerate(ranked) if any(p in paths[doc].lower() for p in patterns)),
            None,
        )
        per_case.append({"id": case["id"], "rank": rank, "top": [paths[d] for d in ranked[:3]]})
        if rank:
            hits += 1
            rr += 1 / rank
            top1 += rank == 1
    if args.dump:
        json.dump(per_case, open(args.dump, "w"), indent=1)
    print(
        json.dumps(
            {
                "docs": n,
                "cases": positives,
                f"recallAt{args.k}": round(hits / positives, 4),
                "top1Accuracy": round(top1 / positives, 4),
                f"mrrAt{args.k}": round(rr / positives, 4),
            }
        )
    )


if __name__ == "__main__":
    main()
