#!/usr/bin/env node
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { answerGrounded, extractNamedTerms } from "./answer-service.js";
import { getKbRetriever } from "./retriever.js";
import { getSqliteKbRetriever } from "./sqlite-index.js";

/**
 * Strict answers decline when the question names a term (a code, a mixed-case
 * name) that no local note contains, instead of answering from notes that only
 * share the question's ordinary words.
 */
assert.deepEqual(extractNamedTerms("What is the limit for Nacre-Delta in TKT-4821?"), [
  "Nacre-Delta",
  "TKT-4821",
]);
assert.deepEqual(extractNamedTerms("define LumenKey and ACME for S/4HANA"), [
  "LumenKey",
  "ACME",
  "S/4HANA",
]);
assert.deepEqual(extractNamedTerms("How does Paris plan follow-up in 2026 or 3.5?"), []);
assert.deepEqual(extractNamedTerms(""), []);

const root = await fs.mkdtemp(path.join(os.tmpdir(), "gke-named-term-"));
try {
  await fs.mkdir(path.join(root, "kb", "topics"), { recursive: true });
  await fs.writeFile(
    path.join(root, "kb", "topics", "release-limits.md"),
    [
      "# Release limits",
      "",
      "The LumenKey release limit for each carrier batch is 40 parcels.",
      "Every carrier batch above the release limit waits for a manual check.",
      "The release limit protects the carrier batch from partial dispatch.",
      "",
    ].join("\n"),
  );
  await fs.writeFile(
    path.join(root, "kb", "topics", "carrier-batches.md"),
    [
      "# Carrier batches",
      "",
      "A carrier batch groups parcels for one release window.",
      "The release window and the batch limit are set per carrier.",
      "",
    ].join("\n"),
  );
  await fs.writeFile(
    path.join(root, "kb", "topics", "release-checks.md"),
    [
      "# Release checks",
      "",
      "A manual release check reviews each carrier batch limit before dispatch.",
      "The check records the release limit and the carrier batch size.",
      "",
    ].join("\n"),
  );

  for (const backend of ["bm25", "sqlite"] as const) {
    const options = {
      repoRoot: root,
      scanRoots: ["kb"],
      cachePath: path.join(
        root,
        ".cache",
        backend === "sqlite" ? "kb-retriever.sqlite" : "kb-retriever-index.json",
      ),
      forceRefresh: true,
    };
    const retriever =
      backend === "sqlite" ? await getSqliteKbRetriever(options) : await getKbRetriever(options);
    assert.ok(retriever.containsTerm, `${backend} checks named terms`);
    assert.equal(retriever.containsTerm!("LumenKey"), true, `${backend}: LumenKey present`);
    assert.equal(retriever.containsTerm!("Nacre-Delta"), false, `${backend}: Nacre-Delta absent`);
    assert.equal(retriever.containsTerm!("-"), true, `${backend}: nothing to check`);

    const dependencies = {
      search: async (args: Parameters<typeof retriever.search>[0]) =>
        retriever.search({ ...args, disableCache: true }),
      listDocuments: async () => retriever.getDocuments(),
      now: () => 0,
    };
    const question = "What is the release limit for a carrier batch in Nacre-Delta?";
    const withoutGate = await answerGrounded({ question, strict: true }, dependencies);
    const withGate = await answerGrounded(
      { question, strict: true },
      { ...dependencies, containsTerm: (text: string) => retriever.containsTerm!(text) },
    );
    assert.equal(withoutGate.abstained, false, `${backend}: ordinary words alone pass the gate`);
    assert.equal(withGate.abstained, true, `${backend}: missing named term declines`);
    assert.ok(
      withGate.gate.reasons.some((reason) => reason.includes('"Nacre-Delta"')),
      `${backend}: reason names the term`,
    );
    assert.equal(withGate.confidence.label, "low");

    const present = "What is the LumenKey release limit for a carrier batch?";
    const presentWithout = await answerGrounded({ question: present, strict: true }, dependencies);
    const presentWith = await answerGrounded(
      { question: present, strict: true },
      { ...dependencies, containsTerm: (text: string) => retriever.containsTerm!(text) },
    );
    assert.deepEqual(
      { ...presentWith, timings: null, search: null },
      { ...presentWithout, timings: null, search: null },
      `${backend}: a present named term changes nothing`,
    );

    const lenient = await answerGrounded(
      { question, strict: false },
      { ...dependencies, containsTerm: () => false },
    );
    assert.equal(lenient.abstained, false, `${backend}: non-strict answers are unchanged`);
  }
  console.log("named-term-gate-test passed");
} finally {
  await fs.rm(root, { recursive: true, force: true });
}
