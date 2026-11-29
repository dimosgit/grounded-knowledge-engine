#!/usr/bin/env node
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { getKbRetriever } from "./retriever.js";
import { getSqliteKbRetriever } from "./sqlite-index.js";
import type { KbRetriever, RetrieverOptions } from "./types.js";

/**
 * When the index TTL expires the files are walked and hashed again. Unchanged
 * files keep the open index (no cache-file read, no reopen, query cache kept);
 * an outside edit still shows on the first call after expiry.
 */
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const root = await fs.mkdtemp(path.join(os.tmpdir(), "gke-index-reuse-"));
try {
  const note = path.join(root, "kb", "topics", "carrier-batches.md");
  await fs.mkdir(path.dirname(note), { recursive: true });
  await fs.writeFile(note, "# Carrier batches\n\nA carrier batch groups parcels for one window.\n");

  for (const backend of ["bm25", "sqlite"] as const) {
    const cachePath = path.join(
      root,
      ".cache",
      backend === "sqlite" ? "kb-retriever.sqlite" : "kb-retriever-index.json",
    );
    const options: RetrieverOptions = {
      repoRoot: root,
      scanRoots: ["kb"],
      cachePath,
      cacheTtlMs: 1000,
    };
    const open = (extra: Partial<RetrieverOptions> = {}): Promise<KbRetriever> =>
      backend === "sqlite"
        ? getSqliteKbRetriever({ ...options, ...extra })
        : getKbRetriever({ ...options, ...extra });

    const first = await open({ forceRefresh: true });
    await pause(1100);
    if (backend === "bm25") {
      // Proves the open index is kept: the cache file is not needed to reuse it.
      await fs.rm(cachePath, { force: true });
    }
    const second = await open();
    assert.equal(second, first, `${backend}: unchanged files keep the open index`);

    await fs.appendFile(note, "\nEvery batch carries a quillwort seal.\n");
    await pause(1100);
    const third = await open();
    assert.notEqual(third, first, `${backend}: an outside edit replaces the index`);
    const hits = third.search({ query: "quillwort seal", limit: 3, disableCache: true }).hits;
    assert.equal(hits[0]?.path, "kb/topics/carrier-batches.md", `${backend}: edit is searchable`);

    const fourth = await open();
    assert.equal(fourth, third, `${backend}: within the TTL the index is reused`);
    await fs.writeFile(
      note,
      "# Carrier batches\n\nA carrier batch groups parcels for one window.\n",
    );
  }
  console.log("index-reuse-test passed");
} finally {
  await fs.rm(root, { recursive: true, force: true });
}
