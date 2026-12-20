#!/usr/bin/env node
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadWorkspaceContext } from "../workspaces/config.js";
import {
  checkAnswer,
  evaluateAnswers,
  formatAnswerReport,
  loadAnswerCases,
  parseAnswerEvalArgs,
} from "./evaluate-answers.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EVAL_DIR = path.join(__dirname, "eval");
const FIXTURE_KB = path.join(EVAL_DIR, "workspace-fixtures", "kb");
const CASE_FILE = path.join(EVAL_DIR, "answer-set.json");
const RECORD = path.join("topics", "harbor-lane-courier-switch.md");
const STALE_RECORD = path.join(EVAL_DIR, "answer-fixtures", "harbor-lane-courier-switch.stale.md");

async function main(): Promise<void> {
  testArgumentParsing();
  await testCaseValidation();
  await testPatternChecks();
  await testStaleRecordFailsAndFixedRecordPasses();
  await testWorkspaceModesAndReport();
  console.log("Answer evaluator tests passed.");
}

function testArgumentParsing(): void {
  const defaults = parseAnswerEvalArgs([], "/work");
  assert.deepEqual(defaults.backends, ["bm25", "sqlite"]);
  assert.equal(defaults.repoRoot, "/work");
  assert.equal(defaults.repoRootExplicit, false);
  const explicit = parseAnswerEvalArgs(
    ["--backend=sqlite", "--repo-root", "fixtures", "--scan-root", "kb", "--json"],
    "/work",
  );
  assert.deepEqual(explicit.backends, ["sqlite"]);
  assert.equal(explicit.repoRoot, "/work/fixtures");
  assert.equal(explicit.repoRootExplicit, true);
  assert.deepEqual(explicit.scanRoots, ["kb"]);
  assert.equal(explicit.json, true);
  assert.deepEqual(parseAnswerEvalArgs(["--backend", "all"]).backends, ["bm25", "sqlite"]);
  assert.throws(() => parseAnswerEvalArgs(["--backend", "vector"]), /Unknown backend/);
}

async function testCaseValidation(): Promise<void> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "gke-answer-cases-"));
  try {
    const file = path.join(directory, "cases.json");
    const write = (cases: unknown[]) =>
      fs.writeFile(file, `${JSON.stringify({ cases })}\n`, "utf8");

    await write([{ id: "x", question: "q", requiredAnswerPatterns: ["a"] }]);
    const loaded = await loadAnswerCases(file);
    assert.equal(loaded.cases[0].responseMode, "auto");
    assert.deepEqual(loaded.cases[0].forbiddenAnswerPatterns, []);

    await write([{ id: "x", question: "q" }]);
    await assert.rejects(() => loadAnswerCases(file), /needs requiredAnswerPatterns/);
    await write([{ id: "x", question: "q", requiredAnswerPatterns: ["("] }]);
    await assert.rejects(() => loadAnswerCases(file), /invalid pattern/);
    await write([{ id: "x", requiredAnswerPatterns: ["a"] }]);
    await assert.rejects(() => loadAnswerCases(file), /missing question/);
    await write([
      { id: "x", question: "q", requiredAnswerPatterns: ["a"] },
      { id: "x", question: "r", requiredAnswerPatterns: ["b"] },
    ]);
    await assert.rejects(() => loadAnswerCases(file), /Duplicate answer case id/);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
}

