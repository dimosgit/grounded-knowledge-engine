# Scale case study: retrieval from 8k to 1M chunks

Date: 2026-11-28

Status: **measured on one laptop from 8k to 1M chunks, in-process and through
the MCP server, with one client and with up to 64 calls in flight.** Not a
production deployment: HTTP serving and multi-tenant isolation are not
measured yet (see [Limits](#limits)).

Updated 2026-12-21 with [Concurrent calls](#concurrent-calls).

## Question

Does GKE's SQLite retrieval keep its latency and its answer quality as a
workspace grows from thousands of notes to a million indexed chunks? Where it
does not, what is the bottleneck, and can it be fixed without changing what
GKE returns?

## Method

- **Corpus.** `npm run bench:corpus -- --chunks N` writes a deterministic
  synthetic Markdown workspace: words with a Zipf distribution (exponent
  1.07) and a vocabulary that grows with the corpus as Heaps' law predicts
  (40k words at 10k chunks, 400k at 1M), 12 to 28 paragraphs per note. The
  same seed always produces the same bytes (`npm run test:bench`). No real
  content is involved.
- **Two corpus modes.** In the default mode the 76 most frequent ranks are
  GKE's stopwords, as in natural text where function words lead the
  frequency list ("the" is about 7% of English words). `--no-stopwords` fills
  every rank with invented words: a harsh case where the commonest words,
  present in nearly every chunk, are never dropped from a query. Stopwords
  are short, so the default mode yields about 18% fewer chunks for the same
  target.
- **Eval set.** Each corpus ships its own `cases.json` for the existing
  evaluator: 80 exact (a unique code), 80 vague (four mid-frequency words
  planted together, with three distractor notes holding two of them each), 40
  partial (three of the four words plus a common word) and 40 negative (a code
  that exists nowhere). Every case is scored for abstention: the 200 positives
  must be answered and the 40 negatives declined. The minimums were set before
  any measurement: recall@5 0.95, top-1 0.85, abstention accuracy 0.9.
- **Workload.** 600 queries: half are two or three content words drawn from
  the 5,000 most frequent, half are eval questions. Query caching is off.
- **Runner.** `npm run bench:scale -- --corpus DIR` drives the same
  `GroundingApplicationService` the CLI and MCP server use. It records index
  build time, peak memory and size, the periodic index re-check, search and
  grounded-answer latency (p50/p95/p99) with CPU time per operation, and runs
  the eval.
- **Comparison.** Before and after ran alternately on the same corpus and
  machine: before from a worktree of `main` (0.2.4), after from this branch.
  At the largest size the before run used 100 searches and 10 answers and
  skipped the eval, since each old search took seconds.

## Results

Default corpus (stopwords at the top ranks):

| Chunks  | Version | Search p50 | Search p95 | Search p99 | CPU per search | Answer p50 | Answer p99 | Eval (240 cases) | Negatives declined | Minimums |
| ------- | ------- | ---------- | ---------- | ---------- | -------------- | ---------- | ---------- | ---------------- | ------------------ | -------- |
| 8,126   | before  | 32 ms      | 59 ms      | 63 ms      | 36 ms          | 35 ms      | 77 ms      | 19.2 s           | 0.13               | fail     |
| 8,126   | after   | 1.8 ms     | 2.7 ms     | 3.3 ms     | 1.9 ms         | 2.0 ms     | 6.4 ms     | 0.8 s            | 1.00               | pass     |
| 82,090  | before  | 270 ms     | 518 ms     | 553 ms     | 298 ms         | 357 ms     | 720 ms     | 168.2 s          | 0.25               | fail     |
| 82,090  | after   | 3.5 ms     | 8.2 ms     | 11.2 ms    | 4.0 ms         | 3.7 ms     | 13.5 ms    | 1.6 s            | 1.00               | pass     |
| 822,986 | before  | 3,814 ms   | 7,033 ms   | 7,783 ms   | 2,385 ms       | 8,779 ms   | 14,693 ms  | not run          | not run            | not run  |
| 822,986 | after   | 15.8 ms    | 66 ms      | 97 ms      | 20 ms          | 22 ms      | 94 ms      | 13.0 s           | 1.00               | pass     |

Harsh corpus (`--no-stopwords`):

| Chunks    | Version | Search p50 | Search p95 | Search p99 | CPU per search | Answer p50 | Eval (240 cases) | Negatives declined | Minimums |
| --------- | ------- | ---------- | ---------- | ---------- | -------------- | ---------- | ---------------- | ------------------ | -------- |
| 10,196    | before  | 50 ms      | 75 ms      | 113 ms     | 47 ms          | 54 ms      | 22.4 s           | 0.20               | fail     |
| 10,196    | after   | 2.6 ms     | 10.9 ms    | 12.2 ms    | 4.7 ms         | 2.6 ms     | 0.9 s            | 1.00               | pass     |
| 101,438   | before  | 425 ms     | 660 ms     | 868 ms     | 381 ms         | 492 ms     | 205.5 s          | 0.23               | fail     |
| 101,438   | after   | 7.1 ms     | 92 ms      | 105 ms     | 30 ms          | 15.8 ms    | 2.1 s            | 1.00               | pass     |
| 1,002,706 | before  | 10,173 ms  | 41,375 ms  | 45,037 ms  | 4,122 ms       | 20,127 ms  | not run          | not run            | not run  |
| 1,002,706 | after   | 49 ms      | 930 ms     | 1,100 ms   | 268 ms         | 56 ms      | 23.1 s           | 1.00               | pass     |

Recall@5 and top-1 were 1.0 in every eval that ran, before and after, and in
every run that scored it no positive question was declined: the speed fixes did not change what was
found. The harsh tail at 1M comes from queries made only of words present in
nearly every chunk; SQLite scores every such chunk, and in natural text those
words are stopwords that GKE drops.

Index build at 823k chunks (default corpus): 71 s wall and 43 CPU seconds
after, 156 s and 55 CPU seconds before; 1.68 GB on disk (before 1.63 GB);
606 MB peak memory (before 671 MB). The index re-check that a long-running
server performs every 30 seconds took 380 ms after and 646 ms before at that
size; its file walk alone fell from 429–545 ms to 162–175 ms with an
identical file list and manifest hash.

## Through the MCP server

Agents reach GKE through the MCP server, not in-process.
`npm run bench:mcp -- --corpus DIR --backend sqlite|bm25` starts the real
stdio server on the corpus with its default settings (index re-check every 15
seconds, query cache on, writes off) and times each `tools/call` round trip at
the client: 600 `kb.search` calls with the query cache bypassed, 60 strict
`kb.answer_and_capture` calls, the first 100 searches repeated within the
cache window, and all 240 eval cases through `kb.answer_and_capture`. There a
positive counts only if it is answered and cites the expected note, and a
negative only if it is declined. The server's memory is sampled every 250 ms.

Default corpus, after the fixes below (latencies in ms):

| Chunks  | Backend | First call          | Search p50 | Search p95 | Search p99 | Search max | Answer p50 | Answer p99 | Repeated search p50 | Eval through MCP | Server peak memory |
| ------- | ------- | ------------------- | ---------- | ---------- | ---------- | ---------- | ---------- | ---------- | ------------------- | ---------------- | ------------------ |
| 8,126   | SQLite  | 35 ms               | 1.8        | 2.8        | 3.3        | 4.3        | 2.0        | 4.8        | 0.10                | 240/240          | 129 MB             |
| 8,126   | BM25    | 120 ms              | 2.0        | 5.8        | 7.6        | 10         | 2.7        | 8.3        | 0.09                | 240/240          | 283 MB             |
| 82,090  | SQLite  | 146 ms              | 4.8        | 13.0       | 19.9       | 34         | 4.0        | 14.2       | 0.10                | 240/240          | 130 MB             |
| 82,090  | BM25    | 757 ms              | 8.7        | 43.8       | 59.6       | 102        | 20.6       | 83.2       | 0.09                | 240/240          | 885 MB             |
| 822,986 | SQLite  | 1.9 s               | 18.7       | 68         | 110        | 424        | 21.9       | 107        | 0.09                | 240/240          | 202 MB             |
| 822,986 | BM25    | crashed after 108 s | –          | –          | –          | –          | –          | –          | –                   | –                | 3.6 GB at crash    |

The first call opens the index, already on disk in these runs except for BM25
at 823k chunks. Building the 823k SQLite index inside the server took 65.8 s
at 775 MB peak memory. The SQLite rows were measured after fixes 7 to 9; the
in-process tables above, before them.

- **MCP adds about 0.1 ms per call; it is not faster.** On the same code
  before fixes 7 to 9, answer p50 at 8k chunks was 2.1 ms through MCP and
  2.0 ms in-process, and the answer time the server reports is within 0.2 ms
  of the client's at every size. Only a repeated question is faster, served
  from the query cache in 0.1 ms.
- **The in-memory BM25 backend does not scale.** It was the server's
  default until this study (see [Switching the default](#switching-the-default)).
  It keeps its whole index in the JavaScript heap and saves it as one JSON
  file (178 MB at 82k chunks). At 82k chunks it answers about five times
  slower than SQLite and holds seven times the memory. At 823k chunks the
  server ran out of its 4.3 GB heap while building the index and aborted.
  SQLite serves that workspace at 19 ms p50.
- **The 424 ms maximum at 823k is the index re-check** landing on a call. By
  contract an outside edit must show on the first call after the 15-second
  window, so that call waits for the walk.
- BM25 declined more of the 60 timed answers, the first 60 workload queries
  (37 at 8k chunks and 28 at 82k, against 4 for SQLite at both sizes). The
  cause was a SQLite scoring bug, fix 8 below; after it SQLite declines 36
  and 19. On the eval set both backends score 240/240.

## Concurrent calls

Every measurement above sends one call at a time. An agent host can send
several at once, and a long-running server sees them in bursts with idle time
between. `npm run bench:mcp -- --corpus DIR --concurrency 1,4,16,64` runs
that shape through the same stdio server with its default settings. Before
each stage it waits out the 15-second index re-check window, as happens
between bursts, then sends 100 strict `kb.answer_and_capture` questions with
that many in flight. Every question is unique across the ramp, so the query
cache never answers.

10. **Every call in a burst re-checked the index on its own.** When the
    re-check window had expired, each call that arrived walked and hashed the
    whole workspace itself, with no shared in-progress re-check. With 64 calls
    in flight that meant 64 walks competing for the same disk and threads, and
    all of them finished late. The cause was found in OpenTelemetry traces of
    a load test: in the slowest call, about 2.5 s passed before retrieval
    started, and retrieval itself took 3 ms. **Fix:** concurrent calls share
    one re-check. A forced refresh still runs its own, so it always sees
    the files as they are when it was asked. A failed re-check rejects every
    caller waiting on it and is not kept. `npm run test:index-recheck-sharing`
    checks that 32 calls after expiry do exactly one walk, and covers an edit,
    a failure and a forced refresh.

Before is the same code with fix 10 reverted, after is the code with it. The two ran
alternately, twice each per size. Ranges span the two runs. Latencies are at
the client, in ms. There were no errors in any run. The eight raw results
are in [`scale-case-study-data/concurrency/`](scale-case-study-data/concurrency/).

| Chunks  | In flight | p95 before    | p95 after   | Max before    | Max after   | Answers/s before | Answers/s after |
| ------- | --------- | ------------- | ----------- | ------------- | ----------- | ---------------- | --------------- |
| 82,090  | 1         | 9–18          | 9–37        | 59–74         | 70–98       | 109–194          | 69–171          |
| 82,090  | 4         | 117–128       | 30–42       | 359–396       | 82–107      | 53–62            | 121–171         |
| 82,090  | 16        | 769–843       | 348–363     | 849–934       | 349–363     | 57–71            | 94–108          |
| 82,090  | 64        | 2,688–4,459   | 624–1,282   | 2,898–4,857   | 624–1,283   | 21–35            | 78–160          |
| 822,986 | 1         | 71–75         | 69–70       | 440–646       | 400–411     | 28–33            | 35–36           |
| 822,986 | 4         | 210–285       | 201–203     | 1,548–1,569   | 597–629     | 23–24            | 31–32           |
| 822,986 | 16        | 5,438–5,459   | 758–811     | 5,592         | 814–909     | 12               | 28              |
| 822,986 | 64        | 26,044–26,634 | 4,094–4,145 | 26,408–26,855 | 4,095–4,145 | 3.5–3.6          | 24              |

- **Before, throughput fell as calls were added.** At 823k chunks, 64 calls
  in flight managed 3.5 answers a second, a tenth of the one-at-a-time rate,
  and the slowest waited 27 s. After, throughput holds near the one-at-a-time
  rate at every level: 24 to 36 answers a second at 823k chunks.
- **One call is unaffected,** as expected: with one call in flight there is
  only one walk either way. The single-client tables above still hold. At
  82k chunks the one-at-a-time rows vary between runs by up to two times on
  this laptop, in both versions.
- **Latency still grows with calls in flight.** At 823k chunks, 64 calls in
  flight wait about 4 s at p95: each waits for the calls ahead of it,
  about 40 ms apiece under that load. A search runs synchronously on Node's
  main thread (`node:sqlite`'s `DatabaseSync`), so calls queue instead of
  running in parallel. The fix
  removed the waste. It did not add parallelism. Serving many agents at that
  size needs search off the main thread or more than one server process.

## What was wrong, and the fixes

1. **Every search read every matching chunk row.** The query joined each
   full-text match to its chunk row, text included, before sorting and
   keeping the top window, so a common word meant hundreds of thousands of
   random page reads. A process sample at 1M chunks showed 1,343 of 1,813
   main-thread samples in `pread`. **Fix:** rank over the full-text index
   alone, using a narrow covering index (`id, is_archive, track, module,
path`) only when a filter is active, then read full rows for the window
   only. The archive filter is skipped when the index holds no archived
   chunks, counted at build. A common-word query on the harsh 1M corpus went
   from 6.7–7.9 s to about 0.45 s. `npm run test:fts-window` checks 1,196 result windows
   (fixtures and a synthetic corpus, with and without archived notes, track,
   module and path filters, two window sizes) against the original query, row
   for row.
2. **Compound lookup scanned the whole vocabulary on every query.** To match
   compounds ("approval" inside "preapproval"), each search ran
   `instr(term, ?) > 1` over every indexed word, once per long query word. A
   CPU profile at 10k chunks put it at 80% of search time, and it grows with
   the vocabulary. **Fix:** the build stores words of nine or more letters,
   the only ones that can qualify, in an FTS5 trigram table; the lookup reads
   only the words that contain the query word. `npm run test:compound-terms`
   checks the result equals the old scan for every word and prefix of a test
   corpus.
3. **Every grounded answer loaded every document body.** The application
   service read all documents before searching; the direct-answer step then
   kept the few it cited. **Fix:** documents are read lazily, and only the
   cited paths when the backend supports it (`getDocumentsByPath`).
   `npm run test:answer-document-paths` checks that 51 answers (17 fixture
   questions, three response modes) are identical.
4. **Strict mode answered questions about things that do not exist.** The
   gate counted matched query words, so "exact limit for Nacre-Delta" passed
   when ordinary words matched other notes, although no note names
   Nacre-Delta. Only 13% to 25% of such questions were declined. **Fix:** a
   question that names a term (a letter with a digit, or a capital after the
   first character, such as `TKT-4821`, `LumenKey`, `Nacre-Delta`) is
   declined in strict mode when no note contains that term. SQLite checks the
   term as a phrase through the index's own tokenizer; BM25 checks its tokens
   against chunk text, titles and paths. If the check itself fails, GKE
   answers as before. `npm run test:named-term-gate` covers both backends,
   present and absent terms and non-strict mode.
5. **The periodic re-check stat'ed files one at a time.** **Fix:** a folder's
   files are stat'ed concurrently; the result is sorted as before.
6. **A long-running server reloaded its index every 15 seconds.** When the
   re-check window expired, both backends walked and hashed the files, which
   is required. Then, even when nothing had changed, BM25 re-read and parsed
   its whole JSON index file, and SQLite reopened the database with a fresh
   retriever, discarding the query cache. Through MCP at 82k chunks this made
   BM25's slowest search 930 ms. **Fix:** the open index keeps the hash of
   the file set it was built from and is reused while the hash is unchanged.
   An outside edit still shows on the first call after the window.
   `npm run test:index-reuse` checks both backends: the same index when
   nothing changed (for BM25 even with its cache file deleted), and a new
   index that finds the edit when a file changed. BM25's slowest search at
   82k chunks fell from 930 ms to 102 ms.

The index version is now 7, so existing indexes rebuild once on first use.
All existing gates (`npm run test:gke`, including the retrieval category
minimums on both backends) pass with the changes.

## Switching the default

Both backends rank with BM25: the `bm25` backend implements it in
TypeScript over an in-memory index, the `sqlite` backend uses SQLite FTS5's
`bm25()` over an index on disk. `bm25` became the default in June 2026 only
so that adding SQLite changed nothing for existing users; no quality reason
was recorded. Before making SQLite the default, three differences had to be
closed or explained, because small workspaces are the typical install.

7. **SQLite missed two of the eight demo questions.** Query expansions ("model
   context protocol" for "mcp") weigh 0.58 of a query word in both backends.
   BM25 applies the weight; FTS5 cannot weight one term of a query, so in the
   main query the expansions counted as full words and a note mentioning
   "context" outranked the one about tools. **Fix:** expansions join only the
   broad query, where they still find notes that use them.
8. **SQLite's strict gate never declined on weak evidence.** SQLite scores are
   FTS5's `bm25()` times 100, but the rerank adjustments it shares with BM25
   (title, path and word matches, mode preferences, penalties) were added
   unscaled, so they barely counted, and the gate's minimum top score of 14,
   written for BM25, was always met. On the synthetic 8k corpus SQLite
   answered 59 of 60 questions made only of common words; BM25 declined all 60. **Fix:** every shared adjustment is scaled by the same factor, so a
   SQLite score means a BM25 score times 100, and the backend reports that
   scale to the gate.
9. **`kb.refresh` rebuilt both backends** when SQLite was the default, so a
   large workspace still hit the in-memory index's memory limit. **Fix:** it
   rebuilds only the backend the server answers from.

Retrieval quality before and after, with BM25 for reference (top-1 accuracy;
"declined" is common-word questions declined out of 60):

| Eval set                       | BM25     | SQLite before | SQLite after |
| ------------------------------ | -------- | ------------- | ------------ |
| Demo questions (8)             | 1.00     | 0.75          | 1.00         |
| Workspace shapes (17)          | 1.00     | 1.00          | 1.00         |
| Synthetic 8k, 240 cases        | 1.00     | 1.00          | 1.00         |
| Synthetic 10k harsh, 240 cases | 1.00     | 1.00          | 1.00         |
| Private downstream set (12)    | 0.50     | 0.58          | 0.67         |
| Declined, synthetic 8k         | 60 of 60 | 1 of 60       | 59 of 60     |
| Declined, synthetic 10k harsh  | 53 of 60 | 1 of 60       | 49 of 60     |

No answerable question in the demo, synthetic or downstream sets is declined
after the change. The demo questions are now a gate on both backends
(`npm run eval:demo`). The server, CLI and evaluator default to `sqlite`;
`KB_MCP_RETRIEVAL_BACKEND=bm25` keeps the in-memory backend. `node:sqlite`
needs no flag from Node 22.13, so that is now the minimum version.

## Limits

- **Machine.** A 16 GB laptop with about 23 GB of swap in use and a real-time
  malware scanner active throughout. CPU time per operation is reported next
  to wall time because it is less affected. Wall times for builds in
  particular include scanner overhead.
- **One server, stdio.** Latencies are in-process and through the stdio MCP
  server, with one client except in [Concurrent calls](#concurrent-calls),
  where one client keeps up to 64 calls in flight. Searches run one at a time
  on the server's main thread. HTTP serving, several server processes and
  multi-tenant isolation are not measured yet.
- **Synthetic text.** Pseudo-words with a Zipf distribution, not real prose;
  the default mode approximates natural word frequencies, the harsh mode
  bounds the worst case.
- **Known costs that still grow with the corpus.** The 30-second re-check
  (380 ms at 823k chunks) must still visit every file, because an outside
  edit has to show on the first request after the cache expires. The
  substring fallback that runs only when full-text search finds nothing
  still scans all chunk rows, and any change still triggers a full rebuild.

## Reproduce

```bash
npm run bench:corpus -- --chunks 100000
npm run bench:scale -- --corpus .cache/scale-bench/100000
```

Add `--no-stopwords` to `bench:corpus` for the harsh corpus (written to
`.cache/scale-bench/<chunks>-nostop`). Results are written to
`<corpus>/results-sqlite.json`.

Through the MCP server, per backend:

```bash
npm run bench:mcp -- --corpus .cache/scale-bench/100000 --backend sqlite
npm run bench:mcp -- --corpus .cache/scale-bench/100000 --backend bm25
```

Results are written to `<corpus>/results-mcp-<backend>.json`.

The concurrency ramp, through the MCP server:

```bash
npm run bench:mcp -- --corpus .cache/scale-bench/100000 --concurrency 1,4,16,64 --per-stage 100
```

Results are written to `<corpus>/results-mcp-<backend>-concurrency.json`.
