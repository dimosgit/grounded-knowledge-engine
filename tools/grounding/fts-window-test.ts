#!/usr/bin/env node
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { generateCorpus } from "./bench/generate-corpus.js";
import { buildFtsQuery, compoundTerms, getSqliteKbRetriever, runFtsQuery } from "./sqlite-index.js";

/**
 * Ranking over the FTS and filter indexes, then reading only the window's
 * rows, must return exactly what the original query returned: joining every
 * matched chunk row before ORDER BY rank LIMIT (index version 6 and earlier).
 */
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BROAD_MATCH_RANK_FACTOR = 0.7;
const RELATED_WORDS_SHARE = 0.5;

interface Filters {
  track: string;
  module: string;
  includeArchive: boolean;
  allowedPaths: string[] | null;
}

function referenceRows(
  db: DatabaseSync,
  exact: string,
  broad: string,
  filters: Filters,
  windowSize: number,
): Array<Record<string, unknown>> {
  const match = (expression: string) => {
    const where: string[] = [];
    const params: string[] = [expression];
    if (!filters.includeArchive) where.push("c.is_archive = 0");
    if (filters.track) {
      where.push("c.track = ?");
      params.push(filters.track);
    }
    if (filters.module) {
      where.push("c.module = ?");
      params.push(filters.module);
    }
    if (filters.allowedPaths !== null) {
      where.push("c.path IN (SELECT value FROM json_each(?))");
      params.push(JSON.stringify(filters.allowedPaths));
    }
    return db
      .prepare(
        `SELECT c.id, c.path, c.title, c.source_kind AS sourceKind, c.module, c.track,
           c.start_line AS startLine, c.end_line AS endLine, c.text,
           c.token_count AS tokenCount, c.is_archive AS isArchive, bm25(fts_chunks, 1, 5, 1) AS rank
         FROM fts_chunks JOIN chunks c ON c.id = fts_chunks.rowid
         WHERE fts_chunks MATCH ? ${where.length ? `AND ${where.join(" AND ")}` : ""}
         ORDER BY rank LIMIT ${Math.max(1, Math.min(500, windowSize))}`,
      )
      .all(...params) as Array<Record<string, unknown>>;
  };
  const rows = exact ? [...match(exact)] : [];
  if (broad) {
    const found = new Map(rows.map((row) => [row.id, row]));
    for (const row of match(broad)) {
      const both = found.get(row.id);
      if (both) {
        both.rank = Number(both.rank || 0) + Number(row.rank || 0) * RELATED_WORDS_SHARE;
        continue;
      }
      rows.push({ ...row, rank: Number(row.rank || 0) * BROAD_MATCH_RANK_FACTOR });
    }
  }
  return rows;
}

const normalize = (rows: Array<Record<string, unknown>>) =>
  rows.map((row) => ({ ...row, id: Number(row.id) }));

async function checkCorpus(
  label: string,
  repoRoot: string,
  queries: string[],
  expectArchived: boolean,
): Promise<number> {
  const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), "gke-fts-window-"));
  try {
    const cachePath = path.join(cacheDir, "kb-retriever.sqlite");
    await getSqliteKbRetriever({ repoRoot, scanRoots: ["kb"], cachePath, forceRefresh: true });
    const db = new DatabaseSync(cachePath, { readOnly: true });
    try {
      const archived = Number(
        db.prepare("SELECT value FROM metadata WHERE key = 'archived_chunks'").get()?.value,
      );
      assert.equal(archived > 0, expectArchived, `${label}: archived chunks recorded`);
      const sample = db
        .prepare("SELECT path, track, module FROM chunks WHERE module != '' LIMIT 1")
        .get() as { path: string; track: string; module: string } | undefined;
      const somePaths = (
        db.prepare("SELECT DISTINCT path FROM chunks ORDER BY path LIMIT 40").all() as Array<{
          path: string;
        }>
      ).map((row) => row.path);
      const filterSets: Filters[] = [
        { track: "", module: "", includeArchive: false, allowedPaths: null },
        { track: "", module: "", includeArchive: true, allowedPaths: null },
        { track: "", module: "", includeArchive: false, allowedPaths: somePaths },
        { track: "", module: "", includeArchive: false, allowedPaths: [] },
      ];
      if (sample) {
        filterSets.push(
          { track: sample.track, module: "", includeArchive: false, allowedPaths: null },
          { track: "", module: sample.module, includeArchive: true, allowedPaths: null },
        );
      }

      let compared = 0;
      for (const query of queries) {
        const tokens = query
          .toLowerCase()
          .split(/[^a-z0-9_]+/)
          .filter((token) => token.length >= 2);
        const { exact, broad } = buildFtsQuery(tokens, compoundTerms(db, tokens));
        if (!exact && !broad) continue;
        for (const filters of filterSets) {
          for (const windowSize of [90, 500]) {
            const expected = referenceRows(db, exact, broad, filters, windowSize);
            if (!expected.length) continue; // the unchanged substring fallback runs instead
            const actual = runFtsQuery(db, {
              ...filters,
              ftsQuery: exact,
              broadFtsQuery: broad,
              query,
              mode: "generic",
              windowSize,
              hasArchivedChunks: archived > 0,
            });
            assert.deepEqual(
              normalize(actual as unknown as Array<Record<string, unknown>>),
              normalize(expected),
              `${label}: "${query}" ${JSON.stringify({ ...filters, allowedPaths: filters.allowedPaths?.length ?? null })} window ${windowSize}`,
            );
            compared += 1;
          }
        }
      }
      return compared;
    } finally {
      db.close();
    }
  } finally {
    await fs.rm(cacheDir, { recursive: true, force: true });
  }
}

const root = await fs.mkdtemp(path.join(os.tmpdir(), "gke-fts-window-corpus-"));
try {
  // Workspace fixtures: tracks, modules, archive, terms and topics.
  const fixtureRoot = path.join(__dirname, "eval", "workspace-fixtures");
  const { cases } = JSON.parse(
    await fs.readFile(path.join(__dirname, "eval", "workspace-shapes.json"), "utf8"),
  ) as { cases: Array<{ query: string }> };
  const fixtureCompared = await checkCorpus(
    "fixtures",
    fixtureRoot,
    cases.map((item) => item.query),
    true,
  );

  // Synthetic corpus: many ties and common words. Checked first with no
  // archived notes (the archive filter is skipped), then with a slice archived.
  const corpus = path.join(root, "synthetic");
  await generateCorpus({ out: corpus, chunks: 3_000, seed: 11 });
  const workload = JSON.parse(await fs.readFile(path.join(corpus, "queries.json"), "utf8"));
  const unarchivedCompared = await checkCorpus("unarchived", corpus, workload.slice(0, 60), false);
  const notes = path.join(corpus, "kb", "notes", "s0000");
  await fs.mkdir(path.join(corpus, "kb", "archive"), { recursive: true });
  for (const name of (await fs.readdir(notes)).slice(0, 25)) {
    await fs.rename(path.join(notes, name), path.join(corpus, "kb", "archive", name));
  }
  const syntheticCompared = await checkCorpus("synthetic", corpus, workload.slice(0, 120), true);

  assert.ok(fixtureCompared >= 60, `fixture comparisons ${fixtureCompared}`);
  assert.ok(syntheticCompared >= 400, `synthetic comparisons ${syntheticCompared}`);
  assert.ok(unarchivedCompared >= 200, `unarchived comparisons ${unarchivedCompared}`);
  console.log(
    `fts-window-test passed (${fixtureCompared + syntheticCompared + unarchivedCompared} result windows identical)`,
  );
} finally {
  await fs.rm(root, { recursive: true, force: true });
}
