#!/usr/bin/env node
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { answerGrounded } from "../answer-service.js";
import { createGroundingApplicationService } from "../grounding-application-service.js";
import { getSqliteKbRetriever } from "../sqlite-index.js";
import type { SearchArgs } from "../types.js";
import { loadWorkspaceContext } from "../../workspaces/config.js";
import { judgeCandidates, readsAsEnglish } from "./answer-judge.js";
import { semanticFromEnv } from "./host.js";
import { hybridSearch } from "./hybrid-search.js";
import type { PassageJudge, TextEmbedder } from "./models.js";
import { SemanticIndex } from "./semantic-index.js";
import { vectorPathFor } from "./vector-store.js";

/** Stands in for the model: each group of words is one dimension of meaning. */
const MEANINGS = [
  ["idempotency", "charged", "twice", "retry"],
  ["sourdough", "bread", "loaf", "dough"],
  ["creak", "noise", "pedalling", "crank"],
  ["secret", "hidden"],
];

class FakeEmbedder implements TextEmbedder {
  readonly dimensions = MEANINGS.length + 1;
  embedded: string[] = [];
  constructor(readonly id = "fake:1") {}
  private vector(text: string): Float32Array {
    const lower = text.toLowerCase();
    const raw = MEANINGS.map((words) => words.filter((word) => lower.includes(word)).length);
    raw.push(0.1);
    const length = Math.hypot(...raw);
    return Float32Array.from(raw.map((value) => value / length));
  }
  async embedPassages(texts: readonly string[]) {
    this.embedded.push(...texts);
    return texts.map((text) => this.vector(text));
  }
  async embedQuery(text: string) {
    return this.vector(text);
  }
}

const NOTES: Record<string, string> = {
  "kb/payments.md":
    "# Idempotency keys\n\nEach request carries a key; a retry returns the first result.",
  "kb/bread.md": "# Sourdough loaf\n\nProof the dough overnight, then bake it hot.",
  "kb/bike.md": "# Bottom bracket creak\n\nThe crank interface sings under load.",
  "kb/hidden.md":
    "---\ntrack: other\n---\n# Secret plan\n\nHidden notes about being charged twice.",
  "kb/archive/old.md": "# Old idempotency note\n\nRetry twice, charged once. Superseded.",
  "kb/refunds.md": "---\nmodule: billing\n---\n# Refund desk\n\nIf charged twice, ask here.",
  "kb/customers.md": "# Customers\n\nOpening hours and the customer desk are listed here.",
};
const QUESTION = "why was my customer charged twice";

const root = await fs.mkdtemp(path.join(os.tmpdir(), "gke-semantic-"));
const cachePath = path.join(root, ".cache", "index.sqlite");
const open = (forceRefresh = false) =>
  getSqliteKbRetriever({ repoRoot: root, scanRoots: ["kb"], cachePath, forceRefresh });
const paths = async (semantic: SemanticIndex, args: SearchArgs) =>
  (await hybridSearch(await open(), semantic, { ...args, disableCache: true })).hits.map(
    (hit) => hit.path,
  );

