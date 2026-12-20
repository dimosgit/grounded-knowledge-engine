# GKE plugin for Claude Code

One install gives Claude Code the Grounded Knowledge Engine MCP server, the
workflow skill that tells Claude when and how to use it, and three shortcuts:

| Shortcut                | What it does                                                 |
| ----------------------- | ------------------------------------------------------------ |
| `/gke:ask <question>`   | Cited answer from your knowledge base, with confidence score |
| `/gke:capture <note>`   | Saves a durable finding into the record that owns it         |
| `/gke:resume <project>` | Picks up a named project where you left off                  |

Claude also uses the workflow skill on its own when a question depends on your
documents, projects or earlier decisions.

## Install

The plugin does not bundle the engine. Install the engine first (Node 22.13+):

```bash
npm install --global https://github.com/dimosgit/grounded-knowledge-engine/releases/download/v0.2.4/grounded-knowledge-engine-0.2.4.tgz
```

Then, in Claude Code:

```text
/plugin marketplace add dimosgit/grounded-knowledge-engine
/plugin install gke@grounded-knowledge-engine
```

The plugin finds a global npm install by itself. With no other settings it
serves the project Claude Code is open in when that folder is a GKE workspace
(for example one made by `gke demo`), read-only because nobody chose it,
and otherwise the engine's own knowledge base. Capture stays off until you
allow it.

## Settings

Claude Code asks for these when you enable the plugin. All are optional.

| Setting                 | Use                                                                  |
| ----------------------- | -------------------------------------------------------------------- |
| Engine folder           | A built source checkout, instead of the global install               |
| Knowledge folder        | The workspace to serve, for example your notes vault                 |
| Registered workspace id | A workspace registered with `gke setup --workspace`, if no folder    |
| Allow capture           | Off by default. Turn on to let `/gke:capture` and auto-capture write |
| Tool profile            | `core` (four tools) or `full` (adds decisions and advanced tools)    |

A workspace whose `.gke/workspace.json` says `readOnly` stays read-only even
with capture allowed.

## One plugin, one workspace

The plugin runs one MCP server, so it serves one workspace. For several
separate workspaces (for example one per client), keep using
`gke setup --workspace <id>`: each becomes its own `kb-<id>` server, and Codex,
Gemini and Copilot use the same setup.

## When the server does not start

Open `/mcp` and select `plugin:gke:kb`. The launcher prints one line saying what
is missing: no engine found, an engine folder that is not a build, a workspace
that is not registered, or a Node version that is too old.

## For maintainers

`skills/grounded-knowledge-workflow/SKILL.md` here is a copy: an installed
plugin cannot read files outside its own folder. Edit the original in
`skills/grounded-knowledge-workflow/` at the repository root, then run
`npm run sync:plugin`. `npm run test:plugin` fails when the copy drifts, and
also starts the server from a copy of this folder, the way an installed
plugin runs. Keep `version` in `.claude-plugin/plugin.json` equal to
`package.json`: Claude Code only updates installed plugins when it changes.
Load the working tree without installing with `claude --plugin-dir plugins/gke`.
