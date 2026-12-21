#!/usr/bin/env python3
"""Copy the downloaded vaults into GKE workspaces and pick the notes to ask about.

Each vault's Markdown is copied to <root>/ws/<name>/notes/ (paths preserved), so
one workspace layout serves every corpus. 25 sample notes (plus 20 spares) are
drawn with a fixed seed from notes of 120 to 1,500 words that are not index,
README or template pages. Question writers use only these notes, so the choice
of what to test is not biased by how easy a note is to find.

Usage: python3 -I scripts/eval-corpora/prepare-vaults.py [--root ~/.cache/gke-eval-corpora]
Writes <root>/sample-plan.json.
"""

import argparse
import json
import os
import pathlib
import random
import re
import shutil

CORPORA = {
    "obsidian-hub": "raw/obsidian-hub",
    "kaas": "raw/kaas",
    "obsidian-help": "raw/obsidian-help/en",
    "kubernetes": "raw/kubernetes/content/en/docs",
}
SEED = 20261221


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--root", default=os.environ.get("GKE_EVAL_CORPORA", os.path.expanduser("~/.cache/gke-eval-corpora")))
    args = parser.parse_args()
    root = pathlib.Path(args.root)
    plan = {}
    for name, rel in CORPORA.items():
        src = root / rel
        ws = root / "ws" / name / "notes"
        if ws.parent.exists():
            shutil.rmtree(ws.parent)
        eligible = []
        total = 0
        for file in sorted(src.rglob("*.md")):
            if "/.git/" in str(file):
                continue
            relpath = file.relative_to(src)
            target = ws / relpath
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(file, target)
            total += 1
            body = re.sub(r"^---.*?---", "", file.read_text(errors="ignore"), flags=re.S)
            words = len(re.findall(r"[A-Za-z]{3,}", body))
            if 120 <= words <= 1500 and not re.search(r"(index|readme|template)", relpath.name, re.I):
                eligible.append(str(pathlib.Path("notes") / relpath))
        random.Random(SEED).shuffle(eligible)
        plan[name] = {
            "workspace": str(ws.parent),
            "total": total,
            "eligible": len(eligible),
            "sample": eligible[:25],
            "spare": eligible[25:45],
        }
        print(f"{name}: {total} notes, {len(eligible)} eligible")
    (root / "sample-plan.json").write_text(json.dumps(plan, indent=1))


if __name__ == "__main__":
    main()
