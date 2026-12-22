# Changelog

All notable changes to Grounded Knowledge Engine are documented here.

## Unreleased

### Retrieval quality

- A reply carries whole passages with their source, not single lines. On a vault
  nobody had tuned on, the asked fact is in the reply for 65% of the questions, up
  from 43%, and for 77% with the optional local model. Replies are about four
  times longer.
- A strict question is declined when no note covers enough of it, and a high
  confidence label needs most of the asked words in one passage. On 1,255
  questions over ten sets, wrong answers fell from 527 to 318 and those labelled
  high from 527 to 49, with about as many right answers (446 and 444). More
  questions are declined; a refusal shows the closest passages.
- Search ranks title words, rare words and related words better, and names a note
  by its `title` field. The index is rebuilt once after the update.
- Optional, with two small local models: search by meaning, and a judge that reads
  the best notes and decides whether they answer. Run `gke semantic build`, then
  set `GKE_SEMANTIC=1`. Off by default; nothing is sent anywhere.
- The vector file of the optional search by meaning obeys the workspace path policy,
  as the search index does. Before, a link planted in a notes folder could make
  `gke semantic build` write to a database outside it. No release had this.
- Two versions of a note with different numbers are both shown (with the model).
- Evaluation scores are exported as OpenTelemetry gauges.
- `npm run eval:golden` holds both backends to 338 labelled questions over 309
  notes, as part of the test suite. `scripts/eval-corpora/gate.py` compares larger
  public corpora with a locked baseline.
- Results and known limits: [Retrieval quality](docs/retrieval-quality.md). Six blind
  tests with their raw data: [Retrieval case study](docs/retrieval-case-study.md).

### Claude Code plugin

- `plugins/gke` packages the MCP server, the grounded-knowledge workflow skill
  and `/gke:ask`, `/gke:capture` and `/gke:resume` shortcuts. The repository is
  its own plugin marketplace. A launcher finds a global npm install or a
  configured checkout, serves one workspace, keeps capture off unless allowed,
  and explains in one line why the server could not start.
- `npm run test:plugin` (part of `test:gke`) starts the server from a copy of
  the plugin folder and fails when its copy of the workflow skill drifts.

### Obsidian sync for team notes

- `gke team obsidian` keeps a member's vault in sync with the team. Vault edits
  become share previews that the member approves in the browser; nothing is
  shared without that approval.
- Only notes marked for sharing are sent to the team server: notes in the
  folder given by `--share-folder`, notes with `share: true` frontmatter, and
  edits to team notes. Other vault notes stay on the member's computer.
- `/health` now names the signed-in member.

### Team notes: import and pilot stats

- `gke team import` brings an existing notes folder (for example an Obsidian
  team vault) into a team. It previews by default, keeps each note's original
  author and date, uses the share safety checks and Git receipts, and skips
  notes already imported.
- `gke team stats` reports weekly sharers per member next to colleague
  citations, leaves out imported notes, and takes `--exclude` for the pilot
  owner, matching the old gate report.

### Team copy to Bitbucket

- `gke team replicate` can copy to a private Bitbucket Cloud repository, and
  `--watch` keeps the copy current from its own operator process.

### Team answers from one strong note

- Team answers can come from one strong note. The team service opts into a
  single-source evidence rule (two-thirds question coverage, minimum score),
  which also stops a named title alone from producing an answer. Personal
  workspaces keep the multi-source rule.

### Answer-level evals

- `npm run eval:answers` checks the grounded answer text, not only which paths
  rank and get cited. Cases in `tools/grounding/eval/answer-set.json` set
  `requiredAnswerPatterns` and `forbiddenAnswerPatterns` (case-insensitive
  regular expressions) and run through the grounding application service on
  BM25 and SQLite. Part of `npm run test:retrieval` and `npm run test:gke`.
- The fixture case reproduces a reply that cited the right record but quoted
  the old gross figure instead of the net one after a lost side-benefit. The
  evaluator test proves the stale record fails and the fixed one passes.

### Index isolation and MCP reliability

- SQLite keeps a separate index per repository, scan root set and domain.
  Rebuilds commit atomically. The old default cache is left untouched. If
  `KB_MCP_SQLITE_PATH` points to a legacy or incompatible cache, unset it or
  choose a fresh path.
- Closing stdin lets accepted MCP requests finish and their replies drain
  before telemetry shutdown. The MCP handshake and server and evaluator
  telemetry now report the package version.

### Opt-in OpenTelemetry metrics, retrieval spans and eval traces

