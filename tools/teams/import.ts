import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { digest, NoteRepository } from "./git.js";
import { writerLease } from "./operations.js";
import { allowed, seal, Sharing } from "./sharing.js";
import { check, secret, type Share, Store } from "./store.js";

/** A mistake in the operator's import request, safe to show in full. */
export class ImportError extends Error {}

// Brings an existing Markdown notes folder (for example an Obsidian team vault)
// into a team. Each note keeps its original author and date and goes through
// the same safety checks, durable outbox and Git receipt as an approved share.
// The trusted local operator is the approver: this runs only from the CLI,
// never over MCP, and writes nothing without --apply.

export interface ImportOptions {
  as: string;
  authors?: Record<string, string>;
  apply?: boolean;
}

export interface ImportedNote {
  source: string;
  title: string;
  author: string;
  date: string;
  contributor: string;
  status: "import" | "imported" | "skipped" | "blocked" | "conflict" | "pending";
  reason?: string;
  id?: string;
}

interface Plan extends ImportedNote {
  markdown: string;
  created: number;
}

const UNTITLED = /^untitled(?: note)?$/i;

function frontmatter(text: string) {
  const fields: Record<string, string> = {};
  if (!text.startsWith("---\n")) return { fields, body: text };
  const end = text.indexOf("\n---", 4);
  if (end < 0) return { fields, body: text };
  for (const line of text.slice(4, end).split("\n")) {
    const match = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(line);
    if (match) fields[match[1].toLowerCase()] = match[2].trim().replace(/^(["'])(.*)\1$/, "$2");
  }
  const after = text.indexOf("\n", end + 4);
  return { fields, body: after < 0 ? "" : text.slice(after + 1) };
}

// The folders the old engine served, from its .gke/workspace.json scanRoots.
function scanRoots(source: string) {
  const config = path.join(source, ".gke", "workspace.json");
  if (!existsSync(config)) return ["."];
  const roots = (JSON.parse(readFileSync(config, "utf8")) as { scanRoots?: unknown }).scanRoots;
  if (!Array.isArray(roots) || !roots.length) return ["."];
  return roots.map((root) => {
    check(
      typeof root === "string" && !path.isAbsolute(root) && !root.split(/[\\/]/).includes(".."),
    );
    return root;
  });
}

function markdownFiles(source: string) {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      if (entry.name.startsWith(".")) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) files.push(full);
    }
  };
  for (const root of scanRoots(source)) {
    const dir = path.join(source, root);
    if (!existsSync(dir) || !lstatSync(dir).isDirectory()) continue;
    // A symlinked parent folder in a scan root could lead outside the source.
    // The walk itself never follows links (Dirent reports them as neither file
    // nor folder), so checking each root's real path keeps every file inside.
    const real = realpathSync(dir);
    if (real !== source && !real.startsWith(source + path.sep)) continue;
    walk(real);
  }
  return [...new Set(files)];
}

// Last change in the source's own Git history, used when a note has no author
// or date in its frontmatter. Ignores the caller's Git configuration, and the
// command-line settings below override the source's own .git/config, so the
// imported folder cannot make Git run a program (hooks, fsmonitor, signature
// checks, external diff or text conversion).
function gitOrigin(source: string, relative: string) {
  try {
    const line = execFileSync(
      "git",
      [
        "-C",
        source,
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "core.fsmonitor=false",
        "-c",
        "log.showSignature=false",
        "-c",
        "gpg.program=false",
        "-c",
        "gpg.ssh.program=false",
        "-c",
        "gpg.x509.program=false",
        "-c",
        "diff.external=",
        "-c",
        "protocol.allow=never",
        "-c",
        "core.sshCommand=false",
        "log",
        "--no-show-signature",
        "--no-ext-diff",
        "--no-textconv",
        "-1",
        "--format=%an%x09%aI",
        "--",
        relative,
      ],
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 10000,
        env: {
          PATH: process.env.PATH,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_TERMINAL_PROMPT: "0",
          // A partial clone could otherwise fetch missing objects through the
          // source's own remote settings.
          GIT_NO_LAZY_FETCH: "1",
          GIT_SSH_COMMAND: "false",
        },
      },
    ).trim();
    const [author, date] = line.split("\t");
    return { author: author || "", date: date || "" };
  } catch {
    return { author: "", date: "" };
  }
}

