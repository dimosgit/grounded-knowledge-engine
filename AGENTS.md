# Agent Guide

Canonical guidance for coding agents (Claude Code, Codex, Gemini CLI) working
in this repository. `CLAUDE.md` and `GEMINI.md` import this file — edit here,
not there.

GKE is a local-first grounded knowledge engine: Markdown files are the source
of truth, the retrieval index (BM25 / SQLite FTS5) is derived and disposable,
and the same engine core is exposed through a CLI, a local MCP server, and the
optional Operator Cockpit web preview. This repo is **public** — see
Sanitization below before committing anything.

## Agent operating contract

This file is the repository's agent contract. Do not create a second contract
file with overlapping rules.

- Use the connected GKE MCP server first when a request depends on the user's
  documents, a named workspace or client, previous research, project state,
  decisions, or handoffs. For ordinary grounded Q&A use
  `kb.answer_and_capture`; for a named project use `kb.resume_project`; use
  `kb.search` only for evidence-only retrieval and `kb.get_record` only for an
  explicitly requested record.
- Every memory-based reply must include the GKE **Evidence confidence** footer.
  Keep the score out of 100, label, rationale and workspace-relative
  `path:line` citations visible. Report `N/A · Ungrounded` and no sources when
  nothing matched. If GKE withheld the answer, identify retrieved records as
  matches only. For unscored tools such as project resume, cite the supplied
  records and use `N/A · Unscored`. Never invent a score or citation.
- Do not use GKE MCP merely to inspect or debug this repository's source code.
  The checked-out files and tests are authoritative for implementation work.
- If a task should use GKE but no `kb.*` tools are visible, say that the MCP
  connection is unavailable, run `npm run setup:mcp -- --client <client>` when
  local configuration is in scope, and remind the operator that clients must be
  restarted to reload their tool catalog. Do not silently pretend an
  ungrounded answer came from GKE.
- MCP tools are model-controlled: registration makes them available but does
  not force a call. These routing rules are therefore mandatory for applicable
  tasks.
- A change request authorizes ordinary reversible edits and verification only
  inside the requested repository scope. Preserve unrelated work and untracked
  private KB files.
- Publishing, deployment, pushing, release, external communication, production
  credentials, and destructive or broad data operations require explicit user
  authority. Preview and confine writes wherever the command supports it.
- Stop and ask when the required target is ambiguous, instructions conflict,
  private data may be exposed, an unrelated change would be overwritten, or
  the next step needs authority beyond the request. Report evidence honestly;
  never claim an unrun or failed gate passed.

## Token-first execution routing

For one clear implementation path, stay in the current agent, do not load the
optional complex-task workflow, read only the necessary files, batch related
inspection, and stop after the smallest meaningful check passes. When the request
already names the writable files and acceptance command, inspect those files in one
batch, implement once, run that command, and stop if it passes; add exploratory
checks only when a requirement remains unresolved. Skip version-control commands
when the assigned working directory is not a repository. Load
`.agents/skills/complex-task-workflow/SKILL.md` only when work has at least two
disjoint deliverables that would each take substantial implementation effort, or
when the user explicitly prioritizes parallel elapsed time. Treat model changes and
new agents as overhead that must replace more context or work than they add.

## Authorship and attribution

AI assistants are tools, not repository contributors. Never use an AI product,
model, bot, or session identity as a commit author, committer, co-author,
reviewer signature, or release author. Do not add AI attribution trailers such
as `Co-Authored-By` or session links. Preserve the human operator's configured
Git identity for commits unless the operator explicitly requests another human
identity.

## Two npm trees

The engine (repo root) and the Cockpit (`apps/cockpit`) have separate
`package.json`, lockfiles, installs, and CI jobs. Run commands in the right
tree. Node ≥ 22.13 is required (built-in `node:sqlite` without a flag); CI tests Node 22 and 24.

## Commands — engine (repo root)

```bash
npm install
npm run typecheck
npm run lint                 # eslint over tools/
npm run format               # prettier --write (root *.md are gated too)
npm run build                # tsc -> dist/
npm run test:gke             # full engine suite (what CI runs)
npm run scrub                # sanitization gate; requires gitleaks installed
```

