#!/usr/bin/env node
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { answerGrounded } from "./answer-service.js";
import { getSqliteKbRetriever } from "./sqlite-index.js";
import type { IndexedDocument } from "./types.js";

/**
 * Answers built from path-scoped document reads must equal answers built from
 * the full document list, and the scoped read must equal a filtered full read.
 */
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fixtureRoot = path.join(__dirname, "eval", "workspace-fixtures");
const caseFile = path.join(__dirname, "eval", "workspace-shapes.json");

/** Drop wall-clock fields; everything else must match exactly. */
function stable(result: Awaited<ReturnType<typeof answerGrounded>>): unknown {
  const { timings: _timings, search, ...rest } = result;
  return { ...rest, search: { ...search, metrics: null } };
}

const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), "gke-answer-paths-"));
try {
  const retriever = await getSqliteKbRetriever({
    repoRoot: fixtureRoot,
    scanRoots: ["kb"],
    cachePath: path.join(cacheDir, "kb-retriever.sqlite"),
    forceRefresh: true,
  });
  assert.ok(retriever.getDocumentsByPath, "sqlite backend reads documents by path");
  const all = retriever.getDocuments();
  assert.ok(all.length > 5, "fixture has documents");

  const byPath = (paths: string[]) => retriever.getDocumentsByPath!(paths);
  const filtered = (paths: string[]) => all.filter((doc) => paths.includes(doc.relPath));
  const allPaths = all.map((doc) => doc.relPath);
  assert.deepEqual(byPath([]), []);
  assert.deepEqual(byPath(["kb/missing.md"]), []);
  assert.deepEqual(byPath(allPaths), all);
  const reversed = [...allPaths].reverse().slice(0, 4);
  assert.deepEqual(byPath([...reversed, reversed[0]]), filtered(reversed), "path order, no dupes");

  const { cases } = JSON.parse(await fs.readFile(caseFile, "utf8")) as {
    cases: Array<{ query: string; mode?: string; track?: string; module?: string }>;
  };
  const search = async (args: Parameters<typeof retriever.search>[0]) =>
    retriever.search({ ...args, disableCache: true, debug: false });
  const requested: Array<readonly string[] | undefined> = [];
  let compared = 0;
  for (const testCase of cases) {
    for (const responseMode of ["auto", "fast", "curate"]) {
      const input = {
        question: testCase.query,
        strict: true,
        responseMode,
        mode: testCase.mode,
        track: testCase.track,
        module: testCase.module,
      };
      const full = await answerGrounded(input, {
        search,
        listDocuments: async () => all,
        now: () => 0,
      });
      const scoped = await answerGrounded(input, {
        search,
        listDocuments: async (paths?: readonly string[]): Promise<IndexedDocument[]> => {
          requested.push(paths);
          return paths ? byPath([...paths]) : all;
        },
        now: () => 0,
      });
      assert.deepEqual(
        stable(scoped),
        stable(full),
        `same answer for "${testCase.query}" (${responseMode})`,
      );
      compared += 1;
    }
  }
  assert.ok(compared >= 30, `compared ${compared} answers`);
  assert.ok(
    requested.some((paths) => paths && paths.length > 0 && paths.length < all.length),
    "direct answers read only the cited documents",
  );
  console.log(`answer-document-paths-test passed (${compared} answers)`);
} finally {
  await fs.rm(cacheDir, { recursive: true, force: true });
}
