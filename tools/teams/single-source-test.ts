import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { NoteRepository } from "./git.js";
import { TeamIndex } from "./index.js";
import { Sharing } from "./sharing.js";
import { initTeam, Store } from "./store.js";

// A team fact often lives in one short note. Team answers accept one strong
// note, but a question on the right topic asking a detail no note gives must
// still be declined. Cases 1-12 set the thresholds; 13-24 were unseen then.
const notes: [string, string][] = [
  ["Pallet label check", "Scan the SSCC barcode on every pallet before loading."],
  ["Carrier onboarding", "New carriers send a label sample first."],
  ["Quote review call", "The quote review needs a margin check before approval."],
  ["Release checklist", "The release checklist requires a rollback rehearsal."],
  ["Invoice reconciliation", "The invoice reconciliation requires a ledger export."],
  ["Warehouse inventory", "The warehouse inventory requires a cycle count."],
  ["Shipment tracking", "The shipment tracking requires a parcel identifier."],
  ["Contract review", "The contract review requires a legal signature."],
  ["Training schedule", "The training schedule requires a mentor confirmation."],
];
const answerable: [string, string][] = [
  ["What must be scanned on every pallet before loading?", "Pallet label check"],
  ["What do new carriers send first?", "Carrier onboarding"],
  ["What does the quote review need before approval?", "Quote review call"],
  ["What does the release checklist require?", "Release checklist"],
  ["What do we scan before loading?", "Pallet label check"],
  ["Which barcode is checked on pallets?", "Pallet label check"],
  ["What sample do new carriers provide?", "Carrier onboarding"],
  ["Which signature does a contract review need?", "Contract review"],
  ["What count does the warehouse inventory require?", "Warehouse inventory"],
  ["What identifier is needed to track a shipment?", "Shipment tracking"],
  ["Who confirms the training schedule?", "Training schedule"],
  ["What export is needed to reconcile invoices?", "Invoice reconciliation"],
];
const unanswerable = [
  "What is the pallet weight limit?",
  "Who approves the carrier contract renewal fee?",
  "What is the capital of France?",
  "How many vacation days do new employees get?",
  "What color are the loading dock doors?",
  "When is the next quote review meeting scheduled?",
  "How much does shipment tracking cost per parcel?",
  "Which ledger software does finance use?",
  "How long does a contract review take?",
  "Where is the warehouse located?",
  "Who is the mentor for new hires in sales?",
  "What is the release date of the next version?",
];

const tmp = mkdtempSync(path.join(tmpdir(), "gke-team-single-"));
try {
  const dir = path.join(tmp, "team");
  initTeam(dir, "Single source");
  const store = new Store(dir);
  const repo = new NoteRepository(dir, store.settings().id);
  const sharing = new Sharing(store, repo);
  const keys = store.member("Admin", "Kai", "contributor")!;
  const writer = store.authenticate("mcp", keys.mcp);
  const browser = store.authenticate("browser", keys.browser);
  const reader = store.authenticate("mcp", store.member("Admin", "Rae", "reader")!.mcp);
  for (const [title, draft] of notes) {
    const preview = sharing.preview(writer, title, draft);
    sharing.decide(browser, preview.id, sharing.review(browser, preview.id).seal, "approve");
  }
  sharing.reconcile();
  const index = new TeamIndex(store, repo);
  index.refresh();
  for (const [question, title] of answerable) {
    const result = await index.ask(reader, question);
    assert.equal(result.abstained, false, "answered: " + question);
    assert.equal(result.citations[0]?.title, title, "cites the right note: " + question);
  }
  for (const question of unanswerable) {
    assert.equal((await index.ask(reader, question)).abstained, true, "declined: " + question);
  }
  index.close();
  store.db.close();
  console.log(
    "Team single-note answers passed: 12 of 12 answered from the right note, 12 of 12 near misses declined.",
  );
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
