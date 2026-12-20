#!/usr/bin/env node
/**
 * Answer-level evaluation: asserts on the grounded answer TEXT.
 *
 * The retrieval evaluator (evaluate-retrieval.ts) passes when the right record
 * ranks and is cited. It cannot see a reply that cites the right record but
 * quotes the wrong line from it, for example an old gross figure when the
 * record's current, canonical figure is a net one. Each case here runs the
 * question through the grounding application service, the same path MCP and
 * the CLI answer from, and checks the answer against required and forbidden
 * regular expressions (case-insensitive).
 */
import fs from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import type { GroundedAnswerResult } from "./answer-service.js";
import {
  createGroundingApplicationService,
  normalizeRetrievalBackend,
} from "./grounding-application-service.js";
import type { RetrievalBackend } from "./types.js";
import { loadWorkspaceContext } from "../workspaces/config.js";
import type { WorkspaceContext } from "../workspaces/types.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_CASE_FILE = path.join(__dirname, "eval", "answer-set.json");
const ALL_BACKENDS: RetrievalBackend[] = ["bm25", "sqlite"];

export interface AnswerEvalArgs {
  file: string;
  repoRoot: string;
  /** True when --repo-root was given: answer from that tree, not the active workspace. */
  repoRootExplicit: boolean;
  scanRoots: string[];
  backends: RetrievalBackend[];
  json: boolean;
  help: boolean;
}

export interface AnswerEvalCase {
  id: string;
  question: string;
  /** Why the case exists, e.g. the reply that missed. Not evaluated. */
  origin: string;
  responseMode: "auto" | "fast" | "curate";
  /** Substrings that must each match at least one citation path. */
  expectedCitationPathPatterns: string[];
  /** Regular expressions (case-insensitive) the answer text must match. */
  requiredAnswerPatterns: string[];
  /** Regular expressions (case-insensitive) the answer text must not match. */
  forbiddenAnswerPatterns: string[];
}

export interface LoadedAnswerCases {
  absolute: string;
  description: string;
  cases: AnswerEvalCase[];
}

export interface AnswerCaseResult {
  id: string;
  backend: RetrievalBackend;
  passed: boolean;
  problems: string[];
  abstained: boolean;
  citations: string[];
  answer: string;
}

export interface AnswerEvalSummary {
  description: string;
  file: string;
  repoRoot: string;
  scanRoots: string[];
  backends: RetrievalBackend[];
  totalRuns: number;
  failedRuns: number;
  passed: boolean;
  results: AnswerCaseResult[];
}

export function parseAnswerEvalArgs(argv: string[], cwd = process.cwd()): AnswerEvalArgs {
  const args: AnswerEvalArgs = {
    file: DEFAULT_CASE_FILE,
    repoRoot: cwd,
    repoRootExplicit: false,
    scanRoots: [],
    backends: [],
    json: false,
    help: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = argv[index + 1];
    const [flag, inline] = arg.startsWith("--") && arg.includes("=") ? arg.split(/=(.*)/s) : [arg];
    const take = (): string => {
      if (inline !== undefined) return inline;
      index += 1;
      return next || "";
    };
    if (flag === "--file" || flag === "-f") args.file = take() || args.file;
    else if (flag === "--repo-root") {
      args.repoRoot = take() || args.repoRoot;
      args.repoRootExplicit = true;
    } else if (flag === "--scan-root") args.scanRoots.push(take());
    else if (flag === "--backend") args.backends.push(...parseBackends(take()));
    else if (flag === "--json") args.json = true;
    else if (flag === "--help" || flag === "-h") args.help = true;
  }
  args.repoRoot = path.resolve(cwd, args.repoRoot);
  args.file = path.resolve(cwd, args.file);
  args.scanRoots = [...new Set(args.scanRoots.map((root) => root.trim()).filter(Boolean))];
  args.backends = args.backends.length ? [...new Set(args.backends)] : [...ALL_BACKENDS];
  return args;
}

function parseBackends(value: string): RetrievalBackend[] {
  const trimmed = value.trim().toLowerCase();
  if (trimmed === "all" || trimmed === "both") return [...ALL_BACKENDS];
  return trimmed
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean)
    .map((item) => {
      if (item !== "bm25" && item !== "sqlite") {
        throw new Error(`Unknown backend '${item}' (use bm25, sqlite or all)`);
      }
      return normalizeRetrievalBackend(item);
    });
}

