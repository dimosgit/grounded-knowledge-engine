#!/usr/bin/env node
/**
 * Scale benchmark over a corpus made by generate-corpus.ts.
 *
 * Measures, through the same application service the CLI and MCP server use:
 * index build (time, peak memory, file size), the periodic index re-check,
 * search latency, grounded-answer latency, and retrieval quality against the
 * corpus's own eval file. Writes `<corpus>/results-<backend>.json`.
 *
 * With `--transport mcp` it instead starts the real MCP server (stdio) on the
 * corpus and times `kb.search` and `kb.answer_and_capture` end to end, as an
 * agent sees them, and scores the eval cases through the server. Writes
 * `<corpus>/results-mcp-<backend>.json`.
 *
 * With `--transport mcp --concurrency 1,4,16,64` it runs a concurrency ramp
 * instead: each stage waits for the server's index re-check window to expire,
 * as it does between an agent's bursts, then sends `--per-stage` unique
 * questions through `kb.answer_and_capture` with that many in flight. Writes
 * `<corpus>/results-mcp-<backend>-concurrency.json`.
 *
 * Usage: tsx tools/grounding/bench/scale-bench.ts --corpus DIR [--backend sqlite|bm25]
 *          [--transport inprocess|mcp] [--searches N] [--answers N] [--skip-eval]
 *          [--skip-build] [--cache-ttl-ms N]
 *          [--concurrency 1,4,16,64] [--per-stage N]
 */
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { performance } from "node:perf_hooks";
import { promisify } from "node:util";
import { spawnKbServer } from "../../kb-mcp-server/mcp-client.js";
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
  transport: "inprocess" | "mcp";
  /** MCP only: the server's index re-check interval; unset keeps the server default. */
  cacheTtlMs: number | null;
  /** MCP only: run a concurrency ramp with these in-flight counts instead of the timings. */
  concurrency: number[];
  perStage: number;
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

export function parseArgs(argv: string[]): BenchArgs {
  const args: BenchArgs = {
    corpus: "",
    backend: "sqlite",
    searches: 600,
    answers: 60,
    skipEval: false,
    skipBuild: false,
    transport: "inprocess",
    cacheTtlMs: null,
    concurrency: [],
    perStage: 100,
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
    else if (arg === "--transport") args.transport = next() === "mcp" ? "mcp" : "inprocess";
    else if (arg === "--cache-ttl-ms") args.cacheTtlMs = Number(next());
    else if (arg === "--concurrency") {
      const value = next();
      args.concurrency = value.split(",").map((part) => positiveInteger(arg, part, value));
    } else if (arg === "--per-stage") {
      const value = next();
      args.perStage = positiveInteger(arg, value, value);
    } else throw new Error(`Unknown argument: ${arg}`);
  }
  if (!args.corpus) throw new Error("--corpus is required");
  if (args.concurrency.length && args.transport !== "mcp") {
    throw new Error("--concurrency needs --transport mcp");
  }
  return args;
}