There is no test framework at the root: each suite is a standalone `tsx`
script, so "run a single test" means running its npm script directly:

| Script                                     | Covers                                                  |
| ------------------------------------------ | ------------------------------------------------------- |
| `npm run test:layers` / `test:contracts`   | layer ownership + browser-safe record compatibility     |
| `npm run test:mcp:catalog`                 | MCP profiles, output schemas, annotations, size budgets |
| `npm run test:mcp:transport`               | NDJSON + legacy Content-Length framing                  |
| `npm run test:mcp:http`                    | loopback HTTP bridge + API-key auth                     |
| `npm run test:projects`                    | strict project resolution, isolation, resource parity   |
| `npm run test:project-service`             | project CLI service (create/update/link/validate)       |
| `npm run test:checkpoints`                 | append-only project checkpoints and scoped evidence     |
| `npm run test:decisions`                   | decision create/review/supersede lifecycle              |
| `npm run test:document-core`               | shared document parsing                                 |
| `npm run test:grounding-service`           | pinned context, backend parity, and scoped answers      |
| `npm run smoke:mcp`                        | MCP discovery, capture, resume, and decision lifecycle  |
| `npm run test:loop`                        | ground → capture → re-ground → cite loop                |
| `npm run test:ingest:unit` / `test:ingest` | ingestion pipeline (PDF/DOCX/XLSX fixtures)             |
| `npm run eval`                             | exploratory retrieval quality against the demo QA set   |
| `npm run test:retrieval`                   | isolated category floors across BM25 and SQLite         |
| `npm run eval:answers`                     | answer text holds required facts, not forbidden ones    |

Other frequently used entry points: `npm run search -- --query "…"`,
`npm run project -- <create|checkpoint|list|show|validate|update|link>`,
`npm run decisions -- <create|get|list|review|supersede>`,
`npm run ingest -- <folder>`, `npm run setup:mcp`, `npm run dev:mcp`.

## Commands — Cockpit (`apps/cockpit`)

```bash
cd apps/cockpit
npm install
npm run dev          # watch:content + vite (localhost:5173)
npm run test         # vitest run (pretest syncs content)
npx vitest run src/__tests__/<name>.test.tsx   # single test file
npm run typecheck && npm run lint && npm run format:check && npm run build
```

Do not run `test` and `build` in parallel — both sync Markdown into
`apps/cockpit/content/`.

## CI gates that bite

- **Run `npm run verify` before every commit and push.** It mirrors
  `.github/workflows/ci.yml` for the changed paths and always runs the full
  scrub gate; `--all` runs every gate and `--list` prints the plan. Do not
  commit or push on a failure, and do not bypass the pre-push hook with
  `--no-verify`. Enable the hook once per clone with `npm run hooks:install`.
  When CI gains a gate, add it to `scripts/verify-local.mjs` in the same
  change.
- **Prettier is a CI gate**, including root-level `*.md`. Run `npm run format`
  (root) or `npm run format` (cockpit) after editing.
- **The scrub gate scans tracked files only** (`git grep`). A new file passes
  locally until it is `git add`ed — stage first, then run `npm run scrub`.
  Blocked terms come from two lists: `scripts/scrub-patterns.public.txt`
  (generic, ships) and a machine-local overlay at `.gke/scrub-patterns.txt`
  (untracked — copy `scripts/scrub-patterns.local.example.txt` to create it).
  Do not quote terms from either list in committed prose, and never move a
  workspace-specific identifier into the published list. Locally the gate fails
  closed when the overlay is missing; CI sets `GKE_SCRUB_PUBLIC_ONLY=1` and
  therefore runs the published tier only, so the full gate is a local
  pre-release step. gitleaks then scans the full history, and the gate fails
  closed if a scanner is missing.
- **MCP catalog budgets**: every advertised tool needs an output schema and
  safety annotations, and the catalog has enforced tool-count and character
  budgets (`npm run test:mcp:catalog`). Adding a tool means fitting the budget
  or consciously raising it in the test.

## Architecture

Data flow: Markdown KB → derived index → three surfaces (CLI, MCP, Cockpit).
Delete the index anytime; `--refresh` rebuilds it from the Markdown.