function printHelp(): void {
  console.log(`Evaluate grounded answer text against required and forbidden patterns.

Usage:
  npm run eval:answers -- [options]

Options:
  -f, --file <path>           Answer case JSON file (default: tools/grounding/eval/answer-set.json)
  --repo-root <path>          Repository root to answer from (skips workspace config)
  --scan-root <path>          Scan root relative to repo root (repeatable)
  --backend <bm25|sqlite|all> Backend(s) to run every case on (repeatable; default: all)
  --json                      Print machine-readable JSON
  -h, --help                  Show help

Case fields: id, question, origin, responseMode (auto|fast|curate, default auto),
expectedCitationPathPatterns, requiredAnswerPatterns, forbiddenAnswerPatterns.
Patterns are JavaScript regular expressions, matched case-insensitively.
`);
}

export async function loadAnswerCases(filePath: string): Promise<LoadedAnswerCases> {
  const absolute = path.resolve(filePath);
  const parsed = JSON.parse(await fs.readFile(absolute, "utf8")) as unknown;
  const envelope = Array.isArray(parsed) ? { cases: parsed } : asObject(parsed, "Answer case file");
  const sourceCases = (envelope as Record<string, unknown>).cases;
  if (!Array.isArray(sourceCases) || !sourceCases.length) {
    throw new Error(`No cases found in ${absolute}`);
  }
  const cases = sourceCases.map(normalizeCase);
  const duplicate = cases.find(
    (testCase, index) => cases.findIndex((other) => other.id === testCase.id) !== index,
  );
  if (duplicate) throw new Error(`Duplicate answer case id '${duplicate.id}'`);
  return {
    absolute,
    description: normalizeString((envelope as Record<string, unknown>).description),
    cases,
  };
}

function normalizeCase(item: unknown, index: number): AnswerEvalCase {
  const raw = asObject(item, `Case ${index + 1}`);
  const id = normalizeString(raw.id) || `case-${index + 1}`;
  const question = normalizeString(raw.question);
  if (!question) throw new Error(`Answer case '${id}' is missing question`);
  const responseMode = normalizeString(raw.responseMode) || "auto";
  if (responseMode !== "auto" && responseMode !== "fast" && responseMode !== "curate") {
    throw new Error(`Answer case '${id}' responseMode must be auto, fast or curate`);
  }
  const requiredAnswerPatterns = normalizePatterns(raw.requiredAnswerPatterns, id);
  const forbiddenAnswerPatterns = normalizePatterns(raw.forbiddenAnswerPatterns, id);
  if (!requiredAnswerPatterns.length && !forbiddenAnswerPatterns.length) {
    throw new Error(`Answer case '${id}' needs requiredAnswerPatterns or forbiddenAnswerPatterns`);
  }
  return {
    id,
    question,
    origin: normalizeString(raw.origin),
    responseMode,
    expectedCitationPathPatterns: normalizeStrings(raw.expectedCitationPathPatterns),
    requiredAnswerPatterns,
    forbiddenAnswerPatterns,
  };
}

function normalizePatterns(value: unknown, id: string): string[] {
  const patterns = normalizeStrings(value);
  for (const pattern of patterns) {
    try {
      new RegExp(pattern, "i");
    } catch (error) {
      throw new Error(
        `Answer case '${id}' has an invalid pattern /${pattern}/: ${(error as Error).message}`,
      );
    }
  }
  return patterns;
}

/** Every reason the answer fails the case; empty when it passes. */
export function checkAnswer(
  testCase: Pick<
    AnswerEvalCase,
    "expectedCitationPathPatterns" | "requiredAnswerPatterns" | "forbiddenAnswerPatterns"
  >,
  result: Pick<GroundedAnswerResult, "answer" | "abstained" | "citations">,
): string[] {
  const problems: string[] = [];
  if (result.abstained) problems.push("abstained");
  const cited = result.citations.map((citation) => citation.path.toLowerCase());
  for (const pattern of testCase.expectedCitationPathPatterns) {
    if (!cited.some((citedPath) => citedPath.includes(pattern.toLowerCase()))) {
      problems.push(`no citation matches ${pattern}`);
    }
  }
  for (const pattern of testCase.requiredAnswerPatterns) {
    if (!new RegExp(pattern, "i").test(result.answer)) problems.push(`answer lacks /${pattern}/`);
  }
  for (const pattern of testCase.forbiddenAnswerPatterns) {
    if (new RegExp(pattern, "i").test(result.answer)) {
      problems.push(`answer contains forbidden /${pattern}/`);
    }
  }
  return problems;
}

