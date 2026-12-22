#!/usr/bin/env node
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { answerGrounded } from "../answer-service.js";
import { createGroundingApplicationService } from "../grounding-application-service.js";
import { getSqliteKbRetriever } from "../sqlite-index.js";
import type { SearchArgs } from "../types.js";
import { semanticFromEnv } from "./host.js";
import { hybridSearch } from "./hybrid-search.js";
import type { TextEmbedder } from "./models.js";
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
  const partly = new SemanticIndex(embedder, { log });
  await hybridSearch(imported, partly, { query: QUESTION, disableCache: true });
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
    semanticFromEnv({ writable: true, log: () => {} }),
    undefined,
    "off unless GKE_SEMANTIC is set",
  );
  assert.equal(vectorPathFor("/x/index.sqlite"), "/x/index.vectors.sqlite");
  console.log("Semantic search tests passed.");
} finally {
  await fs.rm(root, { recursive: true, force: true });
}