try {
  for (const [file, text] of Object.entries(NOTES)) {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(path.join(root, file), text);
  }
  const retriever = await open(true);
  const wordsOnly = retriever.search({ query: QUESTION, disableCache: true });
  assert.ok(
    !wordsOnly.hits.some((hit) => hit.path === "kb/payments.md"),
    "the note shares no word with the question",
  );

  const embedder = new FakeEmbedder();
  const semantic = new SemanticIndex(embedder);
  const built = await semantic.build(retriever);
  assert.equal(built.embedded, built.passages);
  assert.deepEqual(await semantic.coverage(retriever), {
    passages: built.passages,
    embedded: built.passages,
  });

  // Finds the note by meaning, and marks how close it is.
  const found = await hybridSearch(retriever, semantic, { query: QUESTION, disableCache: true });
  const hit = found.hits.find((item) => item.path === "kb/payments.md");
  assert.ok(hit, "found by meaning");
  assert.ok((hit.similarity ?? 0) > 0.5);
  assert.deepEqual(found.wordEvidence?.hits, wordsOnly.hits, "word evidence is kept as it was");

  // Scope and filters apply before ranking, for meaning as for words.
  assert.ok(!(await paths(semantic, { query: QUESTION })).includes("kb/archive/old.md"));
  assert.ok(
    (await paths(semantic, { query: QUESTION, includeArchive: true })).includes(
      "kb/archive/old.md",
    ),
  );
  assert.deepEqual(await paths(semantic, { query: QUESTION, allowedPaths: [] }), []);
  for (const file of await paths(semantic, {
    query: QUESTION,
    allowedPaths: ["kb/bread.md", "kb/payments.md"],
  })) {
    assert.ok(["kb/bread.md", "kb/payments.md"].includes(file), `${file} is outside the scope`);
  }
  assert.deepEqual(await paths(semantic, { query: QUESTION, track: "other" }), ["kb/hidden.md"]);
  assert.ok((await paths(semantic, { query: QUESTION, limit: 2 })).length <= 2);
  const inModule = { query: QUESTION, module: "billing" };
  assert.deepEqual(await paths(semantic, inModule), ["kb/refunds.md"]);

  // Meaning never turns a refusal into an answer.
  const ask = (search: (args: SearchArgs) => Promise<any>) =>
    answerGrounded(
      { question: QUESTION, strict: true },
      { search, listDocuments: async () => retriever.getDocuments() },
    );
  const byWords = await ask(async (args) => retriever.search({ ...args, disableCache: true }));
  const byBoth = await ask((args) =>
    hybridSearch(retriever, semantic, { ...args, disableCache: true }),
  );
  assert.equal(byBoth.abstained, byWords.abstained);
  assert.deepEqual(byBoth.gate, byWords.gate);
  assert.ok(byBoth.evidence.some((item) => item.path === "kb/payments.md"));

  // The gate and the label come from the word evidence, whatever meaning adds.
  const strong = retriever.search({ query: "sourdough loaf dough overnight", disableCache: true });
  const weak = retriever.search({ query: "customer opening parade schedule", disableCache: true });
  const answer = (search: object) =>
    answerGrounded(
      { question: "sourdough loaf dough overnight", strict: true },
      { search: async () => search as any, listDocuments: async () => retriever.getDocuments() },
    );
  const [bread] = strong.hits;
  const other = retriever.search({ query: "bottom bracket creak", disableCache: true }).hits[0];
  const high = {
    ...strong,
    hits: [bread, other, ...strong.hits.slice(1)],
    signals: {
      ...strong.signals,
      hitCount: 5,
      uniqueSources: 3,
      topScore: 30,
      dominantSourceShare: 0.4,
      askedCoverage: 1,
      rarityCoverage: 1,
    },
  };
  assert.equal((await answer(high)).confidence.label, "high");
  const agreeing = { ...high, wordEvidence: { hits: high.hits, signals: high.signals } };
  assert.equal((await answer(agreeing)).confidence.label, "high");
  const refused = {
    ...high,
    wordEvidence: { hits: weak.hits, signals: { ...weak.signals, rarityCoverage: 0.1 } },
  };
  assert.equal((await answer(refused)).abstained, true, "strong combined hits do not overrule");

  // The judge reads the best passages: its favourite moves up, and its verdict
  // decides whether to answer.
  const read: string[] = [];
  const judging = (scoreOf: (text: string) => number): PassageJudge => ({
    score: async (_question, passages) => {
      read.push(...passages);
      return passages.map(scoreOf);
    },
  });
  const judgedBy = (judge: PassageJudge, log?: (message: string) => void) =>
    new SemanticIndex(embedder, { judge, log });
  const favours = judging((text) => (text.includes("carries a key") ? 8 : -11));
  const judged = await hybridSearch(retriever, judgedBy(favours), {
    query: QUESTION,
    disableCache: true,
  });
  const place = (result: { hits: { path: string }[] }, file: string) =>
    result.hits.findIndex((item) => item.path === file);
  const against = await hybridSearch(retriever, judgedBy(judging(() => -11)), {
    query: QUESTION,
    disableCache: true,
  });
  assert.ok(place(judged, "kb/payments.md") < place(against, "kb/payments.md"));
  assert.ok((judged.answerLikelihood ?? 0) > (against.answerLikelihood ?? 1));
  assert.ok(read.some((text) => text.startsWith("Idempotency keys\n") && text.includes("retry")));
  assert.ok(!read.some((text) => text.includes("Superseded")), "archived notes are not read");
  const scopedRead: string[] = [];
  await hybridSearch(
    retriever,
    judgedBy({
      score: async (_question, passages) => {
        scopedRead.push(...passages);
        return passages.map(() => 0);
      },
    }),
    { query: QUESTION, allowedPaths: ["kb/bread.md", "kb/refunds.md"], disableCache: true },
  );
  assert.ok(scopedRead.length > 0);
  assert.ok(
    scopedRead.every((text) => /^(Sourdough loaf|Refund desk)\n/.test(text)),
    "the judge reads nothing outside the scope",
  );
  const withLikelihood = (answerLikelihood: number) => answer({ ...refused, answerLikelihood });
  const yes = await withLikelihood(0.95);
  assert.equal(yes.abstained, false, "the judge overrules the word rules");
  assert.equal(yes.confidence.label, "high");
  assert.equal((await withLikelihood(0.6)).confidence.label, "medium");
  const no = await answer({ ...high, answerLikelihood: 0.2 });
  assert.equal(no.abstained, true);
  assert.equal(no.confidence.label, "low");
  assert.match(no.answer, /do not seem to answer/);
  const unknownName = await answerGrounded(
    { question: "LumenKey sourdough loaf", strict: true },
    {
      search: async () => ({ ...high, answerLikelihood: 0.99 }) as any,
      listDocuments: async () => retriever.getDocuments(),
      containsTerm: () => false,
    },
  );
  assert.equal(unknownName.abstained, true, "a name no note contains still refuses");
  const team = await answerGrounded(
    { question: "customer opening parade schedule", strict: true, singleSource: true },
    {
      search: async () => ({ ...refused, answerLikelihood: 0.99 }) as any,
      listDocuments: async () => retriever.getDocuments(),
    },
  );
  assert.equal(team.gate.measured.answerLikelihood, undefined, "single-source keeps its own bar");

  // Both lists agreeing, a clear lead and rare words all make an answer likelier.
  const likelihood = async (scores: number[], evidence: object = {}, meaningRank = 0) =>
    (
      await judgeCandidates(
        { score: async () => scores },
        "q",
        [
          { path: "a", wordRank: 0, meaningRank, passages: ["a"] },
          { path: "b", wordRank: 1, meaningRank: 5, passages: ["b"] },
        ],
        { rarityCoverage: 0.8, askedWords: 4, ...evidence },
      )
    ).answerLikelihood;
  const usual = await likelihood([4, -2]);
  assert.ok((await likelihood([-9, -10])) < usual);
  assert.ok((await likelihood([4, 3.9])) < usual);
  assert.ok((await likelihood([4, -2], { rarityCoverage: 0.2 })) < usual);
  assert.ok((await likelihood([4, -2], {}, 9)) < usual);

  // A copy of the first note does not make the answer less likely.
  const text = "Dunst shows notifications sent by programs on the desktop";
  const withThird = async (passage: string) =>
    (
      await judgeCandidates(
        { score: async () => [4, 3.9, -8] },
        "q",
        [
          { path: "a", wordRank: 0, meaningRank: 0, passages: [`Dunst\n${text}`] },
          { path: "b", wordRank: 1, meaningRank: 1, passages: [`Digest\n${passage}`] },
          { path: "c", wordRank: 2, meaningRank: 2, passages: ["Other\nsomething else"] },
        ],
        { rarityCoverage: 0.6, askedWords: 2 },
      )
    ).answerLikelihood;
  assert.ok((await withThird(`${text}.`)) > (await withThird("Mako is another daemon")));

  // Copies of other notes do not push a note down, and versions that disagree are shown.
  const ranksWithCopies = (copies: number) =>
    judgeCandidates(
      { score: async (_question, passages) => passages.map((_, index) => (index ? -6 : 5)) },
      "q",
      [
        { path: "a", wordRank: 1 + copies, meaningRank: 1 + copies, passages: [`A\n${text}`] },
        ...Array.from({ length: 1 + copies }, (_, index) => ({
          path: `b${index}`,
          wordRank: index,
          meaningRank: index,
          passages: ["B\nlunch is served at noon in the canteen"],
        })),
      ],
      { rarityCoverage: 0.6, askedWords: 2 },
    );
  assert.equal(
    (await ranksWithCopies(4)).answerLikelihood,
    (await ranksWithCopies(0)).answerLikelihood,
  );
  const barrier = (minutes: number) =>
    `The parking garage barrier closes after ${minutes} minutes, so ring the desk if locked in`;
  const versions = async (old: number) =>
    judgeCandidates(
      { score: async () => [9, 9] },
      "q",
      [
        { path: "now", wordRank: 0, meaningRank: 0, passages: [`Parking\n${barrier(10)}`] },
        { path: "old", wordRank: 1, meaningRank: 1, passages: [`Parking\n${barrier(old)}`] },
      ],
      { rarityCoverage: 1, askedWords: 6 },
    );
  assert.equal((await versions(10)).disputed, false);
  assert.ok((await versions(10)).answerLikelihood > 0.95);
  assert.equal((await versions(45)).disputed, true);
  assert.ok((await versions(45)).answerLikelihood < 0.88, "not labelled high");
  // Other things that share a sentence, and list numbers, are not a conflict.
  const pair = async (one: string, two: string) =>
    (
      await judgeCandidates(
        { score: async () => [9, 9] },
        "q",
        [
          { path: "one", wordRank: 0, meaningRank: 0, passages: [one] },
          { path: "two", wordRank: 1, meaningRank: 1, passages: [two] },
        ],
        { rarityCoverage: 1, askedWords: 6 },
      )
    ).disputed;
  assert.equal(await pair(`Parking\n${barrier(10)}`, `Parking backup 2023\n${barrier(45)}`), true);
  assert.equal(await pair(`North garage\n${barrier(10)}`, `South garage\n${barrier(45)}`), false);
  assert.equal(
    await pair(`Parking\n${barrier(10)}\n\n4. Lunch`, `Parking\n${barrier(10)}\n\n5. Lunch`),
    false,
  );
  // The model's clear no is final, and only its clear yes can be labelled high.
  const opinion = (score: number) => likelihood([score, -11], { rarityCoverage: 1, askedWords: 9 });
  assert.ok((await opinion(-6)) < 0.5);
  assert.ok((await opinion(0)) < 0.88);
  assert.ok((await opinion(6)) > 0.88);

  // The verdict is about the first note: a better one below it does not count for it.
  const outvoted = await judgeCandidates(
    { score: async () => [-4, 5] },
    "q",
    [
      { path: "a", wordRank: 0, meaningRank: 0, passages: ["a"] },
      { path: "b", passages: ["b"] },
    ],
    { rarityCoverage: 0.8, askedWords: 4 },
  );
  assert.ok(outvoted.answerLikelihood < usual);
  await assert.rejects(
    judgeCandidates({ score: async () => [NaN] }, "q", [{ path: "a", passages: ["a"] }], {
      rarityCoverage: 1,
      askedWords: 1,
    }),
    /no usable scores/,
  );

  // The text quoted comes from the note the judge approved, not the best by words.
  const quoted = await answer({
    ...high,
    hits: [other, bread, ...strong.hits.slice(1)],
    answerLikelihood: 0.95,
  });
  assert.equal(quoted.citations[0].path, other.path);
  assert.ok(!quoted.answer.includes("Proof the dough") || quoted.answer.indexOf(other.path) >= 0);

  // The model knows English; other languages keep the word rules.
  for (const text of [
    "When is my flight?",
    "What was decided?",
    "sourdough loaf",
    "What does el Niño do to the crop?",
  ])
    assert.ok(readsAsEnglish(text), text);
  for (const text of [
    "Was ist Dunst?",
    "¿Cuándo es la reunión?",
    "Wie viele Räder sind im Lager?",
    "Кога е срещата",
  ])
    assert.ok(!readsAsEnglish(text), text);
  const spanish = await hybridSearch(retriever, judgedBy(favours), {
    query: "por que el cliente charged twice",
    disableCache: true,
  });
  assert.equal(spanish.answerLikelihood, undefined);

  // A judge that fails is reported once; search by meaning still works.
  const problems: string[] = [];
  const failing = judgedBy(
    {
      score: async () => {
        throw new Error("judge failed");
      },
    },
    (message) => problems.push(message),
  );
  for (let turn = 0; turn < 2; turn += 1) {
    const unjudged = await hybridSearch(retriever, failing, {
      query: QUESTION,
      disableCache: true,
    });
    assert.deepEqual(unjudged.hits, found.hits);
    assert.equal(unjudged.answerLikelihood, undefined);
  }
  assert.deepEqual(problems, ["judge failed"]);

  // A failing model leaves the word result untouched, and says so once.
  const logged: string[] = [];
  const log = (message: string) => logged.push(message);
  const broken = new SemanticIndex(
    {
      id: embedder.id,
      dimensions: embedder.dimensions,
      embedPassages: (texts) => embedder.embedPassages(texts),
      embedQuery: async () => {
        throw new Error("model failed");
      },
    },
    { log },
  );
  for (let turn = 0; turn < 2; turn += 1) {
    const fallback = await hybridSearch(retriever, broken, { query: QUESTION, disableCache: true });
    assert.deepEqual(fallback.hits, wordsOnly.hits);
    assert.equal(fallback.wordEvidence, undefined);
  }
  assert.deepEqual(logged, ["model failed"]);

  // Nothing embedded for this model yet: a small gap is closed on the way, even unstored.
  const empty = new SemanticIndex(new FakeEmbedder("fake:other"), { writable: false });
  assert.ok((await paths(empty, { query: QUESTION })).includes("kb/payments.md"));

  // A damaged vector file is derived data: it is replaced, and the notes embedded again.
  const damaged = path.join(root, "damaged.vectors.sqlite");
  await fs.writeFile(damaged, "not a database, just forty-two bytes of text");
  const repaired = new SemanticIndex(embedder, { vectorPath: damaged, log });
  assert.ok((await paths(repaired, { query: QUESTION })).includes("kb/payments.md"));
  await fs.writeFile(damaged, "not a database, just forty-two bytes of text");
  assert.ok(logged.some((line) => line.includes("damaged and start again")));
  const locked = new SemanticIndex(embedder, { vectorPath: damaged, writable: false, log });
  assert.ok((await paths(locked, { query: QUESTION })).length > 0, "falls back to words");
  assert.match(logged.at(-1) ?? "", /damaged/);

  // The vector file obeys the same path policy as the index: a planted link leads nowhere.
  const workspace = await loadWorkspaceContext({ repoRoot: root, scanRoots: ["kb"] });
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), "gke-outside-"));
  try {
    for (const target of ["existing.sqlite", "missing.sqlite"]) {
      const victim = path.join(outside, target);
      if (target.startsWith("existing")) new DatabaseSync(victim).close();
      const before = await fs.readdir(outside);
      const planted = path.join(root, ".cache", `planted-${target}`);
      await fs.mkdir(path.dirname(planted), { recursive: true });
      await fs.symlink(victim, planted);
      const guarded = new SemanticIndex(embedder, { workspace, vectorPath: planted, log });
      await assert.rejects(guarded.build(retriever));
      assert.ok((await paths(guarded, { query: QUESTION })).length > 0, "falls back to words");
      await assert.rejects(guarded.coverage(retriever));
      assert.deepEqual(await fs.readdir(outside), before, "nothing is created outside");
      if (target.startsWith("existing")) assert.equal((await fs.stat(victim)).size, 0);
    }
    for (const suffix of ["-wal", "-shm"]) {
      const file = path.join(root, ".cache", `side${suffix}.vectors.sqlite`);
      const seed = new DatabaseSync(file);
      seed.exec("PRAGMA journal_mode = WAL; CREATE TABLE seed (id INTEGER)");
      seed.close();
      const before = await fs.readdir(outside);
      await fs.symlink(path.join(outside, `side${suffix}`), `${file}${suffix}`);
      const guarded = new SemanticIndex(embedder, { workspace, vectorPath: file, log });
      await assert.rejects(guarded.build(retriever));
      assert.deepEqual(await fs.readdir(outside), before, `no link is followed for ${suffix}`);
    }
    const inside = path.join(root, ".cache", "inside.vectors.sqlite");
    const allowed = new SemanticIndex(embedder, { workspace, vectorPath: inside, log });
    assert.ok((await allowed.build(retriever)).embedded > 0);
  } finally {
    await fs.rm(outside, { recursive: true, force: true });
  }

  // An edit re-embeds only the changed note, and removed text is dropped.
  embedder.embedded = [];
  await fs.writeFile(path.join(root, "kb/bread.md"), "# Rye loaf\n\nA dense bread, baked cold.");
  const edited = await open(true);
  const again = await semantic.build(edited);
  assert.equal(again.embedded, 1);
  assert.equal(again.removed, 1);
  assert.equal(embedder.embedded.length, 1);
  assert.match(embedder.embedded[0], /Rye loaf/);

  // A large import is embedded a part per search, not skipped.
  for (let index = 0; index < 30; index += 1) {
    await fs.writeFile(
      path.join(root, `kb/import-${index}.md`),
      `# Import ${index}\n\nRow ${index}.`,
    );
  }
  const imported = await open(true);
  const partly = new SemanticIndex(embedder, { log, judge: favours });
  const partial = await hybridSearch(imported, partly, { query: QUESTION, disableCache: true });
  assert.equal(partial.answerLikelihood, undefined, "no verdict on a part of the notes");
  const after = await partly.coverage(imported);
  assert.equal(after.passages - after.embedded, 6);
  assert.match(logged.at(-1) ?? "", /semantic build/);

  // A note written after the build is found at once.
  await fs.writeFile(
    path.join(root, "kb/new.md"),
    "# Refund steps\n\nIf charged by a retry, undo it.",
  );
  const withNew = await open(true);
  const fresh = await hybridSearch(withNew, semantic, { query: QUESTION, disableCache: true });
  assert.ok(fresh.hits.some((item) => item.path === "kb/new.md"));

  // The two best notes by words keep their places, whatever meaning says.
  const mixed = { query: "customer desk charged twice", limit: 5 };
  const leadByWords = [
    ...new Set(withNew.search({ ...mixed, disableCache: true }).hits.map((item) => item.path)),
  ].slice(0, 2);
  assert.deepEqual((await paths(semantic, mixed)).slice(0, 2), leadByWords);

  // Through the service: used on sqlite, ignored on bm25, off when absent.
  const service = createGroundingApplicationService({
    repoRoot: root,
    scanRoots: ["kb"],
    cachePath,
    semantic: async () => semantic,
  });
  const viaService = await service.search({ query: QUESTION, backend: "sqlite" });
  assert.ok(viaService.hits.some((item) => item.path === "kb/payments.md"));
  const scoped = await service.answer(
    { question: QUESTION, strict: true },
    { allowedPaths: ["kb/bread.md"] },
  );
  assert.ok(scoped.evidence.every((item) => item.path === "kb/bread.md"));

  delete process.env.GKE_SEMANTIC;
  assert.equal(
    semanticFromEnv({ workspace, log: () => {} }),
    undefined,
    "off unless GKE_SEMANTIC is set",
  );
  assert.equal(vectorPathFor("/x/index.sqlite"), "/x/index.vectors.sqlite");
  console.log("Semantic search tests passed.");
} finally {
  await fs.rm(root, { recursive: true, force: true });
}
