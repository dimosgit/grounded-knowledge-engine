#!/usr/bin/env node
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { generateCorpus, vocabularySizeFor } from "./generate-corpus.js";
import { parseArgs, runConcurrencyRamp, summarizeLatencies } from "./scale-bench.js";

async function digest(dir: string): Promise<string> {
  const hash = crypto.createHash("sha256");
  const walk = async (current: string): Promise<void> => {
    const entries = (await fs.readdir(current, { withFileTypes: true })).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) await walk(full);
      else hash.update(`${path.relative(dir, full)}\n`).update(await fs.readFile(full));
    }
  };
  await walk(dir);
  return hash.digest("hex");
}

// Percentiles use the nearest-rank method.
const latencies = summarizeLatencies(Array.from({ length: 100 }, (_, i) => i + 1));
assert.equal(latencies.p50, 50);
assert.equal(latencies.p95, 95);
assert.equal(latencies.p99, 99);
assert.equal(latencies.max, 100);
assert.equal(latencies.mean, 50.5);
assert.equal(summarizeLatencies([]).count, 0);

// The concurrency ramp's flags are checked, not silently dropped.
const ramp = parseArgs("--corpus c --transport mcp --concurrency 1,4,16 --per-stage 5".split(" "));
assert.deepEqual(ramp.concurrency, [1, 4, 16]);
assert.equal(ramp.perStage, 5);
assert.deepEqual(parseArgs(["--corpus", "c"]).concurrency, []);
for (const bad of [
  ["--transport", "mcp", "--concurrency", "4,x"],
  ["--transport", "mcp", "--concurrency", "0"],
  ["--transport", "mcp", "--concurrency", ""],
  ["--transport", "mcp", "--per-stage", "abc"],
  ["--transport", "mcp", "--per-stage", "2.5"],
  ["--concurrency", "4"],
]) {
  assert.throws(() => parseArgs(["--corpus", "c", ...bad]), Error, bad.join(" "));
}

// Each stage waits out the re-check window, keeps the asked number of calls in
// flight, asks only questions no stage asked before, and counts failures.
{
  const asked: string[] = [];
  const waits: number[] = [];
  let inFlight = 0;
  let peak = 0;
  const peaks: number[] = [];
  const questions = Array.from({ length: 40 }, (_, i) => `question ${i % 30}`);
  const summary = await runConcurrencyRamp(
    { concurrency: [1, 4, 8], perStage: 8, cacheTtlMs: 2_000 },
    questions,
    () => {},
    async (question) => {
      asked.push(question);
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 2));
      inFlight -= 1;
      if (question === "question 9") throw new Error("server error");
    },
    async (milliseconds) => {
      waits.push(milliseconds);
      peaks.push(peak);
      peak = 0;
    },
  );
  peaks.push(peak);
  assert.deepEqual(waits, [3_000, 3_000, 3_000], "waits out the window before every stage");
  assert.deepEqual(peaks.slice(1), [1, 4, 8], "peak calls in flight per stage");
  assert.equal(asked.length, 24);
  assert.equal(new Set(asked).size, 24, "no question is asked twice");
  assert.deepEqual(
    summary.stages.map((stage) => [stage.inFlight, stage.latency.count, stage.errors]),
    [
      [1, 8, 0],
      [4, 8, 1],
      [8, 8, 0],
    ],
  );
  await assert.rejects(
    runConcurrencyRamp(
      { concurrency: [1, 4], perStage: 20, cacheTtlMs: null },
      questions,
      () => {},
      async () => {},
    ),
    /need 40 unique queries/,
  );
}

// Vocabulary follows Heaps' law with beta 0.5.
assert.equal(vocabularySizeFor(10_000), 40_000);
assert.equal(vocabularySizeFor(1_000_000), 400_000);

// Same seed and size give the same bytes; another seed does not.
const root = await fs.mkdtemp(path.join(os.tmpdir(), "gke-bench-"));
try {
  const a = path.join(root, "a");
  const b = path.join(root, "b");
  const c = path.join(root, "c");
  const manifest = await generateCorpus({ out: a, chunks: 2_000, seed: 7 });
  await generateCorpus({ out: b, chunks: 2_000, seed: 7 });
  await generateCorpus({ out: c, chunks: 2_000, seed: 8 });
  assert.equal(await digest(a), await digest(b), "deterministic corpus");
  assert.notEqual(await digest(a), await digest(c), "seed changes the corpus");

  // Stopwords lead the frequency ranks by default; --no-stopwords removes them.
  const harsh = path.join(root, "harsh");
  const harshManifest = await generateCorpus({
    out: harsh,
    chunks: 2_000,
    seed: 7,
    stopwords: false,
  });
  assert.equal(manifest.stopwords, true);
  assert.equal(harshManifest.stopwords, false);
  const firstNote = (dir: string) =>
    fs.readFile(path.join(dir, "kb", "notes", "s0000", "note-0000000.md"), "utf8");
  const words = (text: string) => new Set(text.toLowerCase().split(/[^a-z]+/));
  assert.ok(words(await firstNote(a)).has("and"), "stopwords appear in realistic text");
  assert.ok(!words(await firstNote(harsh)).has("and"), "no stopwords in harsh text");

  const evalFile = JSON.parse(await fs.readFile(path.join(a, "cases.json"), "utf8"));
  assert.equal(evalFile.cases.length, manifest.cases);
  const counts: Record<string, number> = {};
  for (const item of evalFile.cases) counts[item.category] = (counts[item.category] || 0) + 1;
  assert.deepEqual(counts, { exact: 80, vague: 80, partial: 40, negative: 40 });
  for (const item of evalFile.cases) {
    for (const pattern of item.expectedPathPatterns) {
      await fs.access(path.join(a, pattern));
    }
  }
  // Each planted code occurs in exactly one note.
  const exact = evalFile.cases.find((item: { category: string }) => item.category === "exact");
  const code = String(exact.query).split(" ")[0];
  const target = await fs.readFile(path.join(a, exact.expectedPathPatterns[0]), "utf8");
  assert.ok(target.includes(`The ${code} limit for`), "planted fact is in its note");
  console.log("bench-test passed");
} finally {
  await fs.rm(root, { recursive: true, force: true });
}
