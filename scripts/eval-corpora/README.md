# Real-text retrieval evaluation

GKE's built-in evals use the demo KB and synthetic text. These scripts test
retrieval and abstention on real, public Markdown: four vaults and two
FreshStack topics with human-checked answers. The corpora are downloaded to
`$GKE_EVAL_CORPORA` (default `~/.cache/gke-eval-corpora`), outside the
repository, and are never committed.

| Step                      | Command                                                                     |
| ------------------------- | --------------------------------------------------------------------------- |
| Download (~145 MB)        | `scripts/eval-corpora/fetch.sh`                                             |
| FreshStack workspaces     | `python3 -I scripts/eval-corpora/build-freshstack.py langchain` (and godot) |
| Vault workspaces, sample  | `python3 -I scripts/eval-corpora/prepare-vaults.py`                         |
| Apply checker verdicts    | `python3 -I scripts/eval-corpora/apply-checks.py`                           |
| Run one corpus            | `scripts/eval-corpora/run-eval.sh kaas sqlite baseline`                     |
| Compare with the baseline | `python3 -I scripts/eval-corpora/gate.py check <tag> kaas-sqlite …`         |
| Plain BM25 reference      | `python3 -I scripts/eval-corpora/bm25-reference.py <cases> <ws> <scan>`     |

The FreshStack scripts need `pandas` and `pyarrow`; the rest use the standard
library.

## Question sets

For each vault, 25 notes are drawn with a fixed seed. An agent that sees only
those notes writes 100 questions in five kinds:

- **exact**: in the note's own words.
- **paraphrase**: the same need without the note's distinctive words.
- **multi-note**: needs two linked notes.
- **unanswerable**: on topic, but no note answers it.
- **trap**: borrows a note's words, but asks for something no note contains.

A second agent that did not write them checks every case against the corpus:
keep, fix (add every other note that also answers it) or drop. Only checked
cases are scored. The case files stay in the corpus folder with the corpora.

## Metrics

Besides recall, top-1, MRR and abstention accuracy, the evaluator reports the
**wrong-answer rate** (answered, but no citation is a correct note, or answered
a question it should decline) and the **confident-wrong rate** (the same with a
high confidence label). The second is what a user trusts and is misled by.
With `GKE_OTEL=1` both go to any OpenTelemetry backend, tagged with
`GKE_EVAL_LABEL`; see [Send GKE telemetry to Dash0](../../docs/integrations/dash0.md).

## Hold the level

`npm run eval:golden` runs without a download and is part of the test suite. For
a change to retrieval or to the answer gate, also run the corpora and compare:

```sh
scripts/eval-corpora/run-eval.sh kaas sqlite my-change
python3 -I scripts/eval-corpora/gate.py check my-change kaas-sqlite
```

The check fails when a total gets worse and names every question that did, since
equal totals can hide a swap. `gate.py lock` moves the baseline: do that on
purpose, and give the reason in the commit. `GKE_EVAL_FLAGS=--semantic` runs a
corpus with search by meaning.

Tune on some corpora and leave the others alone until the design is final, then
run them once. A corpus stops being a fair test once a change was made because of
it: use a new one then. What each was used for, and the results, are in
[Retrieval quality](../../docs/retrieval-quality.md).
