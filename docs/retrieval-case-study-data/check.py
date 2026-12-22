"""Recompute the tables of ../retrieval-case-study.md from the raw results.

    python3 -I docs/retrieval-case-study-data/check.py

Checks that the question files still have the checksums taken before the first
search, then counts each round from its results per question.
"""

import hashlib
import json
from pathlib import Path

HERE = Path(__file__).resolve().parent
# Round 1 had no checksum. In round 2 one question is withheld from the main file
# (see the README), so its checksum d92590b8... no longer matches.
CHECKSUMS = {
    "round-2/questions-short.json": "0c1979163a0efbc1e020c9aae1701ac1ce8277a480682bc559ae83dfda48dc18",
    "round-3/questions.json": "fcc44fde64822e833fc6af014c082c9268a41bb4d4fccdc3be94ec6ae4023400",
    "round-4/questions.json": "c97c7e302d494bc98fac06898cab5c948a3d9d21965284cbef613640a1979848",
    "round-5/questions.json": "2788e10a3390ba876906c3868ae15f29a0e0cca7594498824c87c3c08c960249",
    "round-6/questions.json": "17d3b773af7f8d73de11401cda28b6b928cfdba09c0edca8fbc7a317fa8a1764",
}


def load(path):
    return json.loads((HERE / path).read_text())


def questions(number):
    """Right notes per question, with the corrections made for all versions alike."""
    cases = load(f"round-{number}/questions.json")["cases"]
    right = {case["id"]: [p.lower() for p in case["expectedPathPatterns"]] for case in cases}
    facts = {case["id"] for case in cases if case.get("fact")}
    corrections = HERE / f"round-{number}/corrections.json"
    if corrections.exists():
        found = json.loads(corrections.read_text())
        facts |= set(found["facts"])
        for name, change in found["labels"].items():
            right[name] = right[name] + [p.lower() for p in change.get("addPaths", [])]
            if change.get("unanswerable"):
                right[name] = []
    return right, facts


def count(rows, right):
    answerable = [r for r in rows if right[r["id"]]]
    share = lambda part, whole: f"{part}/{whole} ({100 * part / whole:.0f}%)" if whole else "-"

    def cited_right(row):
        return any(want in path.lower() for path in row["cited"] for want in right[row["id"]])

    facts = [r for r in rows if "factInReply" in r]
    high = [r for r in facts if r["answered"] and r["label"] == "high"]
    line = {"fact in reply": share(sum(r["factInReply"] for r in facts), len(facts))}
    if "cited" in rows[0]:
        wrong = [r for r in rows if r["answered"] and not cited_right(r)]
        line |= {
            "answered right": share(sum(r["answered"] and cited_right(r) for r in answerable), len(answerable)),
            "wrong": share(len(wrong), len(rows)),
            "wrong and high": share(sum(r["label"] == "high" for r in wrong), len(rows)),
            "declined": share(sum(not r["answered"] for r in answerable), len(answerable)),
        }
    line["high holds fact"] = share(sum(r["factInReply"] for r in high), len(high))
    if "replyTokens" in rows[0]:
        line["reply tokens"] = f"{sum(r['replyTokens'] for r in rows) / len(rows):.0f}"
    return line


def main():
    failed = False
    for path, expected in CHECKSUMS.items():
        same = hashlib.sha256((HERE / path).read_bytes()).hexdigest() == expected
        failed |= not same
        print("ok     " if same else "CHANGED", path)
    for number in range(1, 7):
        right, _ = questions(number)
        if number == 2:
            short = load("round-2/questions-short.json")["cases"]
            right |= {c["id"]: [p.lower() for p in c["expectedPathPatterns"]] for c in short}
        print(f"\nRound {number}: {len(right)} questions, {sum(map(bool, right.values()))} answerable")
        for version, rows in load(f"round-{number}/results.json").items():
            print(f"  {version}: " + "; ".join(f"{k} {v}" for k, v in count(rows, right).items() if v != "-"))
    raise SystemExit(failed)


if __name__ == "__main__":
    main()
