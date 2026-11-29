#!/usr/bin/env node
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { answerGrounded } from "./answer-service.js";
import { getKbRetriever } from "./retriever.js";
import { getSqliteKbRetriever } from "./sqlite-index.js";
import type { KbRetriever, SearchResult } from "./types.js";

/**
 * Both backends report the same matched words and the same score units:
 * a word counts as matched only when the note's text holds it or a related
 * word under the shared rules (not its path, its tags, or any longer word
 * that merely starts with it), and evidence signals are in BM25 units.
 */
const root = await fs.mkdtemp(path.join(os.tmpdir(), "gke-match-parity-"));
const write = async (rel: string, lines: string[]) => {
  await fs.mkdir(path.dirname(path.join(root, rel)), { recursive: true });
  await fs.writeFile(path.join(root, rel), `${lines.join("\n")}\n`);
};

try {
  await write("kb/calls/zebra-quote-review.md", [
    "---",
    "title: Zebra quote review",
    "tags: [quotes]",
    "---",
    "",
    "# Zebra quote review",
    "",
    "- In the zebra project, quotes above 50,000 EUR are approved by the sales lead.",
    "- Smaller quotes need no second approver.",
  ]);
  await write("kb/projects/onboarding-pilot.md", [
    "---",
    "title: Onboarding pilot",
    "tags:",
    "  - project",
    "---",
    "",
    "# Onboarding pilot",
    "",
    "Goal: every newcomer gets an answer from a colleague's note in the first week.",
    "- Up to eight people take part; big questions go to the weekly call.",
  ]);
  await write("kb/topics/codenames.md", [
    "# Codenames",
    "",
    "The zebranmulbua codename covers the warehouse rollout.",
    "The portfolio review happens every month.",
  ]);
  await write("kb/topics/network.md", [
    "# Network",
    "",
    "The service listens on port 8080 behind the portal.",
  ]);
  await write("kb/topics/grouping.md", [
    "# Grouping",
    "",
    "Categories group the parcels, and the relational model links them to planned routes.",
  ]);
  await write("kb/topics/portal.md", ["# Portal", "", "The customer portal opens at nine."]);

  const results: Record<string, { zebra: SearchResult; port: SearchResult }> = {};
  const cited: Record<string, string[]> = {};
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
    const retriever: KbRetriever =
      backend === "sqlite" ? await getSqliteKbRetriever(options) : await getKbRetriever(options);
    const zebra = await retriever.search({
      query: "Who approves big quotes in the zebra project?",
      limit: 12,
    });
    const port = await retriever.search({ query: "port", limit: 12 });
    results[backend] = { zebra, port };

    const tokensOf = (result: SearchResult, rel: string) =>
      result.hits.filter((hit) => hit.path === rel).flatMap((hit) => hit.matchedTokens);

    assert.equal(zebra.hits[0]?.path, "kb/calls/zebra-quote-review.md", `${backend}: answer first`);
    assert.ok(
      !tokensOf(zebra, "kb/projects/onboarding-pilot.md").includes("project"),
      `${backend}: a tag or path word is not a matched word`,
    );
    assert.ok(
      !tokensOf(zebra, "kb/topics/codenames.md").includes("zebra"),
      `${backend}: "zebranmulbua" is not the word "zebra"`,
    );
    assert.ok(
      !tokensOf(port, "kb/topics/codenames.md").includes("port"),
      `${backend}: "portfolio" is not the word "port"`,
    );
    assert.ok(tokensOf(port, "kb/topics/network.md").includes("port"), `${backend}: port itself`);
    assert.ok(
      tokensOf(port, "kb/topics/portal.md").includes("port"),
      `${backend}: "portal" is in the word family of "port"`,
    );
    const family = await retriever.search({ query: "category relate plan", limit: 12 });
    assert.deepEqual(
      [...tokensOf(family, "kb/topics/grouping.md")].sort(),
      ["category", "plan", "relate"],
      `${backend}: stems that change their ending still find the family`,
    );
    assert.equal(
      (zebra.signals as { backend?: string }).backend,
      backend,
      `${backend}: signals name the backend`,
    );

    const answer = await answerGrounded(
      { question: "Who approves big quotes in the zebra project?" },
      {
        search: async (args: Parameters<typeof retriever.search>[0]) =>
          retriever.search({ ...args, disableCache: true }),
        listDocuments: async () => retriever.getDocuments(),
        now: () => 0,
      },
    );
    cited[backend] = (answer.citations || []).map((citation: { path: string }) => citation.path);
  }

  // SQLite cites nothing the BM25 backend leaves out.
  for (const rel of cited.sqlite ?? []) {
    assert.ok(
      cited.bm25?.includes(rel),
      `sqlite cites ${rel}; bm25 cites ${cited.bm25?.join(", ")}`,
    );
  }

  // Signals are in the same units on both backends.
  for (const key of ["zebra", "port"] as const) {
    const bm25 = results.bm25![key].signals.topScore;
    const sqlite = results.sqlite![key].signals.topScore;
    assert.ok(bm25 > 0 && sqlite > 0, `${key}: both score`);
    const ratio = sqlite / bm25;
    assert.ok(ratio > 0.2 && ratio < 5, `${key}: topScore ${sqlite} (sqlite) vs ${bm25} (bm25)`);
  }
  console.log("match-parity-test passed");
} finally {
  await fs.rm(root, { recursive: true, force: true });
}
