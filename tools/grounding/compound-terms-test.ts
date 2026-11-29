import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { compoundTerms, getSqliteKbRetriever } from "./sqlite-index.js";
import { wordStem } from "./word-match.js";

/**
 * The trigram compound lookup must return exactly what the original full
 * vocabulary scan returned, for every word in the index.
 */
function referenceCompoundTerms(db: DatabaseSync, tokens: string[]): string[] {
  const parts = [
    ...new Set(
      tokens
        .filter((token) => token.length >= 6 && /^[a-z0-9_]+$/.test(token))
        .map((token) => {
          const stem = wordStem(token);
          return stem.length >= 6 ? stem : token;
        }),
    ),
  ].slice(0, 8);
  if (!parts.length) return [];
  db.exec(
    "CREATE VIRTUAL TABLE IF NOT EXISTS temp.fts_vocab USING fts5vocab(main, fts_chunks, row);",
  );
  const lookup = db.prepare(
    "SELECT term FROM temp.fts_vocab WHERE instr(term, ?) > 1 AND length(term) > ? ORDER BY length(term), term LIMIT 10",
  );
  const out = new Set<string>();
  for (const part of parts) {
    for (const row of lookup.all(part, part.length + 2) as Array<{ term: string }>) {
      if (/^[a-z0-9_]+$/.test(row.term)) out.add(row.term);
    }
  }
  return [...out];
}

const root = await fs.mkdtemp(path.join(os.tmpdir(), "gke-compound-"));
try {
  await fs.mkdir(path.join(root, "kb", "topics"), { recursive: true });
  const notes: Record<string, string> = {
    "approvals.md":
      "# Approvals\n\nPreapproval and reapprovals follow the approvalworkflow.\nAn approver approves every approval.\n",
    "warehouse.md":
      "# Warehouse\n\nThe crosswarehouse transfer and the warehousemanagement module share one warehouse.\n",
    "short.md": "# Short\n\nTiny words only: a an the to of.\n",
  };
  for (const [name, text] of Object.entries(notes)) {
    await fs.writeFile(path.join(root, "kb", "topics", name), text);
  }
  const cachePath = path.join(root, ".cache", "kb-retriever.sqlite");
  const retriever = await getSqliteKbRetriever({
    repoRoot: root,
    scanRoots: ["kb"],
    cachePath,
    forceRefresh: true,
  });
  assert.ok(retriever.getStats().chunks > 0, "index has chunks");

  const db = new DatabaseSync(cachePath, { readOnly: true });
  try {
    db.exec(
      "CREATE VIRTUAL TABLE IF NOT EXISTS temp.fts_vocab USING fts5vocab(main, fts_chunks, row);",
    );
    const vocabulary = (
      db.prepare("SELECT term FROM temp.fts_vocab").all() as Array<{ term: string }>
    ).map((row) => row.term);
    const probes = new Set<string>(["approve", "approval", "warehouse", "transfer", "a", ""]);
    for (const term of vocabulary) {
      probes.add(term);
      for (let length = 6; length < term.length; length += 1) probes.add(term.slice(0, length));
    }

    let nonEmpty = 0;
    for (const probe of probes) {
      const expected = referenceCompoundTerms(db, [probe]);
      assert.deepEqual(compoundTerms(db, [probe]), expected, `compound terms for "${probe}"`);
      if (expected.length) nonEmpty += 1;
    }
    const all = [...probes];
    assert.deepEqual(compoundTerms(db, all), referenceCompoundTerms(db, all), "multi-token query");
    assert.ok(nonEmpty >= 3, `expected several probes with compounds, got ${nonEmpty}`);
    assert.deepEqual(compoundTerms(db, ["approve"]), ["preapproval", "reapprovals"]);
  } finally {
    db.close();
  }
  console.log("compound-terms-test passed");
} finally {
  await fs.rm(root, { recursive: true, force: true });
}

// Expansion words join only the broad query, never the main one: FTS5 cannot
// weight one term, so in the main query they would count as full query words.
{
  const { buildFtsQuery } = await import("./sqlite-index.js");
  const { exact, broad } = buildFtsQuery(["mcp", "tools"], [], ["context", "protocol", "tools"]);
  assert.equal(exact, '"mcp" OR "tools"');
  assert.ok(broad.includes('"context"') && broad.includes('"protocol"'), broad);
  assert.ok(!exact.includes("context"), exact);
  console.log("expansion-terms check passed");
}
