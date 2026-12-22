# KB MCP Server

Provider-neutral local MCP server over the repository's configured Markdown
knowledge roots.

Runs over **stdio** by default (`npm run dev:mcp`). An optional read-only
**loopback HTTP bridge** (`npm run dev:mcp:http`) exposes the same tools for
remote agents (Copilot Studio / M365 declarative agents) via a short-lived
authenticated tunnel — see [docs/integrations/remote-mcp-tunnel.md](../../docs/integrations/remote-mcp-tunnel.md).
The bridge refuses to start unless `KB_MCP_HTTP_API_KEY` is at least 32
characters (`openssl rand -hex 24`), rejects JSON-RPC batches longer than 20
messages, and stops a batch once its request times out.

When stdin closes, the stdio server waits up to 30 seconds for accepted
requests, notifications and queued replies before flushing telemetry. A
drain timeout produces a nonzero exit status.

## Profiles

The default `core` profile exposes four semantic tools:

- `kb.search`
- `kb.get_record`
- `kb.answer_and_capture`
- `kb.resume_project`

The `full` profile additionally exposes:

- `kb.get_decision` and `kb.list_decisions`;
- `kb.get_topic` and `kb.get_term` compatibility aliases;
- `kb.list_modules`;
- `kb.answer_grounded`;
- `kb.refresh`;
- `kb.record_decision`, `kb.review_decision`, `kb.supersede_decision`,
  `kb.upsert_note`, and `kb.add_open_question` when writes are enabled. Open
  questions use the shared atomic mutation service, so exact normalized
  duplicates return `unchanged` instead of adding another entry.

Both answer tools include an **Evidence confidence** footer in compact and
full text, including fast answers. Clients should preserve the rating, rationale
and workspace-relative file-and-line citations in the final reply. The score
describes local evidence strength. It does not estimate the probability that
a claim is true or current.

The structured answer requires `confidence` and `citations`. Scores range from
0 to 1 and display as high (75–100), medium (50–74) or low (0–49). When
nothing matches, `confidence.label` is `ungrounded`, `confidence.score` is
`null` and `citations` is empty. The footer shows `N/A · Ungrounded`. When the
strict gate withholds an answer, the footer labels any citations as matches
only. Other tools such as project resume provide unscored records.

Automatic retention through `kb.answer_and_capture` is update-first. Without
`noteBody`, `captureStrategy=auto` never writes. With `noteBody` it resolves one
home in this order and appends the finding there:

1. The project record named by `projectId` (or implied by `notePath` or the top
   retrieval hit): a dated, newest-first entry in `Last meaningful change`, with
   `updated` bumped.
2. An existing `notePath`, the same-slug note, a fuzzy duplicate candidate, or
   the cited topic or term: a dated section appended in place.
3. Only when none exists: a new note, or a review proposal when routing is
   ambiguous.

Content already present returns `unchanged`, so retries never duplicate. A
failed retention is reported as `capture.action=failed` and never breaks the
answer. `captureStrategy=note` and `captureStrategy=open_question` stay
available for deliberate captures. When writes are disabled, retention is
skipped and mutation tools are omitted from discovery.

## Run and configure

```bash
npm run dev:mcp
npm run setup:mcp
```

`setup:mcp` writes project-local adapters for Claude Code, Codex, Gemini CLI,
and GitHub Copilot. Every adapter launches this same server; there are no
provider-specific server implementations.

```bash
npm run setup:mcp -- --client claude
npm run setup:mcp -- --client codex
npm run setup:mcp -- --client gemini
npm run setup:mcp -- --client github-copilot
npm run setup:mcp -- --profile core
npm run setup:mcp -- --profile full
npm run setup:mcp -- --no-writes
npm run setup:mcp -- --workspace client-alpha --workspace-root "/path/to/client-alpha"
npm run setup:mcp -- --workspace client-alpha --client codex
npm run setup:mcp -- --list-workspaces
```

The GitHub adapter writes the shared `.mcp.json` used by Copilot CLI and a
VS Code-specific `.vscode/mcp.json`. See
[`docs/integrations/github-copilot.md`](../../docs/integrations/github-copilot.md).

The first workspace command registers the root in the local, gitignored
`.gke/workspaces.json` registry and generates `kb-client-alpha` without
replacing existing entries. Named vaults default to writes disabled. `--writes`
is accepted only when the selected vault's `.gke/workspace.json` is not
read-only. Every generated entry launches a separate process with a frozen
`KB_MCP_REPO_ROOT`; there is no runtime workspace switch.

## Project Context

`kb.resume_project` accepts an explicit `projectId` and returns a compact
action-first structured briefing containing:

- the recommended next action;
- current focus, recent changes, and completed checkpoint work;
- separately structured active decisions, blockers, and open questions;
- up to three ordered actions;
- key documents and line citations.