function positiveInteger(flag: string, part: string, whole: string): number {
  const value = Number(part.trim());
  if (!part.trim() || !Number.isInteger(value) || value < 1) {
    throw new Error(`${flag} takes positive whole numbers, got "${whole}"`);
  }
  return value;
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

interface EvalCase {
  id: string;
  category: string;
  query: string;
  mode?: string;
  expectedPathPatterns: string[];
  expectAbstention: boolean;
}

const execFileAsync = promisify(execFile);

/** Resident memory of another process in MB, or null once it has exited. */
async function processRssMb(pid: number): Promise<number | null> {
  try {
    const { stdout } = await execFileAsync("ps", ["-o", "rss=", "-p", String(pid)]);
    const kilobytes = Number(stdout.trim());
    return Number.isFinite(kilobytes) && kilobytes > 0 ? Math.round(kilobytes / 1024) : null;
  } catch {
    return null;
  }
}

/**
 * End to end through the MCP server, as an agent calls it. The client times
 * each tools/call round trip; the server's index re-check runs on its own
 * schedule (KB_MCP_CACHE_TTL_MS, 15 s by default), so its cost shows in the
 * tail just as it would for an agent.
 */
async function runMcp(
  args: BenchArgs,
  queries: string[],
  result: Record<string, unknown>,
  log: (message: string) => void,
): Promise<void> {
  const env: Record<string, string> = {
    KB_MCP_REPO_ROOT: args.corpus,
    KB_MCP_SCAN_ROOTS: "kb",
    KB_MCP_RETRIEVAL_BACKEND: args.backend,
    KB_MCP_ENABLE_WRITES: "false",
    KB_MCP_LOG_LEVEL: "error",
  };
  if (args.cacheTtlMs) env.KB_MCP_CACHE_TTL_MS = String(args.cacheTtlMs);
  result.serverCacheTtlMs = args.cacheTtlMs ?? "server default";
  const { child, client } = spawnKbServer(env);
  const pid = child.pid!;
  let peakServerRssMb = 0;
  const sampleRss = async () => {
    const rss = await processRssMb(pid);
    if (rss) peakServerRssMb = Math.max(peakServerRssMb, rss);
    return rss;
  };
  const sampler = setInterval(() => void sampleRss(), 250);
  const call = async (name: string, toolArgs: Record<string, unknown>, timeoutMs = 120_000) => {
    const response = await client.request("tools/call", { name, arguments: toolArgs }, timeoutMs);
    if (response?.isError) {
      throw new Error(`${name} failed: ${JSON.stringify(response.content?.[0]?.text ?? response)}`);
    }
    return response.structuredContent;
  };
  const answerArgs = (question: string, mode?: string) => ({
    question,
    ...(mode ? { mode } : {}),
    responseMode: "auto",
    responseFormat: "compact",
    captureStrategy: "auto",
  });

  try {
    let startedAt = performance.now();
    await client.initialize("scale-bench");
    result.initializeMs = Math.round(performance.now() - startedAt);

    // The first tool call opens the index: build it, or load and re-check it.
    // A server that cannot open the index (out of memory) is a result too.
    startedAt = performance.now();
    try {
      await call("kb.search", { query: queries[0], limit: 8, disableCache: true }, 60 * 60 * 1000);
    } catch (error) {
      result.firstCall = {
        failed: error instanceof Error ? error.message : String(error),
        milliseconds: Math.round(performance.now() - startedAt),
        serverExitCode: child.exitCode,
        serverSignal: child.signalCode,
      };
      log(`first call ${JSON.stringify(result.firstCall)}`);
      return;
    }
    result.firstCall = {
      milliseconds: Math.round(performance.now() - startedAt),
      serverRssMb: await sampleRss(),
    };
    log(`first call ${JSON.stringify(result.firstCall)}`);

    if (args.concurrency.length) {
      result.concurrency = await runConcurrencyRamp(args, queries, log, (question) =>
        call("kb.answer_and_capture", answerArgs(question)),
      );
      return;
    }

    const searchLatencies: number[] = [];
    for (const query of queries.slice(0, args.searches)) {
      startedAt = performance.now();
      await call("kb.search", { query, limit: 8, disableCache: true });
      searchLatencies.push(performance.now() - startedAt);
    }
    result.search = summarizeLatencies(searchLatencies);
    log(`search ${JSON.stringify(result.search)}`);

    // Answers before the repeated searches: those would leave these questions
    // in the query cache, which the answer's own search shares.
    const answerLatencies: number[] = [];
    const serverLatencies: number[] = [];
    let abstained = 0;
    for (const question of queries.slice(0, args.answers)) {
      startedAt = performance.now();
      const structured = await call("kb.answer_and_capture", answerArgs(question));
      answerLatencies.push(performance.now() - startedAt);
      serverLatencies.push(Number(structured?.timings?.totalMs) || 0);
      if (structured?.answer?.abstained) abstained += 1;
    }
    result.answer = {
      ...summarizeLatencies(answerLatencies),
      serverTotal: summarizeLatencies(serverLatencies),
      abstained,
    };
    log(`answer ${JSON.stringify(result.answer)}`);

    // An agent repeating a question within the query-cache window.
    const repeated = queries.slice(0, Math.min(100, args.searches));
    for (const query of repeated) await call("kb.search", { query, limit: 8 });
    const cachedLatencies: number[] = [];
    for (const query of repeated) {
      startedAt = performance.now();
      await call("kb.search", { query, limit: 8 });
      cachedLatencies.push(performance.now() - startedAt);
    }
    result.searchRepeated = summarizeLatencies(cachedLatencies);
    log(`search repeated ${JSON.stringify(result.searchRepeated)}`);

    if (!args.skipEval) {
      // The eval cases through kb.answer_and_capture: positives must be
      // answered and cite the expected note, negatives must be declined.
      const cases = (
        JSON.parse(await fs.readFile(path.join(args.corpus, "cases.json"), "utf8")) as {
          cases: EvalCase[];
        }
      ).cases;
      const categories: Record<
        string,
        { cases: number; answered: number; citedAtTop: number; cited: number; declined: number }
      > = {};
      const misses: string[] = [];
      startedAt = performance.now();
      for (const item of cases) {
        const structured = await call("kb.answer_and_capture", answerArgs(item.query, item.mode));
        const answer = structured?.answer || {};
        const cited = (Array.isArray(answer.citations) ? answer.citations : []).map(
          (citation: { path?: string }) => String(citation?.path || ""),
        );
        const expected = new Set(item.expectedPathPatterns);
        const bucket = (categories[item.category] ||= {
          cases: 0,
          answered: 0,
          citedAtTop: 0,
          cited: 0,
          declined: 0,
        });
        bucket.cases += 1;
        if (answer.abstained) bucket.declined += 1;
        else bucket.answered += 1;
        if (!answer.abstained && cited.length && expected.has(cited[0])) bucket.citedAtTop += 1;
        if (!answer.abstained && cited.some((citedPath: string) => expected.has(citedPath))) {
          bucket.cited += 1;
        }
        const correct = item.expectAbstention
          ? Boolean(answer.abstained)
          : !answer.abstained && cited.some((citedPath: string) => expected.has(citedPath));
        if (!correct) misses.push(item.id);
      }
      result.quality = {
        seconds: Math.round(performance.now() - startedAt) / 1000,
        cases: cases.length,
        correct: cases.length - misses.length,
        misses: misses.slice(0, 20),
        categories,
      };
      log(`quality correct=${cases.length - misses.length}/${cases.length}`);
    }
  } finally {
    clearInterval(sampler);
    await sampleRss();
    child.kill();
    result.peakServerRssMb = peakServerRssMb;
  }
}

export interface ConcurrencyStage {
  inFlight: number;
  errors: number;
  wallSeconds: number;
  requestsPerSecond: number;
  latency: LatencySummary;
}

/** Server default for KB_MCP_CACHE_TTL_MS (tools/kb-mcp-server/server.ts). */
const DEFAULT_SERVER_CACHE_TTL_MS = 15_000;

/**
 * Concurrency ramp through the MCP server. Every stage starts after the index
 * re-check window has expired, so its first calls find a stale index, and uses
 * questions no earlier stage asked, so the query cache never answers.
 */
export async function runConcurrencyRamp(
  args: Pick<BenchArgs, "concurrency" | "perStage" | "cacheTtlMs">,
  queries: string[],
  log: (message: string) => void,
  answer: (question: string) => Promise<unknown>,
  wait: (milliseconds: number) => Promise<void> = (milliseconds) =>
    new Promise((resolve) => setTimeout(resolve, milliseconds)),
): Promise<{ perStage: number; waitBeforeStageMs: number; stages: ConcurrencyStage[] }> {
  const unique = [...new Set(queries)];
  const needed = args.perStage * args.concurrency.length;
  if (unique.length < needed) {
    throw new Error(`need ${needed} unique queries for the ramp, the corpus has ${unique.length}`);
  }
  const waitMs = (args.cacheTtlMs ?? DEFAULT_SERVER_CACHE_TTL_MS) + 1_000;
  const stages: ConcurrencyStage[] = [];
  for (const [index, inFlight] of args.concurrency.entries()) {
    await wait(waitMs);
    const questions = unique.slice(index * args.perStage, (index + 1) * args.perStage);
    const latencies: number[] = [];
    let next = 0;
    let errors = 0;
    const startedAt = performance.now();
    const worker = async () => {
      while (next < questions.length) {
        const question = questions[next++];
        const callStartedAt = performance.now();
        try {
          await answer(question);
        } catch {
          errors += 1;
        }
        latencies.push(performance.now() - callStartedAt);
      }
    };
    await Promise.all(Array.from({ length: Math.min(inFlight, questions.length) }, worker));
    const wallMs = performance.now() - startedAt;
    const stage = {
      inFlight,
      errors,
      wallSeconds: Math.round(wallMs) / 1000,
      requestsPerSecond: Math.round((questions.length * 100_000) / wallMs) / 100,
      latency: summarizeLatencies(latencies),
    };
    stages.push(stage);
    log(`concurrency ${JSON.stringify(stage)}`);
  }
  return { perStage: args.perStage, waitBeforeStageMs: waitMs, stages };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const manifest = JSON.parse(await fs.readFile(path.join(args.corpus, "manifest.json"), "utf8"));
  const queries = JSON.parse(
    await fs.readFile(path.join(args.corpus, "queries.json"), "utf8"),
  ) as string[];
  if (args.transport === "mcp") {
    const result: Record<string, unknown> = {
      transport: "mcp",
      backend: args.backend,
      corpus: manifest,
      node: process.version,
      startedAt: new Date().toISOString(),
    };
    await runMcp(args, queries, result, (message) =>
      console.error(`[scale-bench mcp ${args.backend}] ${message}`),
    );
    result.finishedAt = new Date().toISOString();
    const suffix = args.concurrency.length ? "-concurrency" : "";
    const out = path.join(args.corpus, `results-mcp-${args.backend}${suffix}.json`);
    await fs.writeFile(out, `${JSON.stringify(result, null, 2)}\n`);
    console.log(out);
    return;
  }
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