- With `GKE_OTEL=1`, a common OTLP endpoint enables both traces and metrics.
  A signal-specific endpoint enables only that signal and overrides the
  common URL for it. Server metrics include answers by
  confidence and abstention, captures by action, SLO breaches, stage
  durations and retrieval hits. Retrieval and index rebuilds get their own
  spans (`gke.retrieve`, `gke.index.refresh`).
- `npm run eval` exports a run span with recall, MRR and floor result, one
  span per case and a `gke.eval.cases` counter, so eval quality can be
  charted next to latency. Case ids only with `GKE_OTEL_EVAL_CASE_IDS=1`;
  queries never.

### Opt-in OpenTelemetry tracing for the MCP server

- Set `GKE_OTEL=1` and an OTLP endpoint to export traces to any OTLP/HTTP
  backend. Each MCP request is a span; `kb.answer_and_capture` adds answer
  and capture child spans with retrieval counts, confidence and stage timings.
- Spans carry no knowledge content: no questions, answers, note text, paths
  or error messages. Without the opt-in the SDK is never loaded.
  `npm run test:telemetry` covers both rules.

### Default retrieval backend is now SQLite

- The MCP server, CLI and evaluator default to the `sqlite` backend: BM25
  ranking over a SQLite FTS5 index on disk. For in-memory BM25, set
  `KB_MCP_RETRIEVAL_BACKEND=bm25` on the MCP server or pass `--backend bm25`
  to `npm run search --` or `npm run eval --`. Through
  MCP at 82k chunks SQLite answers in 4 ms instead of 21 ms (p50) with a
  seventh of the memory; at 823k chunks the in-memory backend runs out of
  heap and SQLite serves it at 19 ms p50.
- SQLite query expansions count as weighted terms, as in BM25, instead of as
  full query words. Demo top-1 on SQLite rises from 0.75 to 1.00, equal to
  BM25; the demo questions are now a gate on both backends (`npm run
eval:demo`).
- SQLite rerank adjustments use the same scale as its FTS5 scores, and the
  strict gate's minimum top score now means the same on both backends.
  Before, SQLite almost never declined on weak evidence: on a synthetic 8k
  corpus it answered 59 of 60 questions made only of common words, where
  BM25 declined all 60. It now declines 59 of 60, with no answerable
  question declined.
- `kb.refresh` rebuilds only the backend the server answers from.
- SQLite reports matches as BM25 does. A query word counts as matched only
  when the chunk's text holds it or a related word under the shared rules
  (its family, a prefix of at most six extra letters, a compound), so a word
  in a note's path or tags no longer counts ("project" for
  `projects/pilot.md`), and neither does a longer word the broad query found
  ("portfolio" for "port", "zebranmulbua" for "zebra"). Chunks with no
  matched word are left out, as on BM25, unless nothing matches. At 82k
  chunks quality is unchanged and search p50 drops from about 4.7 to 3.8 ms.
- SQLite hit scores and evidence signals are in BM25-backend units (single
  digits, not hundreds), so a client threshold on `topScore` means the same
  on both backends. Signals name the `backend`; the interim `scoreScale`
  field is gone.
- Node 22.13 or newer is required: `node:sqlite` needs no flag from that
  release. Before, the stated minimum of 22.5 needed `--experimental-sqlite`.

### Search at scale

- SQLite search ranks over the full-text index first and reads chunk rows only
  for the result window; filters use a narrow covering index. Before, every
  matching chunk row was read, text included. Search p50 at 823k chunks drops
  from 3.8 s to 16 ms (p99 from 7.8 s to 97 ms); results are identical,
  checked row for row on 1,196 result windows.
- The compound-word lookup reads a trigram index of long words instead of
  scanning the whole vocabulary on every query; results unchanged.
- Grounded answers read only the documents they cite instead of every
  document body.
- Strict answers decline when the question names a term, such as a code or a
  mixed-case name, that no local note contains. On the synthetic scale set,
  declined negatives rise from 13–25% to 100%, with no positive question
  declined.
- The index re-check stats a folder's files concurrently: at 40k files the
  walk takes 162–175 ms instead of 429–545 ms, with the same file list.
- A long-running server keeps its open index when the 15-second re-check
  finds no changed file. Before, BM25 re-read its whole JSON index file and
  SQLite reopened its database, losing the query cache. Through MCP at 82k
  chunks, BM25's slowest search drops from 930 ms to 102 ms. An outside edit
  still shows on the first call after the window.
- Index version 7: existing SQLite indexes rebuild once on first use.
- New `npm run bench:corpus`, `npm run bench:scale` and `npm run bench:mcp`:
  a deterministic synthetic corpus with its own eval set, and a latency,
  memory and quality benchmark, in-process or through the MCP server. Results
  in [docs/scale-case-study.md](docs/scale-case-study.md).