When a checkpoint exists, its `Next starting point` becomes the recommended
action and its change, completed work, and blocker are cited directly. Without
a checkpoint, resume falls back deterministically to the canonical project
record.

Canonical project records live at `kb/projects/<project-id>/project.md` or the
equivalent configured scan root. Membership is determined through explicit
project metadata, canonical folders, source roots, and links—not semantic
similarity. Unknown IDs fail rather than falling back to a similarly named
project.

The same capsule is available as:

```text
gke://project/{projectId}/context
```

Daily attention and project deltas are available without adding another MCP
tool. `gke review` reports due or overdue project reviews, blockers, open
questions, and explicitly scoped documents changed since an optional ISO date:

```bash
gke review --as-of 2026-07-13
gke review my-project --since 2026-07-01 --json
```

AI clients can read the current workspace attention report through the
read-only `gke://workspace/review` resource.

Project creation and validation intentionally live outside MCP. Use the
human-facing project CLI:

```bash
npm run project -- create my-project --title "My Project"
npm run project -- validate my-project
npm run project -- list
npm run project -- update my-project --current-focus "Validate the next milestone"
npm run project -- link my-project notes/evidence.md
```

Direct Markdown authoring remains supported at
`kb/projects/<project-id>/project.md`.

## Decision Replay

The full profile reuses the shared decision domain rather than parsing or
writing decision Markdown inside the protocol layer:

- `kb.record_decision` validates cited local evidence and creates only under
  `kb/decisions/`;
- `kb.get_decision` resolves an ID, canonical path, or exact title;
- `kb.list_decisions` filters by project, status, review state, owner, or tag;
- `kb.review_decision` appends classified evidence changes without replacing
  the original snapshot;
- `kb.supersede_decision` preserves both records and adds bidirectional links.

Record, review, and supersede are advertised only when writes are enabled and
all support `dryRun`. Compact responses omit rendered Markdown bodies. Due and
overdue reads carry explicit warnings.

The same read model is addressable as:

```text
gke://workspace/decisions
gke://decision/{decisionId}
```

## Capture planning and review

The capture domain keeps duplicate advice separate from write authorization.
An unambiguous new path can be created immediately. A fuzzy duplicate candidate
or existing target produces a versioned proposal under
`.gke/capture-proposals/`; the candidate never becomes the target
automatically. Existing-target replacement and append are applied only after
review against the exact base-content hash.

Proposal review is deliberately a local CLI/application-service surface, not a
fifth core MCP tool:

```bash
gke capture list
gke capture show <proposal-id>
gke capture apply <proposal-id> --action <create|append|replace|open-question>
gke capture reject <proposal-id>
```

The stdio server reports proposal metadata in existing capture output. The
read-only HTTP bridge cannot advertise or execute proposal writes.

## Resources

The server advertises:

- `gke://workspace/info`
- `gke://workspace/review`
- `gke://workspace/decisions`
- `gke://record/{path}`
- `gke://project/{projectId}/context`
- `gke://decision/{decisionId}`

Resources use logical, workspace-relative identifiers and do not expose host
filesystem paths.

## Workspace boundary

At startup the server loads `.gke/workspace.json` when present, or derives the
backward-compatible `default` workspace from the environment. It resolves the
repository and configured roots once, rejects traversal and symlink escapes,
and never switches workspace during a request. A minimal local configuration is:

```json
{
  "id": "client-alpha",
  "label": "Client Alpha",
  "scanRoots": ["kb"],
  "writeRoots": ["kb", ".gke", ".cache"],
  "readOnly": true,
  "sensitivity": "sensitive"
}
```

`gke://workspace/info` exposes this logical identity and the configured
relative roots, never absolute host paths. A read-only workspace disables
writes even if `KB_MCP_ENABLE_WRITES=true`.

## Environment variables

- `KB_MCP_REPO_ROOT`: repository/workspace root. Defaults to this repository.
- `KB_MCP_SCAN_ROOTS`: comma-separated roots relative to the repository root.
  Defaults to `demo-kb,kb`.
- `KB_MCP_PROFILE`: `core|full`. Defaults to `core`.
- `KB_MCP_ENABLE_WRITES`: `true|false`. Defaults to `false`.
- `KB_MCP_REQUIRE_CAPTURE`: `true|false`. Defaults to `true`.
- `KB_MCP_RESPONSE_FORMAT`: `compact|full`. Defaults to `compact`.
- `KB_MCP_RETRIEVAL_BACKEND`: `sqlite|bm25`. Defaults to `sqlite` (BM25
  ranking over a SQLite FTS5 index on disk); `bm25` keeps the whole index in
  memory and suits small workspaces.