async function testPatternChecks(): Promise<void> {
  const [netCase] = (await loadAnswerCases(CASE_FILE)).cases;
  const cite = [{ path: "kb/topics/harbor-lane-courier-switch.md" }];
  const check = (answer: string, abstained = false, citations = cite) =>
    checkAnswer(netCase, { answer, abstained, citations } as never);

  assert.deepEqual(
    check(
      "Switching saves a net 285 credits per year after the lost storage rebate. The gross difference of 420 credits per year is not the saving.",
    ),
    [],
    "naming the gross figure as not the saving is allowed",
  );
  assert.match(check("Switching saves 420 credits per year.").join("\n"), /lacks \/\\b285\\b\//);
  assert.match(
    check("Switching saves 420 credits; net 285 after the storage rebate.").join("\n"),
    /forbidden/,
    "the gross figure stated as the saving is forbidden even beside the net figure",
  );
  assert.match(
    check("A 420 credit saving; net 285 after the storage rebate.").join("\n"),
    /forbidden/,
  );
  assert.match(check("STORAGE REBATE gone, 285 net", true).join("\n"), /abstained/);
  assert.match(check("storage rebate 285", false, []).join("\n"), /no citation matches/);
}

/**
 * The regression this gate exists for: the stale record states the gross
 * difference as the saving and leaves the lost rebate as a side fact, so the
 * reply cites the right record yet misses the net figure. Retrieval evals pass
 * on it; the answer eval must fail. The committed (fixed) record must pass.
 */
async function testStaleRecordFailsAndFixedRecordPasses(): Promise<void> {
  const loaded = await loadAnswerCases(CASE_FILE);
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "gke-answer-eval-"));
  try {
    const kb = path.join(directory, "kb");
    await fs.cp(FIXTURE_KB, kb, { recursive: true });

    const fixed = await evaluateAnswers({
      loaded,
      repoRoot: directory,
      scanRoots: ["kb"],
      backends: ["bm25", "sqlite"],
    });
    assert.equal(fixed.totalRuns, loaded.cases.length * 2);
    assert.ok(
      fixed.passed,
      `fixed record must pass: ${JSON.stringify(fixed.results.filter((r) => !r.passed))}`,
    );

    await fs.copyFile(STALE_RECORD, path.join(kb, RECORD));
    const stale = await evaluateAnswers({
      loaded,
      repoRoot: directory,
      scanRoots: ["kb"],
      backends: ["bm25", "sqlite"],
    });
    assert.equal(stale.passed, false, "stale record must fail the answer eval");
    for (const result of stale.results) {
      assert.equal(result.passed, false, `${result.backend}/${result.id} must fail on stale`);
      assert.ok(
        result.citations.includes("kb/topics/harbor-lane-courier-switch.md"),
        `${result.backend}/${result.id}: the stale reply still cites the right record`,
      );
      assert.ok(
        result.problems.some((problem) => problem.includes("285")),
        `${result.backend}/${result.id}: the miss is the absent net figure`,
      );
    }
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
}

/**
 * The CLI answers from the active workspace by default and cases may set any
 * response mode. Both paths must grade the same record the same way, and the
 * report must name each failure with the reply that caused it.
 */
async function testWorkspaceModesAndReport(): Promise<void> {
  const loaded = await loadAnswerCases(CASE_FILE);
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "gke-answer-eval-ws-"));
  try {
    await fs.cp(FIXTURE_KB, path.join(directory, "kb"), { recursive: true });
    const workspace = await loadWorkspaceContext({
      repoRoot: directory,
      scanRoots: ["kb"],
      environment: {},
    });
    for (const responseMode of ["auto", "fast", "curate"] as const) {
      const modeCases = { ...loaded, cases: loaded.cases.map((c) => ({ ...c, responseMode })) };
      const fixed = await evaluateAnswers({
        loaded: modeCases,
        repoRoot: workspace.realRepoRoot,
        workspace,
        backends: ["bm25"],
      });
      assert.deepEqual(fixed.scanRoots, ["kb"]);
      assert.ok(
        fixed.passed,
        `${responseMode}: fixed record must pass: ${JSON.stringify(fixed.results.filter((r) => !r.passed))}`,
      );
    }

    await fs.copyFile(STALE_RECORD, path.join(directory, "kb", RECORD));
    const stale = await evaluateAnswers({
      loaded,
      repoRoot: workspace.realRepoRoot,
      workspace,
      backends: ["bm25"],
    });
    assert.equal(stale.passed, false);
    const report = formatAnswerReport(stale);
    assert.match(report, /^- FAIL \[bm25\] net-figure-not-gross: .*285/m);
    assert.match(report, /^ {4}answer: /m);
    assert.match(report, new RegExp(`0/${stale.totalRuns} answer checks passed: FAIL`));
    const json = JSON.parse(JSON.stringify(stale));
    assert.equal(json.failedRuns, stale.totalRuns);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
