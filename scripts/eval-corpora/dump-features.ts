/**
 * Dump the evidence signals GKE sees for every case of a prepared corpus, with
 * the outcome a good answer policy should reach: answer (the top hit is a
 * correct note) or decline (it is not, or the question has no answer).
 * Used to choose and check the abstention and confidence rule on a dev split.
 *
 *   npx tsx scripts/eval-corpora/dump-features.ts <label> [sqlite|bm25] > features.jsonl
 */
import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import { answerGrounded } from "../../tools/grounding/answer-service.js";
import { getKbRetriever } from "../../tools/grounding/retriever.js";
import { getSqliteKbRetriever } from "../../tools/grounding/sqlite-index.js";
import type { KbRetriever } from "../../tools/grounding/types.js";

const [label, backend = "sqlite"] = process.argv.slice(2);
const root = process.env.GKE_EVAL_CORPORA || path.join(os.homedir(), ".cache", "gke-eval-corpora");
const ws = path.join(root, "ws", label);
const scanRoot = (await fs.stat(path.join(ws, "notes")).catch(() => null)) ? "notes" : "docs";
const cases = JSON.parse(
  await fs.readFile(path.join(root, "cases", `${label}.json`), "utf8"),
).cases;
const options = { repoRoot: ws, scanRoots: [scanRoot] };
const retriever: KbRetriever =
  backend === "bm25" ? await getKbRetriever(options) : await getSqliteKbRetriever(options);

const matches = (p: string, patterns: string[]) =>
  patterns.some((pattern) => p.toLowerCase().includes(pattern.toLowerCase()));

for (const testCase of cases) {
  const expected: string[] = testCase.expectedPathPatterns || [];
  const result = retriever.search({ query: testCase.query, limit: 8, disableCache: true });
  const hits = result.hits;
  const q = result.queryTokens;
  const top = hits[0];
  const second = hits.find((hit) => hit.path !== top?.path);
  const coverageOf = (tokens: string[]) =>
    q.length ? tokens.filter((t) => q.includes(t)).length / q.length : 0;
  const topMissing = top ? q.filter((t) => !top.matchedTokens.includes(t)) : q;
  const answer = await answerGrounded(
    {
      question: testCase.query,
      strict: true,
      responseMode: "curate",
      limit: 8,
      mode: testCase.mode,
    },
    {
      search: async (args) => retriever.search({ ...args, disableCache: true }),
      listDocuments: async (paths) =>
        paths && retriever.getDocumentsByPath
          ? retriever.getDocumentsByPath(paths)
          : retriever.getDocuments(),
      containsTerm: retriever.containsTerm
        ? (text: string) => retriever.containsTerm!(text)
        : undefined,
    },
  );
  process.stdout.write(
    JSON.stringify({
      id: testCase.id,
      category: testCase.category,
      positive: expected.length > 0,
      topCorrect: Boolean(top && matches(top.path, expected)),
      correctInTop5: hits.slice(0, 5).some((hit) => matches(hit.path, expected)),
      queryTokens: q.length,
      topScore: top?.score ?? 0,
      secondScore: second?.score ?? 0,
      margin: top && second ? (top.score - second.score) / top.score : 1,
      topCoverage: top ? coverageOf(top.matchedTokens) : 0,
      bestCoverage: Math.max(0, ...hits.slice(0, 5).map((hit) => coverageOf(hit.matchedTokens))),
      unionCoverage: result.signals.tokenCoverage,
      uniqueSources: result.signals.uniqueSources,
      topMissingInCorpus: topMissing.filter((t) => retriever.containsTerm?.(t)).length,
      topMissingAbsent: topMissing.filter((t) => !retriever.containsTerm?.(t)).length,
      abstained: answer.abstained,
      confidence: answer.confidence.label,
      confidenceScore: answer.confidence.score,
    }) + "\n",
  );
}