- `KB_MCP_SQLITE_PATH` overrides the default `.cache/kb-retriever-<scope>.sqlite`.
  Each repository, normalized set of scan roots and domain profile gets a
  separate index. The first run builds it from Markdown and leaves the old
  `.cache/kb-retriever.sqlite` untouched. An explicit path must be empty or
  belong to the same scope. For a legacy or mismatched index, unset the
  override or choose a fresh path inside an approved cache directory.
- `KB_MCP_CACHE_TTL_MS`: in-memory index cache TTL. Defaults to `15000`.
- `KB_MCP_QUERY_CACHE_TTL_MS`: query cache TTL. Defaults to `45000`.
- `KB_MCP_QUERY_CACHE_MAX_ENTRIES`: maximum cached queries. Defaults to `240`.
- `KB_MCP_WRITE_REFRESH_DEBOUNCE_MS`: post-write refresh debounce. Defaults to
  `75`.
- `KB_MCP_SLO_MS`: answer-tool SLO threshold. Defaults to `3000`.
- `KB_MCP_LOG_LEVEL`: `off|error|warn|info|debug`. Defaults to `error`.
- `KB_MCP_WORKSPACE_ID`: logical workspace identifier exposed by the workspace
  resource. Defaults to `default`.
- `KB_MCP_WORKSPACE_LABEL`: fallback label when `.gke/workspace.json` is absent.
- `KB_MCP_WORKSPACE_SENSITIVITY`: `personal|internal|sensitive|restricted`;
  defaults to `internal`.
- `KB_MCP_WORKSPACE_READ_ONLY`: fallback read-only setting when configuration
  is absent. Defaults to `false`.
- `KB_MCP_WRITE_ROOTS`: comma-separated workspace-relative write roots. Defaults
  to `kb,.gke,.cache`; `.cache` contains only disposable retrieval indexes.

## Traces and metrics with OpenTelemetry (opt-in)

Telemetry is off by default. To export data over OTLP/HTTP, set `GKE_OTEL=1`
and configure at least one endpoint.

| Variable                              | Destination                                                            |
| ------------------------------------- | ---------------------------------------------------------------------- |
| `OTEL_EXPORTER_OTLP_ENDPOINT`         | Base URL for both signals. The SDK adds `/v1/traces` or `/v1/metrics`. |
| `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`  | Full URL for traces. Overrides the base URL for traces only.           |
| `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT` | Full URL for metrics. Overrides the base URL for metrics only.         |

Without a base URL, only signals with their own endpoint are enabled.
An invalid HTTP or HTTPS destination disables the affected signal.
The startup message lists the enabled signals and omits URLs and headers.

The exporter reads the standard OpenTelemetry variables, so a backend token
goes in `OTEL_EXPORTER_OTLP_HEADERS` (for example
`Authorization=Bearer <token>`). The server defaults to `gke-mcp` and the
evaluator to `gke-eval`. Both report the package version as `service.version`.
Use `OTEL_SERVICE_NAME` to override the name. Keep server settings in the
MCP client's local `env`.

Each MCP request becomes a server span named after its method
(`tools/call kb.answer_and_capture`), with `gen_ai.tool.name` and
`mcp.method.name`. `kb.answer_and_capture` adds `gke.answer` and
`gke.capture` child spans. Tool spans carry retrieval backend, hit count,
scores, confidence, abstention, capture action, stage timings and the SLO
result.

When enabled, metrics are exported every `OTEL_METRIC_EXPORT_INTERVAL` ms
(default 60000) and on shutdown.

| Metric                                                              | Type          | Attributes                                                                                          |
| ------------------------------------------------------------------- | ------------- | --------------------------------------------------------------------------------------------------- |
| `gke.answers`                                                       | counter       | backend, confidence, abstained                                                                      |
| `gke.captures`                                                      | counter       | strategy, action                                                                                    |
| `gke.slo.breaches`                                                  | counter       | none                                                                                                |
| `gke.stage.duration`                                                | histogram, ms | `gke.stage` (retrieval, synthesis, capture)                                                         |
| `gke.retrieval.hits`                                                | histogram     | backend                                                                                             |
| `gke.eval.cases`                                                    | counter       | suite, backend, passed, category, confidence label, answered wrong, confident wrong, optional label |
| `gke.eval.*_rate`, `gke.eval.recall_at_k`, `gke.eval.top1_accuracy` | gauge         | scores of one evaluation run: backend, optional label and variant                                   |

The server exports `gke.captures` with action `failed` at zero for each
writing strategy (`auto`, `note`, `open_question`) from startup. Under strict
PromQL semantics, `increase()` cannot see a series whose first point is
already 1, so a backend that applies them strictly could miss the first failed
capture after a restart. Some backends (Dash0, for one) alert on it anyway;
the zero series makes the result independent of the backend.

