#!/usr/bin/env node
/**
 * Scale benchmark over a corpus made by generate-corpus.ts.
 *
 * Measures, through the same application service the CLI and MCP server use:
 * index build (time, peak memory, file size), the periodic index re-check,
 * search latency, grounded-answer latency, and retrieval quality against the
 * corpus's own eval file. Writes `<corpus>/results-<backend>.json`.
 *
 * Usage: tsx tools/grounding/bench/scale-bench.ts --corpus DIR [--backend sqlite|bm25]
 *          [--searches N] [--answers N] [--skip-eval] [--skip-build]
 */
import fs from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { performance } from "node:perf_hooks";
import { GroundingApplicationService } from "../grounding-application-service.js";
import {
  evaluateRetrieval,
  loadEvaluationCases,
  parseEvalArgs,
  type EvaluationSummary,
} from "../evaluate-retrieval.js";
import { getKbRetriever } from "../retriever.js";
import { getSqliteKbRetriever } from "../sqlite-index.js";
import type { KbRetriever, RetrievalBackend, RetrieverOptions } from "../types.js";

interface BenchArgs {
  corpus: string;
  backend: RetrievalBackend;
  searches: number;
  answers: number;
  skipEval: boolean;
  skipBuild: boolean;
}

export interface LatencySummary {
  count: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
  mean: number;
  perSecond: number;
}

/** Nearest-rank percentile over a sorted copy; values in milliseconds. */
export function summarizeLatencies(values: number[]): LatencySummary {
  if (!values.length) return { count: 0, p50: 0, p95: 0, p99: 0, max: 0, mean: 0, perSecond: 0 };
  const sorted = [...values].sort((a, b) => a - b);
  const at = (p: number) =>
    sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
  const total = sorted.reduce((sum, value) => sum + value, 0);
  const round = (value: number) => Math.round(value * 100) / 100;
  return {
    count: sorted.length,
    p50: round(at(50)),
    p95: round(at(95)),
    p99: round(at(99)),
    max: round(sorted[sorted.length - 1]),
    mean: round(total / sorted.length),
    perSecond: round((sorted.length * 1000) / total),
  };
}

function parseArgs(argv: string[]): BenchArgs {
  const args: BenchArgs = {
    corpus: "",
    backend: "sqlite",
    searches: 600,
    answers: 60,
    skipEval: false,
    skipBuild: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      const value = argv[i + 1];
      if (value === undefined) throw new Error(`Missing value for ${arg}`);
      i += 1;
      return value;
    };
    if (arg === "--corpus") args.corpus = path.resolve(next());
    else if (arg === "--backend") args.backend = next() === "bm25" ? "bm25" : "sqlite";
    else if (arg === "--searches") args.searches = Number(next());
    else if (arg === "--answers") args.answers = Number(next());
    else if (arg === "--skip-eval") args.skipEval = true;
    else if (arg === "--skip-build") args.skipBuild = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (!args.corpus) throw new Error("--corpus is required");
  return args;
}

function peakRssMb(): number {
  // maxRSS is reported in kilobytes.
  return Math.round(process.resourceUsage().maxRSS / 1024);
}