## 0.2.4 — 2026-11-25

### Search

- BM25 scores each query word once per chunk: the best of the word and its
  related words, never their sum. In 0.2.3 every related word added its own
  score, so a long text that uses many forms of one word ("handlers",
  "handling", "handled") outranked the short note that answers the question.
  A related word also never counts as rarer than the word it stands in for.
  On a 12-question downstream set, BM25 top-1 is back from 0.42 to 0.67 and
  MRR@5 from 0.60 to 0.77 (0.2.2: 0.67 and 0.77); the 0.2.3 partial-word
  cases still pass. A new workspace eval case guards it.
- Correction: the 0.2.3 demo QA numbers were measured with local notes in
  `kb/` next to `demo-kb`, so nobody else could reproduce them. On `demo-kb`
  alone, BM25 top-1 accuracy is 0.875 in 0.2.2 and 1.0 in 0.2.3 and 0.2.4
  (MRR@5 0.94 to 1.0); SQLite stays at 0.75.

## 0.2.3 — 2026-11-24

### Obsidian vaults

- A knowledge base can be an Obsidian vault. Wiki-links (`[[Note]]`,
  `[[path/Note|label]]`, `[[Note#Heading]]`) and `![[embeds]]` resolve by vault
  path, unique file name, same folder, then shortest path. They count as
  explicit project links in resume and review, and the Cockpit catalog,
  Context Graph and reader follow them. Frontmatter aliases are searchable in
  both backends, and inline `#tags` join frontmatter tags in the graph.
- Frontmatter in Obsidian style is read and written safely: quoted scalars,
  inline and block lists, block scalars and CRLF files. Updating tags no
  longer leaves stale list lines behind. `.obsidian` and `.trash` folders are
  skipped by the index and the Cockpit content sync.
- The Cockpit reader shows a "Linked from" panel. An optional `ui.obsidian`
  workspace setting adds a local "Open in Obsidian" action; it never reaches a
  production build.
- `gke demo` ships an Obsidian-ready demo vault: a Start here hub, MCP term
  notes, meeting notes, runbooks and a starter `.obsidian` configuration.
  Answers render wiki-links as their labels. See the Obsidian integration
  guide.

### Search

- Search finds word forms, not only exact words. A query word also matches its
  word family through a light English and German stem ("approves" finds
  "approver" and "approval", "quotes" finds "quotation"), longer words it
  starts from five letters, and compounds that contain it from six letters
  ("scheine" finds "Lieferschein"). Related words score below the exact word,
  and a match through one counts as a match of the word asked, so the answer
  gate's coverage is not inflated.
- Umlauts are written out and accents removed before matching, so "Prüfung"
  and "Pruefung" are the same word; before, "Prüfung" was split into "pr" and
  "fung". The answer gate's title check uses the same folding and word
  families.
- SQLite runs the exact query first and adds hits found only through related
  words at a lower rank. Both index formats are versioned, so existing caches
  rebuild on first use.
- New "partial" cases in the workspace retrieval eval; on the demo QA set
  (`demo-kb` alone) BM25 top-1 accuracy rose from 0.875 to 1.0 (MRR 0.94 to
  1.0), SQLite unchanged. Corrected in 0.2.4: the first notes quoted numbers
  measured with local notes included.

### Fixes

- `npm run verify` from the pre-push hook no longer lets the hook's Git
  variables reach the gates' fixture repositories, which could write commits
  and settings into the enclosing repository.

### Dependencies

- Updated through Dependabot: the engine and Cockpit dependency groups,
  jsdom 31, ESLint 10, typescript-eslint, minimatch, KaTeX, Mermaid and
  `actions/setup-node` 7.1.0. Dependabot now groups only minor and patch
  updates.

## 0.2.2 — 2026-11-09

### Grounded answers

- Fixed file-and-line citations: line numbers counted from the end of the
  Markdown frontmatter, and sometimes one line early, so every citation into a
  file with frontmatter pointed above the cited text. Citations are now
  file-relative in both the BM25 and SQLite backends, matching decision and
  checkpoint evidence. Both index formats are versioned, so existing caches
  rebuild on first use.
- Fixed answers quoting an unrelated record: a weakly ranked source that shared
  one title word with the question could supply the visible answer while the
  citations pointed elsewhere. A source is now quoted only when its evidence
  scores at least half of the top hit or the question names it, and long
  records are answered only from the lines next to their citations.

### Security hardening

