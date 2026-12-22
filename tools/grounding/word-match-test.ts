import { openMarkdownSnapshot } from "./sqlite-index.js";
import assert from "node:assert/strict";
import {
  buildTermIndex,
  foldText,
  asksForDefinition,
  isWordInName,
  relatedWordKind,
  textHasWordOrFamily,
  umlautAlternates,
  wordStem,
} from "./word-match.js";

// Umlauts and accents
assert.equal(foldText("Prüfung der Lieferscheine"), "pruefung der lieferscheine");
assert.equal(foldText("Straße"), "strasse");
assert.equal(foldText("Café résumé"), "cafe resume");
assert.equal(foldText("PRÜFUNG"), "pruefung");

// Word families share a stem
const family = (words: string[]) => new Set(words.map(wordStem)).size === 1;
assert.ok(
  family(["approve", "approves", "approved", "approver", "approval", "approvals"]),
  "approve family",
);
assert.ok(family(["quote", "quotes", "quoted", "quotation"]), "quote family");
assert.ok(family(["warehouse", "warehouses"]), "warehouse family");
assert.ok(family(["plan", "plans", "planning", "planned"]), "plan family");
assert.ok(family(["carrier", "carriers"]), "carrier family");
assert.ok(family(["Prüfung", "Prüfungen", "Pruefung"]), "Prüfung family");
assert.ok(family(["Lieferschein", "Lieferscheine", "Lieferscheinen"]), "Lieferschein family");
assert.ok(family(["process", "processes"]), "process family");
assert.ok(family(["note", "notes"]), "note family");
assert.ok(family(["category", "categories"]), "category family");
assert.ok(family(["order", "orders"]), "order family");

// Short words, numbers and unrelated words stay apart
assert.equal(wordStem("api"), "api");
assert.equal(wordStem("s4hana"), "s4hana");
assert.notEqual(wordStem("planet"), wordStem("plan"));
assert.notEqual(wordStem("status"), wordStem("stat"));
assert.notEqual(wordStem("user"), wordStem("us"));

// Variants from an index vocabulary
const index = buildTermIndex([
  "approver",
  "approval",
  "approve",
  "quote",
  "quotation",
  "lieferschein",
  "lieferscheinen",
  "warehouse",
  "warehouses",
  "planet",
  "planning",
  "plan",
  "approximate",
  "pruefung",
  "s4hana",
]);
const terms = (word: string) => index.variantsFor(word).map((variant) => variant.term);
assert.deepEqual(terms("approves").slice(0, 3).sort(), ["approval", "approve", "approver"]);
assert.ok(!terms("approves").includes("approximate"), "approximate is not an approval");
assert.ok(terms("quotes").includes("quote") && terms("quotes").includes("quotation"));
assert.ok(terms("warehou").includes("warehouse"), "a typed fragment finds the word");
assert.ok(terms("schein").includes("lieferschein"), "a compound part finds the compound");
assert.ok(!terms("plan").includes("planet"), "plan does not find planet");
assert.ok(terms("plan").includes("planning"));
assert.ok(terms("Prüfungen").includes("pruefung"), "umlaut query finds the folded word");
assert.deepEqual(terms("api"), [], "short words get no variants");
assert.ok(!terms("approver").includes("approver"), "never returns the word itself");
assert.equal(index.variantsFor("approves")[0]?.kind, "family");
assert.ok(index.variantsFor("approves").every((variant) => variant.factor < 1));

// The per-word check gives the same answer as the index lookup.
const vocabulary = [
  "approver",
  "approval",
  "approve",
  "quote",
  "quotation",
  "lieferschein",
  "lieferscheinen",
  "warehouse",
  "warehouses",
  "planet",
  "planning",
  "plan",
  "approximate",
  "pruefung",
  "s4hana",
  "port",
  "portal",
  "ports",
  "portfolio",
  "zebra",
  "zebrafinch",
  "zebranmulbua",
  "project",
  "projects",
];
const vocabIndex = buildTermIndex(vocabulary);
for (const query of [
  "approves",
  "quotes",
  "warehou",
  "schein",
  "plan",
  "pruefungen",
  "api",
  "port",
  "zebra",
  "project",
]) {
  const folded = foldText(query);
  const viaIndex = new Map(
    vocabIndex.variantsFor(folded).map((variant) => [variant.term, variant.kind]),
  );
  for (const term of vocabulary) {
    const kind = relatedWordKind(folded, term);
    const expected = term === folded ? "exact" : (viaIndex.get(term) ?? null);
    assert.equal(kind, expected, `${query} -> ${term}`);
  }
}
assert.equal(relatedWordKind("port", "portfolio"), null, "portfolio is not port");
assert.equal(relatedWordKind("port", "portal"), "family", "portal is in the port family");
assert.equal(relatedWordKind("zebra", "zebranmulbua"), null, "seven extra letters are too many");
assert.equal(relatedWordKind("zebra", "zebrafinch"), "prefix");

// Text checks used by rerankers
assert.equal(
  textHasWordOrFamily("quotes above 50,000 need a second approver", "approves"),
  "family",
);
assert.equal(textHasWordOrFamily("quotes above 50,000", "quotes"), "exact");
assert.equal(textHasWordOrFamily("nothing here", "approves"), null);

// SQLite stores umlauts without the e
assert.deepEqual(umlautAlternates("pruefung"), ["prufung"]);
assert.deepEqual(umlautAlternates("approval"), []);

// A caller-owned snapshot is query-only; search must need no write there.
const snapshot = openMarkdownSnapshot([
  { path: "kb/release.md", markdown: "# Release checklist\n\nIt requires indigo approval." },
  { path: "kb/lunch.md", markdown: "# Lunch rota\n\nThe team eats at noon." },
]);
try {
  const { hits, signals } = snapshot.retriever.search({ query: "release checklist approval" });
  assert.equal(hits[0].path, "kb/release.md");
  assert.equal(signals.askedCoverage, 1);
  const ask = (query: string) => snapshot.retriever.search({ query }).signals;
  assert.equal(ask("What's the lunch rota?").askedWords, 2, "'s and filler words are not asked");
  assert.equal(ask("Where can't the team eat?").askedWords, 2, "nor is a negated auxiliary");
  assert.equal(ask("When is the approval?").askedWordsInName, 0);
  assert.equal(ask("the release approval").askedWordsInName, 1);
} finally {
  snapshot.close();
}

for (const question of ["What is singleflight?", "Who's Dov?", "what are textons"]) {
  assert.ok(asksForDefinition(question), question);
}
for (const question of ["What is the rent?", "Who is my manager?", "What is in Module 3?"]) {
  assert.ok(!asksForDefinition(question), question);
}
assert.ok(isWordInName("curriculum", "Module list", "notes/Kernel Curriculum.md"));
assert.ok(isWordInName("accessreview", "Local Access Review", "notes/a.md"));
assert.ok(!isWordInName("notes", "Module list", "notes/a.md"), "a folder does not name the note");

console.log("word-match tests passed");