async function fileSizeMb(file: string): Promise<number | null> {
  try {
    return Math.round(((await fs.stat(file)).size / 1024 / 1024) * 10) / 10;
  } catch {
    return null;
  }
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const manifest = JSON.parse(await fs.readFile(path.join(args.corpus, "manifest.json"), "utf8"));
  const queries = JSON.parse(
    await fs.readFile(path.join(args.corpus, "queries.json"), "utf8"),
  ) as string[];
  const cachePath =
    args.backend === "sqlite"
      ? path.join(args.corpus, ".cache", "kb-retriever.sqlite")
      : path.join(args.corpus, ".cache", "kb-retriever-index.json");
  // A long index TTL keeps the timed phases free of re-checks; the re-check is timed on its own.
  const context: RetrieverOptions = {
    repoRoot: args.corpus,
    scanRoots: ["kb"],
    cachePath,
    cacheTtlMs: 600_000,
    queryCacheTtlMs: 0,
  };
  const service = new GroundingApplicationService({ ...context, backend: args.backend });
  const open = (options: RetrieverOptions): Promise<KbRetriever> =>
    args.backend === "sqlite" ? getSqliteKbRetriever(options) : getKbRetriever(options);
  const log = (message: string) => console.error(`[scale-bench] ${message}`);

  const result: Record<string, unknown> = {
    backend: args.backend,
    corpus: manifest,
    node: process.version,
    startedAt: new Date().toISOString(),
  };

  // CPU time next to wall time: a gap between them means waiting (I/O, swap).
  const cpuMs = () => {
    const usage = process.cpuUsage();
    return (usage.user + usage.system) / 1000;
  };
  let cpuStartedAt = cpuMs();
  let startedAt = performance.now();
  const stats = args.skipBuild
    ? (await open(context)).getStats()
    : await service.refresh(args.backend);
  result.build = {
    skipped: args.skipBuild,
    seconds: Math.round(performance.now() - startedAt) / 1000,
    cpuSeconds: Math.round(cpuMs() - cpuStartedAt) / 1000,
    peakRssMb: peakRssMb(),
    indexMb: await fileSizeMb(cachePath),
    documents: stats.documents,
    chunks: stats.chunks,
  };
  log(`build ${JSON.stringify(result.build)}`);

  // The periodic re-check a long-running server pays when the index TTL
  // expires: walk, stat and hash every file, then reopen the current index.
  await new Promise((resolve) => setTimeout(resolve, 1100));
  startedAt = performance.now();
  await open({ ...context, cacheTtlMs: 1000 });
  result.recheck = { milliseconds: Math.round(performance.now() - startedAt) };
  log(`recheck ${JSON.stringify(result.recheck)}`);
  await open(context);

  const searchLatencies: number[] = [];
  cpuStartedAt = cpuMs();
  for (const query of queries.slice(0, args.searches)) {
    startedAt = performance.now();
    await service.search({ query, limit: 8, disableCache: true });
    searchLatencies.push(performance.now() - startedAt);
  }
  result.search = {
    ...summarizeLatencies(searchLatencies),
    cpuMsPerOp:
      Math.round(((cpuMs() - cpuStartedAt) / Math.max(1, searchLatencies.length)) * 100) / 100,
  };
  log(`search ${JSON.stringify(result.search)}`);

  const answerLatencies: number[] = [];
  cpuStartedAt = cpuMs();
  let abstained = 0;
  for (const question of queries.slice(0, args.answers)) {
    startedAt = performance.now();
    const answer = await service.answer({ question, strict: true });
    answerLatencies.push(performance.now() - startedAt);
    if (answer.abstained) abstained += 1;
  }
  result.answer = {
    ...summarizeLatencies(answerLatencies),
    cpuMsPerOp:
      Math.round(((cpuMs() - cpuStartedAt) / Math.max(1, answerLatencies.length)) * 100) / 100,
    abstained,
  };
  log(`answer ${JSON.stringify(result.answer)}`);

  if (!args.skipEval) {
    const evalArgs = parseEvalArgs([
      "--file",
      path.join(args.corpus, "cases.json"),
      "--repo-root",
      args.corpus,
      "--scan-root",
      "kb",
      "--backend",
      args.backend,
      "--no-cache",
    ]);
    const loaded = await loadEvaluationCases(evalArgs.file);
    startedAt = performance.now();
    const summary: EvaluationSummary = await evaluateRetrieval({
      args: evalArgs,
      loaded,
      retriever: await open(context),
    });
    result.quality = {
      seconds: Math.round(performance.now() - startedAt) / 1000,
      floorsPassed: summary.floorsPassed,
      failedFloors: summary.floorChecks.filter((check) => !check.passed),
      overall: summary.metrics,
      categories: Object.fromEntries(
        Object.entries(summary.categories).map(([name, category]) => [name, category.metrics]),
      ),
    };
    log(`quality floorsPassed=${summary.floorsPassed}`);
  }

  result.peakRssMb = peakRssMb();
  result.finishedAt = new Date().toISOString();
  const out = path.join(args.corpus, `results-${args.backend}.json`);
  await fs.writeFile(out, `${JSON.stringify(result, null, 2)}\n`);
  console.log(out);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]).endsWith("scale-bench.ts");
if (isMain) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.stack : error);
    process.exitCode = 1;
  });
}