function plan(source: string, file: string): Plan {
  const relative = path.relative(source, file).split(path.sep).join("/");
  const raw = readFileSync(file, "utf8")
    .replace(/^\uFEFF/, "")
    .replace(/\r\n?/g, "\n");
  const { fields, body } = frontmatter(raw);
  const lines = body.split("\n");
  const headingAt = lines.findIndex((line) => line.trim() !== "");
  const heading =
    headingAt >= 0 && /^#\s+/.test(lines[headingAt]) ? lines[headingAt].replace(/^#\s+/, "") : "";
  if (heading) lines.splice(headingAt, 1);
  const stem = path.basename(file, path.extname(file));
  let title = [heading, fields.title, stem].find((t) => t && !UNTITLED.test(t.trim())) ?? stem;
  title = title.replace(/\s+/g, " ").trim().slice(0, 120);

  const origin =
    fields.updated_by || fields.author || fields.created_by
      ? { author: "", date: "" }
      : gitOrigin(source, relative);
  const author = (fields.updated_by || fields.author || fields.created_by || origin.author).trim();
  const dateText = fields.updated || fields.date || fields.created || origin.date;
  const parsed = Date.parse(dateText);
  const created = Number.isFinite(parsed) ? parsed : statSync(file).mtimeMs;
  const date = new Date(created).toISOString().slice(0, 10);

  const text = lines.join("\n").trim();
  const provenance =
    "_Imported from `" + relative + "`, by " + (author || "unknown author") + ", " + date + "._";
  const markdown = "# " + title + "\n\n" + provenance + "\n\n" + text + "\n";
  return {
    source: relative,
    title,
    author: author || "unknown",
    date,
    contributor: "",
    status: text ? "import" : "skipped",
    reason: text ? undefined : "empty note",
    markdown,
    created: Math.floor(created),
  };
}

function contributor(store: Store, name: string) {
  return store.db
    .prepare("SELECT name,mcp FROM members WHERE name=? AND role='contributor' AND expires>?")
    .get(name, store.now()) as { name: string; mcp: string } | undefined;
}

export function importNotes(
  store: Store,
  operator: string,
  sourceDir: string,
  options: ImportOptions,
) {
  const source = realpathSync(path.resolve(sourceDir));
  check(lstatSync(source).isDirectory());
  // Never read the team's own storage back in as a source.
  const team = realpathSync(store.root);
  check(
    source !== team && !source.startsWith(team + path.sep) && !team.startsWith(source + path.sep),
  );
  const fallback = contributor(store, options.as);
  if (!fallback) throw new ImportError("--as must name an active contributor of this team.");
  const settings = store.settings();
  if (options.apply) check(!settings.paused);

  const seen = new Set<string>();
  const notes = markdownFiles(source).map((file) => plan(source, file));
  for (const note of notes) {
    if (note.status !== "import") continue;
    const mapped = options.authors?.[note.author];
    if (mapped && !contributor(store, mapped)) {
      throw new ImportError(`Author map names ${mapped}, who is not an active contributor.`);
    }
    const member = (mapped && contributor(store, mapped)) || fallback;
    note.contributor = member.name;
    const hash = digest(note.markdown);
    try {
      allowed(note.markdown, settings.blocked);
    } catch {
      Object.assign(note, {
        status: "skipped",
        reason: "over 16 KiB, control characters, a secret-like value or the blocked phrase",
      });
      continue;
    }
    const existing = store.db
      .prepare("SELECT id FROM shares WHERE digest=? AND state IN ('saved','pending')")
      .get(hash) as { id: string } | undefined;
    if (existing || seen.has(hash)) {
      Object.assign(note, { status: "skipped", reason: "already imported", id: existing?.id });
      continue;
    }
    seen.add(hash);
  }

  const queued = notes.filter((note) => note.status === "import");
  if (options.apply && queued.length) {
    const lease = writerLease(store);
    try {
      store.transaction(() => {
        for (const note of queued) {
          const member = contributor(store, note.contributor)!;
          const row: Share = {
            id: randomUUID(),
            actor: member.name,
            grantKey: member.mcp,
            markdown: note.markdown,
            title: note.title,
            digest: digest(note.markdown),
            nonce: secret(),
            created: note.created,
            expires: note.created,
            policy: settings.policy,
            seal: "",
            state: "pending",
            revision: null,
            replaces: null,
          };
          row.seal = seal(settings.id, row);
          store.db
            .prepare(
              "INSERT INTO shares (id,actor,title,markdown,digest,nonce,created,expires,policy,seal,state,revision,replaces,grantKey) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            )
            .run(
              row.id,
              row.actor,
              row.title,
              row.markdown,
              row.digest,
              row.nonce,
              row.created,
              row.expires,
              row.policy,
              row.seal,
              row.state,
              null,
              null,
              row.grantKey,
            );
          store.audit(operator, "import", row.id, "pending");
          note.id = row.id;
        }
      });
      new Sharing(store, new NoteRepository(store.root, settings.id)).reconcile();
    } finally {
      lease.close();
    }
    for (const note of queued) {
      const state = store.share(note.id!)?.state;
      note.status =
        state === "saved"
          ? "imported"
          : state === "blocked" || state === "conflict"
            ? state
            : "pending";
    }
  }

  const count = (status: string) => notes.filter((note) => note.status === status).length;
  return {
    mode: options.apply ? "applied" : "preview",
    source: path.basename(source),
    found: notes.length,
    imported: count("imported"),
    toImport: count("import"),
    skipped: count("skipped"),
    notes: notes.map(({ markdown: _markdown, created: _created, ...note }) => note),
  };
}
