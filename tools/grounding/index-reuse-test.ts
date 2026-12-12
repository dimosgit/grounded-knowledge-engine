#!/usr/bin/env node
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { spawnKbServer } from "../kb-mcp-server/mcp-client.js";
import { loadDocumentSnapshot } from "./document-core.js";
import os from "node:os";
import path from "node:path";
import { getKbRetriever } from "./retriever.js";
import { getSqliteKbRetriever } from "./sqlite-index.js";
import type { KbRetriever, RetrieverOptions } from "./types.js";

/**
 * When the index TTL expires the files are walked and hashed again. Unchanged
 * files keep the open index and query cache if the database still matches.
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
  await testSeparateScopes();
  await testAtomicRebuild();
  console.log("index-reuse-test passed");
} finally {
  await fs.rm(root, { recursive: true, force: true });
}

async function testSeparateScopes() {
  const query = "carrier batches";
  for (const scope of ["alpha", "beta"]) {
    await fs.mkdir(path.join(root, scope));
    await fs.writeFile(
      path.join(root, scope, "note.md"),
      `# Carrier batches\n\nCarrier batches require the ${scope}marker seal before dispatch.\n`,
    );
  }

  for (const order of [
    ["alpha", "beta"],
    ["beta", "alpha"],
    ["alpha", "alpha"], // Two writers legitimately share one scoped index.
  ]) {
    const servers = order.map((scope) => ({
      scope,
      ...spawnKbServer({
        KB_MCP_REPO_ROOT: root,
        KB_MCP_SCAN_ROOTS: scope,
        KB_MCP_SQLITE_PATH: "",
        KB_MCP_RETRIEVAL_BACKEND: "sqlite",
        KB_MCP_CACHE_TTL_MS: "1000",
        KB_MCP_PROFILE: "full",
        KB_MCP_ENABLE_WRITES: "true",
        KB_MCP_WORKSPACE_READ_ONLY: "false",
        GKE_OTEL: "0",
      }),
    }));
    async function check({ client, scope }: (typeof servers)[number]) {
      const expected = `${scope}/note.md`;
      for (const disableCache of [false, true]) {
        const { structuredContent: result } = await client.callTool("kb.search", {
          query,
          disableCache,
        });
        assert.equal(result.backend, "sqlite");
        assert.ok(result.hits.length);
        for (const hit of result.hits) {
          assert.equal(hit.path, expected);
          assert.ok(hit.snippet.includes(`${scope}marker`));
        }
      }
      const { structuredContent: answer } = await client.callTool("kb.answer_and_capture", {
        question: "What do carrier batches require before dispatch?",
        captureStrategy: "none",
        strict: false,
      });
      assert.ok(answer.answer.citations.length);
      for (const citation of answer.answer.citations) {
        assert.equal(citation.path, expected);
        assert.ok(citation.line > 0);
      }
    }
    try {
      for (const server of servers) {
        await server.client.initialize("index-reuse");
        await check(server);
      }
      await check(servers[0]);
      for (const server of servers) {
        const refreshed = await server.client.callTool("kb.refresh", {});
        assert.equal(refreshed.structuredContent.refreshed, true);
        await Promise.all(servers.map(check));
      }
      if (order[0] === order[1]) {
        const results = await Promise.all(
          servers.map(({ client }) => client.callTool("kb.refresh", {})),
        );
        for (const result of results) assert.equal(result.structuredContent.refreshed, true);
      }
      await pause(1100);
      await Promise.all(servers.map(check));
    } finally {
      await Promise.all(
        servers.map(async ({ child }) => {
          if (child.exitCode !== null || child.signalCode !== null) return;
          const exited = once(child, "exit");
          child.stdin.end();
          await exited;
        }),
      );
    }
  }
}

async function testAtomicRebuild() {
  const cachePath = path.join(root, ".cache", "explicit.sqlite");
  const options = { repoRoot: root, scanRoots: ["alpha"], cachePath };
  const reader = await getSqliteKbRetriever(options);
  const checkOld = () => {
    const hits = reader.search({ query: "carrier batches", disableCache: true }).hits;
    assert.equal(hits.length, 1);
    assert.match(hits[0].snippet, /alphamarker/);
  };
  checkOld();
  await assert.rejects(getSqliteKbRetriever({ ...options, scanRoots: ["beta"] }), /scope mismatch/);
  await assert.rejects(
    getSqliteKbRetriever({ ...options, scanRoots: ["beta"], forceRefresh: true }),
    /scope mismatch/,
  );
  checkOld();

  await fs.writeFile(
    path.join(root, "alpha", "note.md"),
    "# Carrier batches\n\nCarrier batches now use newmarker.\n",
  );
  await fs.writeFile(
    path.join(root, "alpha", "second.md"),
    "# Other rules\n\nEvery parcel needs tracking.\n",
  );
  const snapshot = await loadDocumentSnapshot(root, options.scanRoots);
  for (const failAt of [0, 1]) {
    // Accessing the first or second entry fails after DDL or after a row was inserted.
    const entries = [...snapshot.entries];
    Object.defineProperty(entries, failAt, {
      get() {
        checkOld();
        throw new Error("Injected rebuild failure");
      },
    });
    await assert.rejects(
      getSqliteKbRetriever({ ...options, forceRefresh: true, snapshot: { ...snapshot, entries } }),
      /Injected rebuild failure/,
    );
    checkOld();
  }
  reader.search({ query: "carrier batches" });
  await getSqliteKbRetriever({ ...options, forceRefresh: true });
  assert.match(reader.search({ query: "carrier batches" }).hits[0].snippet, /newmarker/);

  const other = new DatabaseSync(cachePath);
  try {
    other.exec("UPDATE metadata SET value = 'other' WHERE key = 'scope_id'");
    assert.throws(() => reader.search({ query: "carrier batches" }), /scope mismatch/);
    assert.throws(() => reader.getDocuments(), /scope mismatch/);
    other.exec("DELETE FROM metadata WHERE key = 'scope_id'");
    await assert.rejects(getSqliteKbRetriever({ ...options, forceRefresh: true }), /legacy cache/);
  } finally {
    other.close();
  }
}
