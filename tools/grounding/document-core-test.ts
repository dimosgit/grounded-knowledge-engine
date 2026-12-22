#!/usr/bin/env node
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  buildManifestHash,
  gatherCandidateFiles,
  getDocumentTitle,
  inferSourceKind,
  inferTrack,
  normalizeScanRoots,
  parseFrontmatter,
  parsePositiveInt,
} from "./document-core.js";
import { getKbRetriever } from "./retriever.js";
import { getSqliteKbRetriever } from "./sqlite-index.js";

const root = await fs.mkdtemp(path.join(os.tmpdir(), "gke-document-core-"));

try {
  await write(
    "kb/topics/alpha.md",
    `---
track: test
module: parity
---

# Alpha Record

The uniqueparitytoken appears in this evidence line.
`,
  );
  await write("kb/terms/beta.md", "# Beta\n\nSecondary evidence.\n");
  await write("kb/archive/old.txt", "Archived text.\n");
  await write("kb/topics/ignored.json", '{"ignored":true}\n');
  await write("kb/node_modules/ignored.md", "# Must Not Index\n");
  await write("kb/.cache/ignored.md", "# Must Not Index\n");
  await write(
    ".gke/capture-proposals/leak.md",
    "# Pending Capture Proposal\n\nThis operational state must never be indexed.\n",
  );

  const files = await gatherCandidateFiles(root, ["kb"]);
  assert.deepEqual(
    files.map((file) => file.relPath),
    ["kb/archive/old.txt", "kb/terms/beta.md", "kb/topics/alpha.md"],
  );
  const originalHash = buildManifestHash(files);
  assert.equal(originalHash, buildManifestHash(files));

  const workspaceFiles = await gatherCandidateFiles(root, ["."]);
  assert.equal(
    workspaceFiles.some((file) => file.relPath.includes(".gke")),
    false,
    "Workspace-root scans must exclude .gke operational state.",
  );
  assert.deepEqual(
    await gatherCandidateFiles(root, [".gke/capture-proposals"]),
    [],
    "Direct .gke scan roots must remain excluded.",
  );

  const parsed = parseFrontmatter(await fs.readFile(path.join(root, "kb/topics/alpha.md"), "utf8"));
  assert.equal(parsed.frontmatter.track, "test");
  assert.match(parsed.body, /^# Alpha Record/m);
  assert.equal(getDocumentTitle(parsed.body, "kb/topics/alpha.md"), "Alpha Record");
  const titled = (body: string, frontmatter?: Record<string, unknown>) =>
    getDocumentTitle(body, "kb/Dunst.md", frontmatter);
  assert.equal(titled("# Installation\n", { title: "Dunst notifications" }), "Dunst notifications");
  assert.equal(titled("# Installation\n", { title: "" }), "Installation");
  assert.equal(titled("Intro.\n\n# Installation\n\n# Usage\n"), "Dunst", "sections, not a name");
  assert.equal(titled("\n# Deal Desk #\n\ntext\n\n# Contact\n"), "Deal Desk", "starts with it");
  assert.equal(titled("# C#\n\ntext\n"), "C#");
  assert.equal(titled("# ##\n\n# Real\n"), "Real");
  assert.equal(titled("Deal Desk\n=====\n\ntext\n"), "Deal Desk");
  assert.equal(titled("Text\n````md\n```\n# inner\n```\n````\n# Outer\n"), "Outer");
  assert.equal(titled("Text\n```sh\n# install it\nmake\n```\n"), "Dunst", "a comment in code");
  assert.equal(titled("```sh\n# a\n~~~\n# b\n```\n# Real name\n"), "Real name");
  assert.equal(inferSourceKind("kb/topics/alpha.md"), "kb-topic");
  assert.equal(inferTrack("kb/topics/alpha.md", parsed.frontmatter), "test");
  assert.deepEqual(normalizeScanRoots(" kb, demo-kb ", ["fallback"]), ["kb", "demo-kb"]);
  assert.deepEqual(normalizeScanRoots([], ["fallback"]), []);
  assert.equal(parsePositiveInt("50", 8, 1, 30), 30);
  assert.equal(parsePositiveInt("bad", 8, 1, 30), 8);

  await fs.appendFile(path.join(root, "kb/topics/alpha.md"), "\nChanged.\n");
  const changedFiles = await gatherCandidateFiles(root, ["kb"]);
  assert.notEqual(buildManifestHash(changedFiles), originalHash);

  const bm25 = await getKbRetriever({
    repoRoot: root,
    scanRoots: ["kb"],
    cachePath: ".cache/parity-bm25.json",
    forceRefresh: true,
  });
  const sqlite = await getSqliteKbRetriever({
    repoRoot: root,
    scanRoots: ["kb"],
    cachePath: ".cache/parity.sqlite",
    forceRefresh: true,
  });

  const bm25Docs = bm25.getDocuments().map(documentIdentity);
  const sqliteDocs = sqlite.getDocuments().map(documentIdentity);
  assert.deepEqual(sqliteDocs, bm25Docs);

  const bm25Result = bm25.search({
    query: "uniqueparitytoken",
    mode: "generic",
    limit: 3,
    context: 1,
  });
  const sqliteResult = sqlite.search({
    query: "uniqueparitytoken",
    mode: "generic",
    limit: 3,
    context: 1,
  });
  assert.equal(bm25Result.hits[0]?.path, "kb/topics/alpha.md");
  assert.equal(sqliteResult.hits[0]?.path, "kb/topics/alpha.md");
  assert.equal(sqliteResult.hits[0]?.lineNumber, bm25Result.hits[0]?.lineNumber);
  // Citations are file-relative: four frontmatter lines and a blank line come
  // before the heading, so the evidence sentence is line 8 of the file.
  assert.equal(bm25Result.hits[0]?.lineNumber, 8);
  assert.equal(sqliteResult.hits[0]?.lineNumber, 8);
  assert.equal(parsed.bodyLineOffset, 4);
  assert.equal(sqliteResult.hits[0]?.title, bm25Result.hits[0]?.title);
  assert.equal(sqliteResult.hits[0]?.track, bm25Result.hits[0]?.track);
  assert.equal(sqliteResult.hits[0]?.module, bm25Result.hits[0]?.module);

  // MCP record reads now share this cache: external Markdown edits must become
  // visible after the configured TTL without an explicit refresh.
  const originalNow = Date.now;
  let now = originalNow();
  Date.now = () => now;
  try {
    for (const [backend, getRetriever] of [
      ["bm25", getKbRetriever],
      ["sqlite", getSqliteKbRetriever],
    ] as const) {
      const options = { repoRoot: root, scanRoots: ["kb"], cacheTtlMs: 1000 };
      await getRetriever({ ...options, forceRefresh: true });
      const added = `kb/topics/external-${backend}.md`;
      await write(added, "# External edit\n\nFresh record.\n");
      now += 1001;
      const refreshed = await getRetriever(options);
      assert.ok(
        refreshed.getDocuments().some((doc) => doc.relPath === added),
        `${backend} must discover external edits after cache expiry`,
      );
    }
  } finally {
    Date.now = originalNow;
  }
  console.log("Shared document core and retrieval parity tests passed.");
} finally {
  await fs.rm(root, { recursive: true, force: true });
}

async function write(relPath: string, content: string): Promise<void> {
  const target = path.join(root, relPath);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, content, "utf8");
}

function documentIdentity(document: {
  relPath: string;
  title: string;
  track: string;
  module: string;
  sourceKind: string;
  isArchive: boolean;
}) {
  return {
    path: document.relPath,
    title: document.title,
    track: document.track,
    module: document.module,
    sourceKind: document.sourceKind,
    isArchive: document.isArchive,
  };
}