- Ingestion rejects files over 50 MB and ZIP-based documents (DOCX, XLSX,
  PPTX) whose central directory declares more than 200 MB uncompressed, more
  than 10,000 entries, or an extreme compression ratio, before any parser runs.
  The archive is found from its end record, as ZIP readers do, so data placed
  before an archive cannot skip the check; such archives are rejected, as are
  ZIP-based files with no end record. Rejected files are reported as skipped. Override with
  `GKE_INGEST_MAX_FILE_MB` and `GKE_INGEST_MAX_UNZIPPED_MB`.
- The HTTP bridge refuses to start unless `KB_MCP_HTTP_API_KEY` has at least
  32 characters, rejects empty or oversized JSON-RPC batches (more than 20
  messages), and stops processing a batch once its request has timed out.
- `gke setup` writes client configuration atomically through an unpredictable,
  exclusively created temporary file, including the Codex TOML, which was
  previously written in place.
- Updated dependencies with published advisories: Vite 8.1.6 for the Cockpit
  dev server, `@xmldom/xmldom` 0.8.15 for DOCX parsing, DOMPurify 3.4.17, and
  patched development tooling.

### Documentation

- The README now states that retention is automatic and update-first when
  writes are enabled, and that named workspaces start with writes disabled.

### Client registration

- Added `gke setup --scope user` (`npm run setup:mcp -- --scope user`), which
  registers the server in each client's home configuration — `~/.claude.json`,
  `~/.codex/config.toml`, `~/.gemini/settings.json`, and VS Code's user
  `mcp.json` — so Claude Code, Codex, Gemini CLI, and Copilot reach a workspace
  from every folder instead of only the checkout that generated the config.
  Scope selects where the registration is written; the served knowledge base is
  unchanged, recorded as an absolute path.
- Refused to silently repoint an existing user-scope server name at a different
  workspace, since those names are global. Register additional vaults under
  their own `--workspace` ID, or pass `--force`.
- Backed up each home configuration to `<file>.gke-backup` before the first
  modification, and added `gke setup --help`.

## 0.2.1 — 2026-08-13

### Agent behavior and attribution

- Made `AGENTS.md` the explicit operating contract for grounded MCP routing and
  added repository instructions for GitHub Copilot.
- Defined AI assistants as tools rather than contributors and prohibited AI
  author, co-author, reviewer, session, and release attribution.
- Included the agent contract, client guidance, and grounded knowledge workflow
  skill in the installable release package.

### Operator Cockpit

- Expanded the Context Graph with readable project, decision, checkpoint,
  attention, and explicitly scoped evidence relationships.
- Added direct project-task writeback through the shared project service.

### Sanitization

- Split the scrub gate's blocked terms into a published, non-identifying list
  (`scripts/scrub-patterns.public.txt`) and a machine-local overlay
  (`.gke/scrub-patterns.txt`, untracked). The tracked gate no longer has to
  name the workspace-specific identifiers it exists to keep out of the
  repository.
- Added `scripts/scrub-patterns.local.example.txt` as the overlay template, and
  `GKE_SCRUB_PUBLIC_ONLY=1` for CI and outside contributors, who cannot hold a
  maintainer's local list. The gate announces the reduced scan on every such
  run and still fails closed when the overlay is missing locally.

## 0.2.0 — 2026-08-01

### Productized installation

- Added a downloadable package with the `gke` executable.
- Added `gke setup` to configure Codex, Claude, Gemini CLI, and GitHub Copilot
  from the current workspace.
- Packaged clients launch compiled JavaScript and no longer depend on a source
  checkout or the `tsx` development runtime.
- Added `gke demo` to scaffold a writable, sanitized demonstration workspace.
- Added an installed-package integration test covering pack, install, MCP
  setup, protocol smoke verification, demo creation, and project resume.

### Grounded project memory

- Added action-first project resume, append-only checkpoints, project review,
  and strict project isolation.
- Added durable decision records with evidence review and supersession.
- Added conflict-safe grounded capture and shared application services across
  CLI, MCP, and Cockpit surfaces.
- Added local document ingestion with source-aware re-ingestion.
- Added separately named, process-isolated workspace vaults.

### Operator Cockpit

- Added workspace identity and write-policy visibility.
- Added the shared Attention Inbox and live review badge.
- Added the typed command palette across documents, projects, decisions, and
  review destinations.
- Added grounded Ask, capture review, decision replay, responsive navigation,
  accessibility coverage, lazy content loading, and bundle budgets.

### Documentation

- Added the five-minute golden-path tutorial.
- Added explicit “who GKE is for” and “who GKE is not for” positioning.

## 0.1.0 — 2026-07-14

- Published the first public local-first grounding, MCP, ingestion, project,
  and Cockpit baseline.
