#!/usr/bin/env python3
"""Hold every change to the scores already reached.

    gate.py lock  <tag> <run>...       store runs as the baseline
    gate.py check <tag> <run>... [--allow-lost N]

A <run> is "<label>-<backend>"; <tag> names the result files written by
run-eval.sh ($root/results/<run>-<tag>.json, root = $GKE_EVAL_CORPORA). The
baseline (baseline.json, next to this script) holds case ids and outcomes
only, never question or note text.

A check fails when, on any run:
  * the right note is in the top 5 for fewer questions, overall or in any category
  * fewer questions are answered right
  * more answers are wrong, or wrong with high confidence
It also names each question that got worse, because equal totals can hide a
swap. --allow-lost sets how many individual questions per run may get worse
while the totals hold (default 0).
"""
import json, os, pathlib, sys

HERE = pathlib.Path(__file__).resolve().parent
ROOT = pathlib.Path(os.environ.get("GKE_EVAL_CORPORA") or pathlib.Path.home() / ".cache" / "gke-eval-corpora")
BASELINE = HERE / "baseline.json"


def outcomes(run, tag):
    path = ROOT / "results" / f"{run}-{tag}.json"
    if not path.exists() or not path.stat().st_size:
        sys.exit(f"missing or empty result: {path} (run run-eval.sh first)")
    out = {}
    for case in json.loads(path.read_text())["cases"]:
        positive = bool(case["expectedPathPatterns"])
        out[case["id"]] = [
            case["category"],
            int(positive),
            int(bool(case["hitAtK"])),
            int(positive and not case["abstained"] and not case["answeredWrong"]),
            int(case["answeredWrong"]),
            int(case["confidentWrong"]),
        ]
    return out


def totals(cases, category=None):
    rows = [c for c in cases.values() if category in (None, c[0])]
    return {"found": sum(c[2] for c in rows), "right": sum(c[3] for c in rows),
            "wrong": sum(c[4] for c in rows), "confident_wrong": sum(c[5] for c in rows),
            "answerable": sum(c[1] for c in rows), "n": len(rows)}


def check(run, old, new, allow_lost):
    problems = []
    if set(old) != set(new):
        return [f"case set changed: {len(set(old) - set(new))} missing, {len(set(new) - set(old))} added; lock again on purpose"]
    before, after = totals(old), totals(new)
    print(f"{run}: found {before['found']}->{after['found']}/{after['answerable']}  "
          f"answered right {before['right']}->{after['right']}  wrong {before['wrong']}->{after['wrong']}  "
          f"confident-wrong {before['confident_wrong']}->{after['confident_wrong']}  (n={after['n']})")
    for name in ("found", "right"):
        if after[name] < before[name]:
            problems.append(f"{name} fell {before[name]} -> {after[name]}")
    for name in ("wrong", "confident_wrong"):
        if after[name] > before[name]:
            problems.append(f"{name} rose {before[name]} -> {after[name]}")
    for category in sorted({c[0] for c in old.values()}):
        a, b = totals(old, category)["found"], totals(new, category)["found"]
        if b < a:
            problems.append(f"{category}: found fell {a} -> {b}")
    lost = [i for i in old if new[i][2] < old[i][2] or new[i][3] < old[i][3]
            or new[i][4] > old[i][4] or new[i][5] > old[i][5]]
    if lost:
        print("  got worse:", ", ".join(lost))
    if len(lost) > allow_lost:
        problems.append(f"{len(lost)} question(s) got worse (allowed {allow_lost})")
    return problems


def main(argv):
    allow = 0
    if "--allow-lost" in argv:
        at = argv.index("--allow-lost")
        allow = int(argv[at + 1])
        del argv[at:at + 2]
    if len(argv) < 3 or argv[0] not in ("lock", "check"):
        sys.exit(__doc__)
    command, tag, runs = argv[0], argv[1], argv[2:]
    baseline = json.loads(BASELINE.read_text()) if BASELINE.exists() else {}
    if command == "lock":
        for run in runs:
            baseline[run] = outcomes(run, tag)
            print("locked", run, totals(baseline[run]))
        lines = []
        for run in sorted(baseline):
            rows = ",\n".join(f"    {json.dumps(i)}: {json.dumps(v)}" for i, v in sorted(baseline[run].items()))
            lines.append(f"  {json.dumps(run)}: {{\n{rows}\n  }}")
        BASELINE.write_text("{\n" + ",\n".join(lines) + "\n}\n")
        return 0
    failed = False
    for run in runs:
        if run not in baseline:
            sys.exit(f"{run} has no locked baseline")
        for problem in check(run, baseline[run], outcomes(run, tag), allow):
            failed = True
            print("  FAIL", problem)
    print("GATE FAIL" if failed else "GATE PASS")
    return int(failed)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
