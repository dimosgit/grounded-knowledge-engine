import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { runTeam } from "./cli.js";
import { teamStats } from "./operations.js";
import { initTeam, Store } from "./store.js";

// Synthetic team only. Drives `gke team import` and `gke team stats` through the
// CLI entry point, and checks what teamStats counts and leaves out.
const tmp = mkdtempSync(path.join(tmpdir(), "gke-team-stats-"));
const cli = async (...args: string[]) => {
  const lines: string[] = [];
  const log = console.log;
  console.log = (...parts: unknown[]) => void lines.push(parts.join(" "));
  try {
    const code = await runTeam(args);
    return { code, out: lines.join("\n") };
  } finally {
    console.log = log;
  }
};
try {
  const source = path.join(tmp, "vault");
  const write = (file: string, text: string) => {
    mkdirSync(path.dirname(path.join(source, file)), { recursive: true });
    writeFileSync(path.join(source, file), text);
  };
  write(
    "topics/release.md",
    "---\nupdated: 2026-11-25\nupdated_by: Anna Example\n---\n# Release rule\n\nEvery release needs a rollback rehearsal.\n",
  );
  write(
    "topics/handoff.md",
    "---\nupdated: 2026-11-26\nupdated_by: Ben Example\n---\n# Handoff rule\n\nWrite the handoff before the shift ends.\n",
  );
  execFileSync("git", ["-C", source, "init", "-q", "-b", "main"], { stdio: "ignore" });
  const authors = path.join(tmp, "authors.json");
  writeFileSync(authors, JSON.stringify({ "Anna Example": "Anna", "Ben Example": "Ben" }));

  const dir = path.join(tmp, "team");
  initTeam(dir, "Example Operations");
  let store = new Store(dir);
  for (const name of ["Anna", "Ben", "Operator"]) store.member("Admin", name, "contributor");
  store.member("Admin", "Rae", "reader");
  store.db.close();

  // import: needs --as; previews without --apply; --authors maps the writers.
  await assert.rejects(cli("import", dir, source), /Team operation failed|--as/);
  const preview = await cli("import", dir, source, "--as", "Operator", "--authors", authors);
  assert.equal(preview.code, 0);
  assert.match(preview.out, /Preview only\. Nothing was written/);
  store = new Store(dir);
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM shares").get()?.n, 0);
  store.db.close();
  const applied = await cli(
    "import",
    dir,
    source,
    "--as",
    "Operator",
    "--authors",
    authors,
    "--apply",
  );
  assert.equal(JSON.parse(applied.out).imported, 2);
  store = new Store(dir);
  const owners = store.db.prepare("SELECT id, actor FROM shares ORDER BY actor").all() as {
    id: string;
    actor: string;
  }[];
  assert.deepEqual(
    owners.map((row) => row.actor),
    ["Anna", "Ben"],
    "--authors decides who owns each imported note",
  );

  // stats: imported notes are not shares; colleague citations count, citing
  // your own note does not; --exclude removes a member from both counts.
  const before = teamStats(store);
  assert.equal(before.shares, 0, "imports never count as shares");
  store.audit("Anna", "share", "live-1", "saved");
  store.audit("Anna", "share", "live-2", "saved");
  store.audit("Ben", "share", "live-3", "saved");
  store.audit("Ben", "share", "live-4", "denied");
  const [anna, ben] = owners;
  store.audit("Rae", "cite", anna.id);
  store.audit("Rae", "cite", ben.id);
  store.audit("Ben", "cite", anna.id);
  store.audit("Anna", "cite", anna.id);
  const stats = teamStats(store);
  assert.deepEqual(stats.byMember, [
    { member: "Anna", shares: 2 },
    { member: "Ben", shares: 1 },
  ]);
  assert.equal(stats.sharers, 2);
  assert.equal(stats.shares, 3);
  assert.equal(stats.colleague_citations, 3);
  assert.equal(stats.readers, 2);
  store.db.close();

  const excluded = JSON.parse(
    (await cli("stats", dir, "--exclude", "Anna", "--exclude", "Rae")).out,
  );
  assert.deepEqual(excluded.excluded, ["Anna", "Rae"]);
  assert.deepEqual(excluded.byMember, [{ member: "Ben", shares: 1 }]);
  assert.equal(excluded.colleague_citations, 1);
  assert.equal(excluded.readers, 1);
  await assert.rejects(cli("stats", dir, "--exclude"), /Team operation failed/);
  await assert.rejects(cli("stats", dir, "--exclude", "bad name;"), /Team operation failed/);
  console.log(
    "Team stats checks passed: import preview, apply and authors via the CLI; shares, colleague citations and --exclude.",
  );
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