Retrieval runs in a `gke.retrieve` span (hit count, top score, cache hit,
latency) and index rebuilds in `gke.index.refresh` (document and chunk
counts). With traces enabled, `npm run eval` also exports a `gke.eval.run`
span with recall, top-1, MRR, pass rate, wrong-answer and confident-wrong
rates and floor result, plus one `gke.eval.case` span per case (pass, rank,
abstention, confidence label, confident wrong). `GKE_EVAL_LABEL` tags a run.
See [Send GKE telemetry to Dash0](../../docs/integrations/dash0.md). Case IDs can name
private topics, so they are attached only with `GKE_OTEL_EVAL_CASE_IDS=1`.
Queries are never exported.

Spans never carry questions, answers, note text, snippets, paths, project ids,
resource URIs or error messages. Attributes pass an allow-list that keeps only
numbers, booleans and known enum values, and errors record only their type.
`npm run test:telemetry` checks opt-in, signal routing, resource names and
versions, and content exclusions against a local receiver.

## Protocol and safety

- The transport emits newline-delimited JSON over stdio and accepts legacy
  `Content-Length` input frames for compatibility.
- Framing and JSON-RPC dispatch live in `transport.ts`; tool and resource
  behavior remain transport-independent callbacks.
- Every advertised tool has a formal output schema and MCP safety annotations.
- The `core` catalog is limited to four tools and 7,000 serialized schema
  characters.
- The `full` catalog is limited to sixteen tools and 22,000 characters.
- Real writes require `KB_MCP_ENABLE_WRITES=true`; `dryRun=true` remains
  available for write previews.
- `kb.answer_grounded` is evidence-gated and can abstain.
- `kb.answer_and_capture` writes only when given a finding (`noteBody`), and
  then updates the owning record before it considers creating one.
- Grounded answers report an estimated visible-text token footprint split across
  the request, retrieved evidence, and answer. This is not a provider-billed
  total and excludes hidden agent context.
- Canonical capture writes use realpath containment, per-proposal locking,
  atomic replacement, and post-write index refresh.
- No external network dependency is required.

## Verification

```bash
npm run test:mcp:catalog  # profiles, schemas, annotations, and budgets
npm run test:mcp:transport # framing, notifications, invalid JSON, and RPC errors
npm run test:mcp:http     # loopback HTTP bridge: parity, auth, write-denial, limits
npm run test:projects     # strict project resolution, isolation, resource parity
npm run smoke:mcp         # discovery, capture, resume, and decision replay
npm run test:loop         # ground → capture → re-ground → cite
npm run test:retrieval    # isolated BM25 + SQLite category quality gate
npm run eval:answers      # answer text holds required facts, on BM25 + SQLite
npm run eval -- --k 5 --runs 3 --refresh
npm run eval -- --k 5 --runs 3 --backend sqlite
```

Use a custom QA set or include retrieval traces:

```bash
npm run eval -- --file tools/grounding/eval/qa-set.json --json
npm run eval -- --k 5 --traces
```

`npm run eval` remains an exploratory command over the demo or a caller-supplied
case file. `npm run test:retrieval` is the deterministic CI gate: it uses only
the synthetic workspace under `tools/grounding/eval/workspace-fixtures`, runs
both supported retrieval backends, and exits nonzero when an aggregate or
category floor fails.

### Answer-level evals

Retrieval evals pass when the right record ranks and is cited. They cannot see
a reply that cites the right record but quotes the wrong line from it, such as
an old gross figure when the record's current figure is a net one.
`npm run eval:answers` (`tools/grounding/evaluate-answers.ts`) runs each case
in `tools/grounding/eval/answer-set.json` through the grounding application
service on both backends and checks the answer text:

```json
{
  "id": "net-figure-not-gross",
  "question": "How much do we save per year by switching ...?",
  "expectedCitationPathPatterns": ["kb/topics/harbor-lane-courier-switch.md"],
  "requiredAnswerPatterns": ["\\b285\\b", "storage rebate"],
  "forbiddenAnswerPatterns": ["sav(?:e|es|ing)\\b[^.\\n]{0,40}\\b420\\b"]
}
```

Patterns are JavaScript regular expressions matched case-insensitively. A case
fails when the answer abstains, misses a citation, lacks a required pattern or
matches a forbidden one; `responseMode` defaults to `auto`. Add a case whenever
a reply cited the right record but missed a fact it held. To gate your own
workspace, keep a case file beside it and run
`npx tsx tools/grounding/evaluate-answers.ts --file <cases.json>` from the
workspace root: without `--repo-root` or `--scan-root` it answers from the
active workspace configuration, as the MCP server does. `--backend sqlite`
limits the run to one backend.

`npm run test:evaluator` proves the gate: it swaps in the stale version of the
fixture record (`tools/grounding/eval/answer-fixtures/`, outside the scanned
tree), which states the gross difference as the saving. The reply still cites
the right record, so retrieval passes, but the answer eval fails on both
backends; the committed record passes.