- **`tools/grounding`** — the workspace-pinned grounding application service
  shared by CLI, MCP, and Cockpit, plus deterministic indexing, BM25/SQLite
  retrieval, grounded synthesis with file-and-line citations, and the eval
  harness.
- **`packages/contracts`** — versioned, browser-safe project/decision record types, parsers,
  membership, checklist, lifecycle, and attention rules shared by engine and UI. It must not import Node, browser,
  React, transport, or filesystem APIs.
- **`tools/projects`** — the shared project model and workspace-pinned
  application service: parses canonical project records
  (`record_type: project`, `project_id`, `kb/projects/<id>/project.md`),
  resolves membership **explicitly only** (`project_id`, canonical folder,
  `source_roots`, links — never semantic similarity), and composes project
  administration, checkpoints, review, resume capsules, and handoffs. The CLI,
  MCP server, and Cockpit consume this module; browser-safe project parsing
  lives in `packages/contracts`, while Node-only application services stay here.
- **`tools/questions`** — the workspace-pinned open-question application
  service and atomic repository. It normalizes and exactly deduplicates
  questions, serializes the read/decide/write critical section, authorizes
  canonical and operational paths through workspace policy, and refreshes
  retrieval only after a real mutation.
- **`tools/capture`** — the workspace-pinned capture application service over
  deterministic planning, proposal persistence/list/get/preview, conflict-safe
  apply/reject, immediate unreviewed creates, and grounded-answer capture. The
  CLI, MCP server, and local Cockpit adapters share this boundary; refresh runs
  only after a real canonical mutation.
- **`tools/kb-mcp-server`** — provider-neutral MCP server over stdio using
  newline-delimited JSON (legacy `Content-Length` input frames still parse).
  The `core` profile exposes exactly four tools (`kb.search`, `kb.get_record`,
  `kb.answer_and_capture`, `kb.resume_project`); `full` adds advanced/write
  tools, and write tools stay out of discovery unless writes are enabled.
  Addressable context uses `gke://` resources. `server-http.ts` is an optional
  read-only loopback bridge gated by `KB_MCP_HTTP_API_KEY` (fails closed).
- **`tools/ingest`** — local pipeline `detect → extract → normalize → scrub →
capture → index`. `GKE_INGEST_CONVERTER=auto|native|markitdown` selects the
  converter; ingestion paths are deterministic so re-ingestion is idempotent.
- **`apps/cockpit`** — React/Vite preview. `scripts/sync-markdown.ts` copies
  `demo-kb/**` and `kb/**` into `content/` under one logical `kb/` namespace;
  `src/domain/` is pure data transformation; `App.tsx` stays a thin
  orchestrator. Extension points: new screen → `src/views/`, derived-data rule
  → `src/domain/`, browser side effect → `src/hooks/`, route syntax →
  `src/lib/routes.ts`. Local project writes use the project application service;
  UI updates require the core API version declared in `tools/core-api.json`.

Knowledge content: `demo-kb/` is the sanitized public demo corpus; `kb/` is
the private local workspace and is gitignored except deliberately sanitized
topic files. `examples/demo-project-workspace/` is generated by
`npm run export:demo-projects` — regenerate rather than hand-editing.

## Sanitization (public repo)

Everything committed ships publicly. Demo and example content must never
contain real customer identifiers, private endpoints, or secrets — use
placeholders (`YOUR-DOMAIN`, env vars for keys). `npm run scrub` is the
enforcement, but it is a backstop, not permission to be careless.

Machine-local generated configs (`.gke/workspaces.json`, `.mcp.json`,
`.claude/settings.local.json`, `.codex/config.toml`,
`.gemini/settings.json`) come from `npm run setup:mcp` and are gitignored —
never commit them or hardcode absolute local paths.

## Documentation conventions

The README and `docs/` deliberately label **implemented** vs **planned**
capabilities. When changing behavior, keep those labels truthful — do not
describe planned features as current, and update
`docs/workspace-data-architecture.md` status labels when a planned record type
lands. Commit subjects follow the existing conventional style
(`feat(mcp): …`, `fix(scrub): …`, `docs: …`).
