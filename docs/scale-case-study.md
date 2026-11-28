# Scale case study: retrieval at 10k, 100k and 1M chunks

Date: 2026-11-28

Status: **phase 1 measured at 10k and 100k chunks; 1M chunks pending a quiet
machine (see [Limits](#limits)).** The numbers below come from a single process
on a laptop, not from a production deployment.

## Question

Does GKE's SQLite retrieval keep its latency and its answer quality as a
workspace grows from thousands of notes to a million indexed chunks? Where it
does not, what is the bottleneck, and can it be fixed without changing what
GKE returns?

## Method

- **Corpus.** `npm run bench:corpus -- --chunks N` writes a deterministic
  synthetic Markdown workspace: generated pseudo-words with a Zipf distribution
  (exponent 1.07), a vocabulary that grows with the corpus as Heaps' law
  predicts (40k words at 10k chunks, 400k at 1M), 12 to 28 paragraphs per note.
  The same seed always produces the same bytes (`npm run test:bench`). No real
  content is involved.
- **Eval set.** Each corpus ships its own `cases.json` for the existing
  evaluator: 80 exact (a unique code), 80 vague (four mid-frequency words
  planted together, with three distractor notes holding two of them each), 40
  partial (three of the four words plus a common word) and 40 negative (a code
  that exists nowhere). Every case is scored for abstention: positives must be
  answered and negatives declined. The minimums were set before any
  measurement: recall@5 0.95, top-1 0.85, abstention accuracy 0.9.
- **Workload.** 600 queries: half are two or three words drawn from the 5,000
  most frequent words, half are eval questions. Query caching is off.
- **Runner.** `npm run bench:scale -- --corpus DIR` drives the same
  `GroundingApplicationService` the CLI and MCP server use. It records index
  build time, peak memory and size, the periodic index re-check, search and
  grounded-answer latency (p50/p95/p99) with CPU time per operation, and runs
  the eval.
- **Comparison.** Before and after ran alternately on the same corpus and
  machine: before from a worktree of `main`, after from this branch.

## Results

| Chunks  | Version | Search p50 | Search p95 | Search p99 | CPU per search | Answer p50 | Eval (240 cases) | Abstention | Minimums |
| ------- | ------- | ---------- | ---------- | ---------- | -------------- | ---------- | ---------------- | ---------- | -------- |
| 10,196  | before  | 49.7 ms    | 75.5 ms    | 113 ms     | 46.7 ms        | 54.4 ms    | 22.4 s           | 0.20       | fail     |
| 10,196  | after   | 3.6 ms     | 19.9 ms    | 25 ms      | 8.3 ms         | 3.7 ms     | 1.0 s            | 1.00       | pass     |
| 101,438 | before  | 425 ms     | 660 ms     | 868 ms     | 381 ms         | 492 ms     | 205.5 s          | 0.23       | fail     |
| 101,438 | after   | 19–22 ms   | 186–214 ms | 268–360 ms | 61–66 ms       | 39–52 ms   | 3.5–4.3 s        | 1.00       | pass     |

After rows at 100k show the range of two runs. Recall@5 and top-1 were 1.0 in
every run, before and after: the speed fixes did not change what was found.

By query type at 100k after the fixes: code lookups p50 3 ms, planted
questions p50 7 ms, common-word queries p50 132 ms.

Index build at 100k: 5.5 to 5.8 CPU seconds, 234 MB on disk, under 310 MB
peak memory. At 1M (before the fixes): 175 s, 2.26 GB on disk, 850 MB peak
memory. The index re-check that a long-running server performs every 30
seconds (walk, stat and hash every file) took 22 to 33 ms at 10k, 65 to 82 ms at 100k
and 705 ms at 1M.

## What was wrong, and the fixes

1. **Compound lookup scanned the whole vocabulary on every query.** To match
   compounds ("approval" inside "preapproval"), each search ran
   `instr(term, ?) > 1` over every indexed word, once per long query word.
   That grows with vocabulary, which grows with the corpus. A CPU profile
   showed it at 80% of search time. **Fix:** the index build stores words of
   nine or more letters, the only ones that can qualify, in an FTS5 trigram
   table; the lookup reads only the words that contain the query word. Index
   version 6. `npm run test:compound-terms` checks that the result equals the
   old scan for every word and prefix of a test corpus.
2. **Every grounded answer loaded every document body.** The application
   service read all documents before searching, and the direct-answer step
   then kept the few it cited. **Fix:** documents are read lazily, and only
   the cited paths when the backend supports it (`getDocumentsByPath`).
   `npm run test:answer-document-paths` checks that 51 answers (17 fixture
   questions, three response modes) are identical.
3. **Strict mode answered questions about things that do not exist.** The
   gate counted matched query words, so "exact limit for Nacre-Delta" passed
   when ordinary words matched other notes, even though no note names
   Nacre-Delta. Only 8 or 9 of 40 such questions were declined. **Fix:** a
   question that names a term (a letter with a digit, or a capital after the
   first character, such as `TKT-4821`, `LumenKey`, `Nacre-Delta`) is
   declined in strict mode when no note contains that term. SQLite checks the
   term as a phrase through the index's own tokenizer; BM25 checks its tokens
   against chunk text, titles and paths. If the check itself fails, GKE
   answers as before. `npm run test:named-term-gate` covers both backends,
   present and absent terms and non-strict mode.

All existing gates (`npm run test:gke`, including the retrieval category
minimums on both backends) pass with the changes.

## Limits

- **Machine.** A 16 GB laptop that was swapping heavily (about 26 GB of swap
  in use) throughout. CPU time per operation is reported next to wall time
  because it is less affected; the 1M run is pending a quiet machine.
- **Single process.** These are in-process latencies. HTTP serving,
  concurrency and multi-tenant isolation are not measured yet.
- **Synthetic text.** The most frequent pseudo-words behave like stopwords that
  are not filtered, so common-word queries are a harsh case: their cost is
  SQLite ranking every chunk that holds such a word.
- **Known costs that still grow with the corpus.** The index re-check every
  30 seconds, the full-row substring fallback that runs only when full-text
  search finds nothing, and the full rebuild on any change.

## Reproduce

```bash
npm run bench:corpus -- --chunks 100000
npm run bench:scale -- --corpus .cache/scale-bench/100000
```

Results are written to `.cache/scale-bench/<chunks>/results-sqlite.json`.
