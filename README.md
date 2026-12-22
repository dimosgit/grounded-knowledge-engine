# Grounded Knowledge Engine

[![CI](https://github.com/dimosgit/grounded-knowledge-engine/actions/workflows/ci.yml/badge.svg)](https://github.com/dimosgit/grounded-knowledge-engine/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

**Local project memory for AI coding agents.**

GKE lets Claude Code, Codex, Gemini CLI, and Copilot pick up where you left off.
Your notes, decisions, and project history stay in Markdown. You can rebuild
the search index at any time.

https://github.com/user-attachments/assets/d00c977b-9538-4835-94d5-26350136eb34

## How it works

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/architecture-overview-dark.svg">
  <img alt="An AI agent asks over local MCP. GKE finds evidence in an index rebuilt from your Markdown files and answers with the file, the line and a 0–100 confidence score. Capture saves findings to Markdown, resume reads decisions and next steps, and offline evals check recall, citation coverage and abstention." src="docs/architecture-overview.svg">
</picture>

- **Ask.** Get file-and-line citations and an explanation of the 0–100 confidence score.
  With no matches, GKE shows `N/A · Ungrounded`. Strict mode withholds weak answers.
- **Capture.** Save findings to the relevant note. Ambiguous changes go to review.
- **Resume.** Get a cited brief with decisions, blockers, and next steps.
- **[Share with colleagues](docs/team-sharing.md).** Try the synthetic pilot with work sign-in, browser approval and cited team answers.

**Confidence** measures the support for one answer. **Evals** check retrieval
across [test questions](tools/grounding/eval/) on SQLite FTS5 and in-memory
BM25. Run `npm run test:retrieval` from a source checkout.

## Quick start

Use Node 22.13+ (24 recommended). The confidence footer is available in
the source checkout and postdates the v0.2.4 demo below.

```bash
npm install --global https://github.com/dimosgit/grounded-knowledge-engine/releases/download/v0.2.4/grounded-knowledge-engine-0.2.4.tgz
gke demo
cd gke-demo
gke setup
```

Restart Claude Code or Codex from `gke-demo` and try this prompt.

```text
Use GKE to resume the router-rollout project.
```

The [five-minute walkthrough](docs/tutorials/five-minute-golden-path.md)
covers retrieval, capture, and reuse across sessions.

In Claude Code you can install the engine's MCP server and workflow skill as
a plugin, with `/gke:ask`, `/gke:capture` and `/gke:resume` shortcuts. See
the [plugin guide](plugins/gke/README.md).

```text
/plugin marketplace add dimosgit/grounded-knowledge-engine
/plugin install gke@grounded-knowledge-engine
```

## Use your own notes

```bash
gke setup --workspace client-alpha --workspace-root "/path/to/vault"
```

[Named workspaces](docs/workspace-config.md) run separately with writes off
by default. The demo enables automatic capture. See the
[MCP tools and write settings](tools/kb-mcp-server/README.md).

[Import documents](tools/ingest/README.md), connect an
[Obsidian vault](docs/integrations/obsidian.md), send telemetry to
[Dash0](docs/integrations/dash0.md) or another OpenTelemetry backend, or review projects and
captures in the optional [Operator Cockpit](apps/cockpit/README.md)
([live demo](https://gke.dimouzunov.com)).

## Learn more

[Architecture](docs/architecture.md) ·
[Boundaries](docs/separation-of-concerns.md) ·
[Data model](docs/workspace-data-architecture.md) ·
[Copilot](docs/integrations/github-copilot.md) ·
[Agent workflows](docs/agent-workflows.md) ·
[Retrieval quality](docs/retrieval-quality.md) ·
[Case study · six blind tests on public vaults](docs/retrieval-case-study.md) ·
[Scale test · 19 ms median search at 823k chunks](docs/scale-case-study.md) ·
[Contributing](CONTRIBUTING.md)

## License

[MIT](LICENSE). The demo knowledge base includes paraphrased notes from the
MIT-licensed MCP documentation; see [demo sources](docs/demo-sources.md).
