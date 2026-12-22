#!/usr/bin/env python3
"""Apply an independent checker's verdicts to generated question sets.

Each generated set (<root>/cases/<corpus>.draft.json) is reviewed by a second
agent that did not write it. Its verdicts (<root>/cases/check-*.json) are applied
here: "drop" removes a case, "fix" adds the other notes that also answer it
and/or replaces the wording, "keep" leaves it. The result is <root>/cases/<corpus>.json,
the set the evaluator runs. Unknown or missing verdicts are reported and the case
is dropped, so nothing unchecked is scored.

Usage: python3 -I scripts/eval-corpora/apply-checks.py [--root ~/.cache/gke-eval-corpora]
"""

import argparse
import collections
import json
import os
import pathlib


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--root", default=os.environ.get("GKE_EVAL_CORPORA", os.path.expanduser("~/.cache/gke-eval-corpora")))
    args = parser.parse_args()
    cases_dir = pathlib.Path(args.root) / "cases"

    verdicts = {}
    for check in sorted(cases_dir.glob("check-*.json")):
        for item in json.load(open(check))["verdicts"]:
            verdicts[(item["corpus"], item["id"])] = item

    for draft in sorted(cases_dir.glob("*.draft.json")):
        corpus = draft.name[: -len(".draft.json")]
        data = json.load(open(draft))
        total = len(data["cases"])
        kept, tally = [], collections.Counter()
        for case in data["cases"]:
            verdict = verdicts.get((corpus, case["id"]))
            outcome = verdict["verdict"] if verdict else "unchecked"
            tally[(case["category"], outcome)] += 1
            if outcome not in ("keep", "fix"):
                continue
            case = dict(case)
            if outcome == "fix":
                for extra in verdict.get("addPaths") or []:
                    if extra not in case["expectedPathPatterns"]:
                        case["expectedPathPatterns"].append(extra)
                if verdict.get("query"):
                    case["query"] = verdict["query"]
            for key in ("evidence", "lureNote"):
                case.pop(key, None)
            kept.append(case)
        data["description"] += " Checked by an independent agent; dropped cases removed."
        data["cases"] = kept
        (cases_dir / f"{corpus}.json").write_text(json.dumps(data, indent=2))
        summary = collections.defaultdict(dict)
        for (category, outcome), count in tally.items():
            summary[category][outcome] = count
        print(f"{corpus}: {len(kept)} kept of {total}", dict(summary))


if __name__ == "__main__":
    main()
