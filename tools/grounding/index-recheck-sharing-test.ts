#!/usr/bin/env node
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { getSqliteKbRetriever } from "./sqlite-index.js";
import type { KbRetriever, RetrieverOptions } from "./types.js";

/**
 * Once the index TTL expires, many calls can arrive before the first re-check
 * finishes. They must share that one re-check instead of each walking and
 * hashing the files: N parallel walks under a burst of N calls made every one
 * of them slow.
 *
 * A re-check walks the scan root, so the test counts `readdir` calls on it.
 * The walk reads directories through the shared `node:fs/promises` object,
 * which lets the test wrap `readdir` without a hook in the engine.
 */
const CONCURRENT_CALLS = 32;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
// The engine resolves the repository root through realpath, and on macOS the
// temp folder is a symlink, so count walks against the real path.
const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "gke-index-recheck-")));
const kbRoot = path.join(root, "kb");
const originalReaddir = fs.readdir;
let scanRootWalks = 0;
let failNextWalk = false;

const mutableFs = fs as unknown as { readdir: (...args: unknown[]) => Promise<unknown> };
mutableFs.readdir = async (...args: unknown[]) => {
  if (path.resolve(String(args[0])) === kbRoot) {
    scanRootWalks += 1;
    // Keep the walk in flight for a moment, as on a real disk, so every
    // concurrent call arrives while it is still running.
    await pause(20);
    if (failNextWalk) {
      failNextWalk = false;
      throw new Error("simulated walk failure");
    }
  }
  return (originalReaddir as (...a: unknown[]) => Promise<unknown>)(...args);
};

try {
  const note = path.join(kbRoot, "topics", "carrier-batches.md");
  await fs.mkdir(path.dirname(note), { recursive: true });
  await fs.writeFile(note, "# Carrier batches\n\nA carrier batch groups parcels for one window.\n");

  const options: RetrieverOptions = {
    repoRoot: root,
    scanRoots: ["kb"],
    cachePath: path.join(root, ".cache", "kb-retriever.sqlite"),
    cacheTtlMs: 1000,
  };
  const open = (extra: Partial<RetrieverOptions> = {}): Promise<KbRetriever> =>
    getSqliteKbRetriever({ ...options, ...extra });
  const burst = () => Promise.all(Array.from({ length: CONCURRENT_CALLS }, () => open()));

  const first = await open({ forceRefresh: true });

  // Unchanged files: one shared walk, and everyone keeps the open index.
  await pause(1100);
  scanRootWalks = 0;
  const unchanged = await burst();
  assert.equal(scanRootWalks, 1, `${CONCURRENT_CALLS} calls after expiry share one re-check`);
  for (const retriever of unchanged) {
    assert.equal(retriever, first, "unchanged files keep the open index for every caller");
  }

  // Within the TTL nothing is walked at all.
  scanRootWalks = 0;
  await burst();
  assert.equal(scanRootWalks, 0, "calls within the TTL walk nothing");

  // An outside edit: still one walk, and every caller gets the same new index.
  await fs.appendFile(note, "\nEvery batch carries a quillwort seal.\n");
  await pause(1100);
  scanRootWalks = 0;
  const edited = await burst();
  assert.equal(scanRootWalks, 1, "an edit after expiry is picked up by one shared re-check");
  assert.notEqual(edited[0], first, "the edit replaces the index");
  for (const retriever of edited) {
    assert.equal(retriever, edited[0], "every caller gets the same rebuilt index");
  }
  const hits = edited[0].search({ query: "quillwort seal", limit: 3, disableCache: true }).hits;
  assert.equal(hits[0]?.path, "kb/topics/carrier-batches.md", "the edit is searchable");

  // A failed re-check fails everyone who waited on it, then is not reused.
  await pause(1100);
  scanRootWalks = 0;
  failNextWalk = true;
  const failed = await Promise.allSettled(Array.from({ length: CONCURRENT_CALLS }, () => open()));
  assert.equal(scanRootWalks, 1, "the failing re-check also ran once");
  assert.ok(
    failed.every((result) => result.status === "rejected"),
    "every caller waiting on a failed re-check sees the failure",
  );
  scanRootWalks = 0;
  const recovered = await open();
  assert.equal(scanRootWalks, 1, "the next call starts a fresh re-check");
  assert.equal(recovered, edited[0], "and recovers the open index");

  // A forced refresh never joins a shared re-check.
  await pause(1100);
  scanRootWalks = 0;
  await Promise.all([open(), open({ forceRefresh: true })]);
  assert.equal(scanRootWalks, 2, "a forced refresh runs its own re-check");

  console.log("index-recheck-sharing-test passed");
} finally {
  mutableFs.readdir = originalReaddir as unknown as typeof mutableFs.readdir;
  await fs.rm(root, { recursive: true, force: true });
}
