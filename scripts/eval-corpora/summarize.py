#!/usr/bin/env python3
"""Print headline and per-category numbers from one or more evaluator --json outputs."""

import collections
import json
import sys

KEYS = ["recallAtK", "top1Accuracy", "mrrAtK", "abstentionAccuracy", "wrongAnswerRate", "confidentWrongRate"]


def main() -> None:
    for path in sys.argv[1:]:
        data = json.load(open(path))
        metrics = data["metrics"]
        cases = data["cases"]
        print(path.rsplit("/", 1)[-1])
        print("  overall " + "  ".join(f"{key}={metrics.get(key)}" for key in KEYS))
        labels = collections.Counter(case["confidenceLabel"] for case in cases)
        print(f"  cases={len(cases)} abstained={sum(case['abstained'] for case in cases)} confidence={dict(labels)}")
        for category, item in sorted((data.get("categories") or {}).items()):
            m = item["metrics"]
            print(
                f"  {category:<16} n={item['totalCases']:<4} recall@5={m.get('recallAtK')} "
                f"top1={m.get('top1Accuracy')} abstention={m.get('abstentionAccuracy')} "
                f"confident-wrong={m.get('confidentWrongRate')}"
            )


if __name__ == "__main__":
    main()
