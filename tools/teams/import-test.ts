import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { NoteRepository } from "./git.js";
import { TeamIndex } from "./index.js";
import { ImportError, importNotes } from "./import.js";
import { writerLease } from "./operations.js";
import { Store, initTeam } from "./store.js";

// Synthetic notes only. The source mimics a team vault: served folders listed
// in .gke/workspace.json, Obsidian files, frontmatter written by a sync, and
// notes whose only author and date come from Git.
const tmp = mkdtempSync(path.join(tmpdir(), "gke-team-import-"));
try {
  const source = path.join(tmp, "vault");
  const write = (file: string, text: string) => {
    mkdirSync(path.dirname(path.join(source, file)), { recursive: true });
    writeFileSync(path.join(source, file), text);
  };
  write(".gke/workspace.json", JSON.stringify({ scanRoots: ["calls", "topics"] }));
  write(".obsidian/app.json", "{}");
  write("Start here.md", "# Start here\n\nNot a served folder.\n");
  write(
    "calls/2026-11-20-ben-quote-review.md",
    "---\nupdated: 2026-11-20\nupdated_by: Ben Example\n---\n# Quote review call\n\nThe quote review needs a margin check before approval.\n",
  );
  write(
    "topics/Rollback note.md",
    "---\ntitle: Untitled note\nupdated: 2026-11-25\nupdated_by: Anna Example\n---\n# Untitled note\n\nEvery release needs a rollback rehearsal.\n",
  );
  write("topics/handoff.md", "# Handoff rule\n\nWrite the handoff before the shift ends.\n");
  write("topics/secret.md", "# Access\n\npassword: hunter22\n");
  write("topics/empty.md", "---\nupdated_by: Ben Example\n---\n");
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", source, ...args], {
      stdio: "ignore",
      env: {
        PATH: process.env.PATH,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_AUTHOR_NAME: "Chris Example",
        GIT_AUTHOR_EMAIL: "chris@example.invalid",
        GIT_AUTHOR_DATE: "2026-11-18T10:00:00Z",
        GIT_COMMITTER_NAME: "Chris Example",
        GIT_COMMITTER_EMAIL: "chris@example.invalid",
      },
    });
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-q", "-m", "Seed");

  const dir = path.join(tmp, "team");
  initTeam(dir, "Example Operations");
  const store = new Store(dir);
  store.member("Admin", "Ben", "contributor");
  store.member("Admin", "Operator", "contributor");
  store.member("Admin", "Robin", "reader");
  const reader = store.member("Admin", "Rae", "reader")!;
  const authors = { "Ben Example": "Ben" };

  assert.throws(() => importNotes(store, "Admin", source, { as: "Robin" }), ImportError);
  assert.throws(
    () =>
      importNotes(store, "Admin", source, { as: "Operator", authors: { "Ben Example": "Robin" } }),
    ImportError,
  );
  assert.throws(() => importNotes(store, "Admin", dir, { as: "Operator" }));

  const preview = importNotes(store, "Admin", source, { as: "Operator", authors });
  assert.equal(preview.mode, "preview");
  assert.equal(preview.found, 5, "only the served folders are read");
  assert.equal(preview.toImport, 3);
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM shares").get()?.n, 0);
  const bySource = new Map(preview.notes.map((note) => [note.source, note]));
  assert.equal(bySource.get("topics/secret.md")?.status, "skipped");
  assert.equal(bySource.get("topics/empty.md")?.reason, "empty note");
  assert.equal(bySource.get("topics/Rollback note.md")?.title, "Rollback note");
  assert.deepEqual(
    ["author", "date", "contributor"].map(
      (key) => bySource.get("topics/handoff.md")?.[key as "author"],
    ),
    ["Chris Example", "2026-11-18", "Operator"],
    "author and date fall back to the source's Git history",
  );

  const lease = writerLease(store);
  assert.throws(() =>
    importNotes(store, "Admin", source, { as: "Operator", authors, apply: true }),
  );
  lease.close();

  const applied = importNotes(store, "Admin", source, { as: "Operator", authors, apply: true });
  assert.equal(applied.imported, 3);
  const again = importNotes(store, "Admin", source, { as: "Operator", authors, apply: true });
  assert.equal(again.imported, 0);
  assert.equal(again.notes.filter((note) => note.reason === "already imported").length, 3);

  const repo = new NoteRepository(dir, store.settings().id);
  const index = new TeamIndex(store, repo);
  index.refresh();
  const asker = store.authenticate("mcp", reader.mcp);
  const answer = await index.ask(asker, "What does the quote review need before approval?");
  const cited = answer.citations[0];
  assert.equal(cited?.contributor, "Ben", "a mapped author becomes the contributor");
  assert.equal(cited?.date.slice(0, 10), "2026-11-20", "the original date is kept");
  assert.match(cited?.path ?? "", /^kb\/topics\/[a-f0-9-]{36}\.md$/);
  const recent = index.recent(asker);
  assert.deepEqual(
    recent.notes.map((note) => note.title),
    ["Rollback note", "Quote review call", "Handoff rule"],
    "recent notes keep their original order by date",
  );
  const opened = index.read(asker, recent.notes[0].id);
  assert.ok("excerpt" in opened);
  const text = opened.excerpt;
  assert.match(text, /Imported from `topics\/Rollback note\.md`, by Anna Example, 2026-11-25/);
  index.close();
  store.db.close();
  console.log(
    "Team import checks passed: served folders, authors, dates, safety, idempotency and lock.",
  );
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