export async function evaluateAnswers(options: {
  loaded: LoadedAnswerCases;
  repoRoot: string;
  scanRoots?: string[];
  /** The active workspace: its scan roots and domain vocabulary apply, as through MCP. */
  workspace?: WorkspaceContext;
  backends: RetrievalBackend[];
}): Promise<AnswerEvalSummary> {
  const { loaded, repoRoot, backends, workspace } = options;
  const scanRoots = options.scanRoots?.length
    ? options.scanRoots
    : workspace
      ? [...workspace.scanRoots]
      : undefined;
  const results: AnswerCaseResult[] = [];
  for (const backend of backends) {
    const service = createGroundingApplicationService(
      workspace ? { workspace, backend } : { repoRoot, scanRoots, backend },
    );
    // Rebuild from the current bytes: a stale index would grade an old answer.
    await service.refresh(backend);
    for (const testCase of loaded.cases) {
      const result = await service.answer({
        question: testCase.question,
        responseMode: testCase.responseMode,
        strict: true,
        backend,
      });
      const problems = checkAnswer(testCase, result);
      results.push({
        id: testCase.id,
        backend,
        passed: problems.length === 0,
        problems,
        abstained: result.abstained,
        citations: [...new Set(result.citations.map((citation) => citation.path))],
        answer: result.answer,
      });
    }
  }
  const failedRuns = results.filter((result) => !result.passed).length;
  return {
    description: loaded.description,
    file: loaded.absolute,
    repoRoot,
    scanRoots: scanRoots || [],
    backends,
    totalRuns: results.length,
    failedRuns,
    passed: failedRuns === 0,
    results,
  };
}

export function formatAnswerReport(summary: AnswerEvalSummary): string {
  const lines = [
    "# Answer Evaluation",
    `Case file: ${summary.file}`,
    `Repository root: ${summary.repoRoot}`,
    `Scan roots: ${summary.scanRoots.join(", ") || "(defaults)"}`,
    `Backends: ${summary.backends.join(", ")}`,
  ];
  if (summary.description) lines.push(`Description: ${summary.description}`);
  lines.push("");
  for (const result of summary.results) {
    lines.push(
      `- ${result.passed ? "PASS" : "FAIL"} [${result.backend}] ${result.id}${
        result.passed ? "" : `: ${result.problems.join("; ")}`
      }`,
    );
    if (!result.passed) {
      lines.push(`    answer: ${result.answer.replace(/\s+/g, " ").slice(0, 600)}`);
    }
  }
  lines.push(
    "",
    `${summary.totalRuns - summary.failedRuns}/${summary.totalRuns} answer checks passed: ${
      summary.passed ? "PASS" : "FAIL"
    }`,
  );
  return `${lines.join("\n")}\n`;
}

async function runCli(): Promise<void> {
  const args = parseAnswerEvalArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    return;
  }
  const loaded = await loadAnswerCases(args.file);
  // Without explicit repository arguments, answer from the active workspace so
  // its scan roots and domain vocabulary apply (matching the MCP server).
  let workspace: WorkspaceContext | undefined;
  if (!args.repoRootExplicit && !args.scanRoots.length) {
    try {
      workspace = await loadWorkspaceContext({ repoRoot: args.repoRoot });
    } catch {
      workspace = undefined;
    }
  }
  const summary = await evaluateAnswers({
    loaded,
    workspace,
    repoRoot: workspace ? workspace.realRepoRoot : args.repoRoot,
    scanRoots: args.scanRoots,
    backends: args.backends,
  });
  if (args.json) console.log(JSON.stringify(summary, null, 2));
  else process.stdout.write(formatAnswerReport(summary));
  process.exitCode = summary.passed ? 0 : 1;
}

function normalizeStrings(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.map(normalizeString).filter(Boolean))];
}

function normalizeString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function asObject(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be a JSON object`);
  }
  return value as Record<string, unknown>;
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
if (isMain) {
  runCli().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
