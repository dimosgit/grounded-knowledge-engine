import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, realpathSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { NoteRepository, digest } from "./git.js";
import { TeamIndex } from "./index.js";
import { workConfig } from "./identity.js";
import { check, outsideCheckout, Store } from "./store.js";

export function writerLease(store: Store) {
  const lease = new DatabaseSync(path.join(store.root, "writer.sqlite"));
  try {
    lease.exec("BEGIN EXCLUSIVE");
    return lease;
  } catch (error) {
    lease.close();
    throw error;
  }
}

export function inspectTeam(store: Store) {
  check(store.db.prepare("PRAGMA quick_check").get()?.quick_check === "ok");
  const config = store.settings();
  const repo = new NoteRepository(store.root, config.id);
  const index = new TeamIndex(store, repo);
  try {
    index.refresh();
    const active = store.all("saved");
    const revision = repo.head();
    for (const row of active) check(row.revision === repo.receipt(row, revision));
    for (const row of store.all("pending")) check(digest(row.markdown) === row.digest);
    return {
      storage: "ok",
      mode: workConfig(store) ? "work" : "synthetic",
      paused: !!config.paused,
      activeNotes: active.length,
      pending: store.all("pending").length,
      withdrawals: store.all("withdrawn").length,
      conflicts: store.all("conflict").length,
      members: Number(
        store.db
          .prepare("SELECT COUNT(*) AS n FROM members WHERE role!='revoked' AND expires>?")
          .get(store.now())?.n,
      ),
    };
  } finally {
    index.close();
  }
}

function copyBare(source: string, destination: string) {
  check(lstatSync(source).isDirectory());
  for (const name of readdirSync(source, { recursive: true, encoding: "utf8" })) {
    const info = lstatSync(path.join(source, name));
    check(info.isDirectory() || info.isFile());
  }
  cpSync(source, destination, { recursive: true, errorOnExist: true, force: false });
}

// Offline copies only. Never copy a service environment, access logs, or a
// writer lock. Restore into a new location with every old credential revoked.
export function copyTeam(store: Store, output: string, operator: string, restore: boolean) {
  outsideCheckout(output);
  const destination = path.join(realpathSync(path.dirname(output)), path.basename(output));
  const root = realpathSync(store.root);
  check(!destination.startsWith(root + path.sep) && !existsSync(destination));
  const lease = writerLease(store);
  try {
    check(store.settings().paused);
    const before = inspectTeam(store);
    mkdirSync(destination, { mode: 0o700 });
    // Reserve the DB filename exclusively inside a fresh, owner-only directory.
    const file = path.join(destination, "operations.sqlite");
    store.db.prepare("VACUUM INTO ?").run(file);
    const copy = new Store(destination);
    try {
      copy.db.exec("CREATE TABLE IF NOT EXISTS offline(kind TEXT)");
      copy.db.prepare("INSERT INTO offline VALUES(?)").run(restore ? "restoring" : "backup");
      if (restore) {
        copy.db.exec(
          "UPDATE members SET role='revoked',expires=0; UPDATE shares SET state='cancelled',markdown='',title='' WHERE state='awaiting_approval'",
        );
      }
      copyBare(path.join(root, "notes.git"), path.join(destination, "notes.git"));
      if (existsSync(path.join(root, "replica.git")))
        copyBare(path.join(root, "replica.git"), path.join(destination, "replica.git"));
      const after = inspectTeam(copy);
      check(
        after.activeNotes === before.activeNotes &&
          after.pending === before.pending &&
          after.withdrawals === before.withdrawals,
      );
      copy.audit(operator, restore ? "restore" : "backup");
      if (restore) copy.db.exec("DROP TABLE offline");
      return after;
    } finally {
      copy.db.close();
    }
  } finally {
    lease.close();
  }
}

/**
 * Seven-day adoption counts for the pilot gates. A share counts once it
 * reached Git; imported notes and the members in `exclude` (for example the
 * pilot owner) are left out. Counts still include synthetic test traffic.
 */
export function teamStats(store: Store, exclude: string[] = [], days = 7) {
  store.maintain();
  const since = store.now() - days * 86400000;
  const skip = exclude.length
    ? " AND a.actor NOT IN (" + exclude.map(() => "?").join(",") + ")"
    : "";
  const shared = store.db
    .prepare(
      "SELECT a.actor AS member, COUNT(*) AS shares FROM audit a WHERE a.action='share' AND a.outcome='saved' AND a.at>=?" +
        skip +
        " AND a.id NOT IN (SELECT id FROM audit WHERE action='import') GROUP BY a.actor ORDER BY shares DESC, member",
    )
    .all(since, ...exclude) as { member: string; shares: number }[];
  const cited = store.db
    .prepare(
      "SELECT COUNT(*) AS citations, COUNT(DISTINCT a.actor) AS readers FROM audit a JOIN shares s ON s.id=a.id WHERE a.action='cite' AND a.actor<>s.actor AND a.at>=?" +
        skip,
    )
    .get(since, ...exclude) as { citations: number; readers: number };
  return {
    days,
    excluded: exclude,
    sharers: shared.length,
    shares: shared.reduce((sum, row) => sum + Number(row.shares), 0),
    byMember: shared.map((row) => ({ member: row.member, shares: Number(row.shares) })),
    colleague_citations: Number(cited.citations),
    readers: Number(cited.readers),
  };
}
