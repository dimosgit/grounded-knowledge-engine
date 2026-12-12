import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { digest, NoteRepository } from "./git.js";
import { initTeam, Store } from "./store.js";
import { TeamIndex } from "./index.js";
import { Sharing } from "./sharing.js";

const fixtures = [
  ["Release checklist", "rollback rehearsal"],
  ["Invoice reconciliation", "ledger export"],
  ["Delivery handover", "signed manifest"],
  ["Incident escalation", "duty manager"],
  ["Archive rotation", "quarterly review"],
  ["Design approval", "accessibility review"],
  ["Service migration", "staging rehearsal"],
  ["Payroll validation", "finance signature"],
  ["Capacity planning", "weekly forecast"],
  ["Budget review", "expense summary"],
  ["Partner onboarding", "vendor questionnaire"],
  ["Quality sampling", "random selection"],
  ["Access renewal", "supervisor signature"],
  ["Customer feedback", "survey summary"],
  ["Training schedule", "mentor confirmation"],
  ["Warehouse inventory", "cycle count"],
  ["Shipment tracking", "parcel identifier"],
  ["Maintenance window", "change ticket"],
  ["Contract review", "legal signature"],
  ["Product launch", "support briefing"],
];

const tmp = mkdtempSync(path.join(tmpdir(), "gke-team-eval-"));
const dir = path.join(tmp, "pilot");
initTeam(dir, "Synthetic pilot");
const store = new Store(dir);
const repo = new NoteRepository(dir, store.settings().id);
const index = new TeamIndex(store, repo);
const writer = new Sharing(store, repo);
const reader = store.authenticate("mcp", store.member("Admin", "Riley", "reader")!.mcp);
const users = ["Kai", "Morgan", "Jamie"].map((name) => {
  const keys = store.member("Admin", name, "contributor")!;
  return {
    actor: store.authenticate("mcp", keys.mcp),
    browser: store.authenticate("browser", keys.browser),
  };
});

async function evaluate() {
  const cases = fixtures.map(([title, fact], i) => {
    const { actor, browser } = users[i % users.length];
    const quote = "The " + title.toLowerCase() + " requires a " + fact + ".";
    const draft = writer.preview(actor, title, quote);
    writer.decide(browser, draft.id, writer.review(browser, draft.id).seal, "approve");
    return { title, fact, quote, id: draft.id, author: actor.name };
  });
  writer.reconcile();
  index.refresh();
  assert.equal(store.all("saved").length, 20);
  let correct = 0,
    grounded = 0,
    unanswered = 0;
  for (const entry of cases) {
    const result = await index.ask(
      reader,
      "What does the " + entry.title.toLowerCase() + " require?",
    );
    if (!result.abstained && result.answer.includes(entry.fact)) correct++;
    if (
      !result.abstained &&
      result.confidence.score !== null &&
      result.citations.some(
        (c) =>
          c.id === entry.id &&
          c.line === 3 &&
          c.quote === entry.quote &&
          c.contributor === entry.author &&
          c.revision === result.revision,
      )
    )
      grounded++;
    for (const c of result.citations) {
      const read = index.read(reader, c.id, c.line, c.digest, c.revision);
      assert.ok("excerpt" in read && read.excerpt.split("\n")[0] === c.quote);
    }
    const empty = await index.ask(reader, "unknown" + entry.id.replaceAll("-", ""));
    if (empty.abstained && empty.confidence.score === null && !empty.citations.length) unanswered++;
  }
  const weak = await index.ask(reader, 'What does the release checklist say about "QuasarFlux"?');
  assert.ok(weak.abstained && weak.sources.startsWith("Matches only"));
  console.log({
    questions: cases.length,
    correct,
    grounded,
    unanswered,
    weakAbstained: weak.abstained,
  });
  assert.ok(correct >= 18 && grounded >= 18 && unanswered === 20);
}

// A simulated changing provider exercises the production index/reader lifecycle.
// The pilot write API itself only creates new paths.
async function switches() {
  const id = store.all("saved")[0].id;
  let revision = 0;
  const quote = (n: number) => "The release checklist requires marker" + n + " approval.";
  const markdown = (n: number) => "# Release checklist\n\n" + quote(n) + "\n";
  const author = (n: number) => "Contributor" + n;
  const replay = new NoteRepository(dir, store.settings().id);
  const files = repo.read(repo.head());
  replay.head = () => String(revision);
  replay.read = () => new Map(files).set(id, markdown(revision));
  const live = new TeamIndex(store, replay);
  let peak = 0;
  function refresh() {
    store.db
      .prepare("UPDATE shares SET digest=?,actor=? WHERE id=?")
      .run(digest(markdown(revision)), author(revision), id);
    live.refresh();
  }
  // Remove a second release checklist from this synthetic fixture if necessary.
  const existing = store
    .all("saved")
    .find((row) => files.get(row.id)?.startsWith("# Release checklist"));
  if (existing && existing.id !== id)
    store.db.prepare("UPDATE shares SET state='superseded' WHERE id=?").run(existing.id);
  try {
    refresh();
    for (let i = 0; i < 20; i++) {
      const queries = Array.from({ length: 50 }, () => live.ask(reader, "Release checklist"));
      revision++;
      refresh();
      peak = Math.max(peak, process.memoryUsage().rss);
      for (const answer of await Promise.all(queries)) {
        assert.equal(answer.revision, String(i));
        const source = answer.citations[0];
        assert.equal(source.revision, String(i));
        assert.equal(source.digest, digest(markdown(i)));
        assert.equal(source.contributor, author(i));
        assert.equal(source.quote, quote(i));
        assert.equal(source.line, 3);
        assert.equal(source.id, id);
        assert.ok("message" in live.read(reader, id, 3, source.digest, source.revision));
      }
    }
    // A replacement whose head moves while building cannot displace the healthy one.
    let reads = 0;
    replay.head = () => String(21 + reads++);
    assert.throws(() => live.refresh());
    assert.equal(live.recent(reader).revision, "20");
    assert.ok(live.recent(reader).stale);
    console.log({
      switches: 20,
      verifiedConcurrentAnswers: 1000,
      peakRssMiB: Math.round(peak / 1048576),
    });
  } finally {
    live.close();
  }
}
try {
  await evaluate();
  index.close();
  await switches();
} finally {
  index.close();
  store.db.close();
  rmSync(tmp, { recursive: true, force: true });
}
