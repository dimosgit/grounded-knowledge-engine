import assert from "node:assert/strict";
import { formatAnswerEvidence } from "../../packages/contracts/src/grounding.js";
import { answerGrounded } from "./answer-service.js";
import type { IndexedDocument, SearchArgs, SearchHit, SearchResult } from "./types.js";

function document(overrides: Partial<IndexedDocument> = {}): IndexedDocument {
  return {
    id: 1,
    relPath: "kb/topics/capture-routing.md",
    title: "Capture Routing",
    track: "knowledge",
    module: "capture",
    sourceKind: "kb-topic",
    frontmatter: {},
    body: "# Capture Routing\n\n## Summary\n\nRoutes reliable captures into the correct project.",
    isArchive: false,
    ...overrides,
  };
}

function hit(index: number, overrides: Partial<SearchHit> = {}): SearchHit {
  return {
    path: `kb/topics/evidence-${index}.md`,
    score: 20 - index,
    lineNumber: index + 1,
    endLine: index + 2,
    title: `Evidence ${index}`,
    sourceKind: "kb-topic",
    track: "knowledge",
    module: "capture",
    snippet: `Grounded evidence ${index} explains reliable capture routing.`,
    matchedTokens: ["capture", "routing"],
    context: [],
    ...overrides,
  };
}

function result(hits: SearchHit[]): SearchResult {
  return {
    query: "capture routing",
    mode: "generic",
    backend: "bm25",
    queryTokens: ["capture", "routing"],
    filters: { track: null, module: null, includeArchive: false },
    retrieval: { maxPerPath: 2 },
    metrics: { latencyMs: 4.25, cache: { hit: false, ttlMs: 1000 } },
    signals: {
      tokenCoverage: hits.length ? 1 : 0,
      uniqueSources: new Set(hits.map((item) => item.path)).size,
      topScore: hits[0]?.score || 0,
      dominantSourceShare: hits.length ? 1 / hits.length : 1,
    },
    hitCount: hits.length,
    hits,
  };
}

function clock(): () => number {
  let value = 0;
  return () => (value += 2);
}

async function testNoEvidenceAndForwarding(): Promise<void> {
  let received: (SearchArgs & { backend?: unknown }) | null = null;
  const answer = await answerGrounded(
    {
      question: "Where should this be captured?",
      mode: "generic",
      track: "knowledge",
      module: "capture",
      backend: "sqlite",
      limit: 99,
      debug: true,
      debugTopN: 8,
    },
    {
      search: async (args) => {
        received = args;
        return result([]);
      },
      listDocuments: async () => [],
      now: clock(),
    },
  );

  assert.equal(answer.abstained, true);
  assert.equal(answer.sourceTier, "no-local-evidence");
  assert.equal(answer.gate.pass, false);
  assert.deepEqual(answer.citations, []);
  assert.equal(answer.confidence.label, "ungrounded");
  assert.equal(answer.confidence.score, null);
  assert.equal(formatAnswerEvidence(answer).rating, "Evidence confidence · N/A · Ungrounded");
  assert.deepEqual(answer.tokenUsage, {
    kind: "estimate",
    scope: "gke-visible-text",
    requestTokens: 8,
    evidenceTokens: 0,
    answerTokens: 26,
    totalTokens: 34,
    method: "characters-divided-by-4",
  });
  assert.ok(received);
  const forwarded = received as SearchArgs & { backend?: unknown };
  assert.equal(forwarded.limit, 30);
  assert.equal(forwarded.track, "knowledge");
  assert.equal(forwarded.module, "capture");
  assert.equal(forwarded.backend, "sqlite");
  assert.equal(forwarded.context, 1);
}

async function testEvidenceGate(): Promise<void> {
  const evidence = [hit(0), hit(1), hit(2, { path: "kb/topics/evidence-1.md" })];
  const answer = await answerGrounded(
    { question: "Explain capture routing", responseMode: "curate", strict: true },
    {
      search: async () => result(evidence),
      listDocuments: async () => [],
      now: clock(),
    },
  );

  assert.equal(answer.abstained, false);
  assert.equal(answer.gate.pass, true);
  assert.equal(answer.confidence.label, "high");
  assert.equal(answer.citations.length, 3);
  assert.match(answer.answer, /Grounded evidence 0/);
  assert.ok(answer.tokenUsage.evidenceTokens > 0);
  assert.equal(
    answer.tokenUsage.totalTokens,
    answer.tokenUsage.requestTokens +
      answer.tokenUsage.evidenceTokens +
      answer.tokenUsage.answerTokens,
  );

  const weak = result([hit(0)]);
  weak.signals = {
    tokenCoverage: 0.2,
    uniqueSources: 1,
    topScore: 6,
    dominantSourceShare: 1,
  };
  const strictAnswer = await answerGrounded(
    { question: "Explain a weak match", responseMode: "curate" },
    { search: async () => weak, listDocuments: async () => [], now: clock() },
  );
  const permissiveAnswer = await answerGrounded(
    { question: "Explain a weak match", responseMode: "curate", strict: false },
    { search: async () => weak, listDocuments: async () => [], now: clock() },
  );
  assert.equal(strictAnswer.abstained, true);
  assert.match(strictAnswer.answer, /withheld/);
  assert.equal(permissiveAnswer.abstained, false);
  assert.equal(
    formatAnswerEvidence(strictAnswer).sources,
    "Matches only · kb/topics/evidence-0.md:1",
  );
  assert.equal(formatAnswerEvidence(permissiveAnswer).rating, "Evidence confidence · 29/100 · Low");
  const moderate = result([hit(0), hit(1)]);
  moderate.signals = { ...moderate.signals, topScore: 10, tokenCoverage: 0.6 };
  const partial = await answerGrounded(
    { question: "Explain a partial match", responseMode: "curate", strict: false },
    { search: async () => moderate, listDocuments: async () => [], now: clock() },
  );
  assert.equal(formatAnswerEvidence(partial).rating, "Evidence confidence · 60/100 · Medium");
  assert.match(partial.confidence.rationale, /Verify/);
}

async function testDirectExtractiveAnswer(): Promise<void> {
  const transportDocument = document({
    relPath: "demo-kb/topics/mcp-source-transports.md",
    title: "MCP Source Notes: Transports",
    body: [
      "# MCP Source Notes: Transports",
      "",
      "Two transports are built in:",
      "- **stdio** communicates over standard input/output streams — the natural fit for command-line tools and local process integrations.",
      "- **HTTP with SSE** streams server-to-client over Server-Sent Events while the client posts requests over HTTP — suited to networked or restricted-network setups.",
    ].join("\n"),
  });
  const evidence = [
    hit(0, {
      path: transportDocument.relPath,
      title: transportDocument.title,
      snippet: "The transport layer carries messages between client and server.",
      matchedTokens: ["stdio", "http", "sse"],
    }),
    hit(1, { matchedTokens: ["stdio", "http", "sse"] }),
    hit(2, { matchedTokens: ["stdio", "http", "sse"] }),
  ];
  const transportResult = result(evidence);
  transportResult.queryTokens = ["stdio", "http", "sse"];
  transportResult.signals = {
    tokenCoverage: 1,
    uniqueSources: 3,
    topScore: 20,
    dominantSourceShare: 1 / 3,
  };
  const direct = await answerGrounded(
    {
      question:
        "According to MCP Source Notes: Transports, how does stdio differ from HTTP with SSE?",
      responseMode: "curate",
    },
    {
      search: async () => transportResult,
      listDocuments: async () => [transportDocument],
      now: clock(),
    },
  );

  assert.deepEqual(
    direct.citations.slice(0, 2).map(({ line }) => line),
    [4, 5],
  );
  assert.ok(direct.citations.some(({ path }) => path === "kb/topics/evidence-1.md"));
  assert.equal(
    direct.answer,
    [
      "- stdio: standard input/output for command-line tools and local process integrations.",
      "- HTTP with SSE: server-to-client events plus HTTP requests for networked or restricted-network setups.",
    ].join("\n"),
  );
}

async function testLowConfidenceSkipsExtraction(): Promise<void> {
  const transportDocument = document({
    relPath: "demo-kb/topics/mcp-source-transports.md",
    title: "MCP Source Notes: Transports",
    body: [
      "# MCP Source Notes: Transports",
      "",
      "- **stdio** communicates over standard input/output streams.",
      "- **HTTP with SSE** streams server-to-client over Server-Sent Events.",
    ].join("\n"),
  });
  const weak = result([
    hit(0, {
      path: transportDocument.relPath,
      title: transportDocument.title,
      score: 2,
      matchedTokens: ["stdio"],
    }),
  ]);
  weak.queryTokens = ["stdio", "http", "sse", "latency", "budget"];
  weak.signals = { tokenCoverage: 0.2, uniqueSources: 1, topScore: 2, dominantSourceShare: 1 };
  const answer = await answerGrounded(
    {
      question:
        "According to MCP Source Notes: Transports, how does stdio differ from HTTP with SSE?",
      responseMode: "curate",
      strict: false,
    },
    {
      search: async () => weak,
      listDocuments: async () => [transportDocument],
      now: clock(),
    },
  );

  assert.equal(answer.abstained, false);
  assert.equal(answer.confidence.label, "low");
  // Weak evidence is cited where it was found, never quoted line by line.
  assert.deepEqual(answer.citations, [{ path: transportDocument.relPath, line: 1, score: 2 }]);
  assert.doesNotMatch(answer.answer, /standard input\/output/);
}

async function testWikiLinksRenderAsLabels(): Promise<void> {
  const threatModel = document({
    relPath: "demo-kb/sources/transport-review/Tunnel threat model.md",
    title: "Tunnel threat model",
    body: [
      "# Tunnel threat model",
      "",
      "- The [[Streamable HTTP|HTTP bridge]] is read-only; writes stay in [[stdio transport]].",
      "- Tunnels close after each session, see ![[Rollback plan#Steps]].",
    ].join("\n"),
  });
  const evidence = [0, 1, 2].map((index) =>
    hit(index, {
      path: threatModel.relPath,
      title: threatModel.title,
      matchedTokens: ["tunnel", "bridge", "writes"],
    }),
  );
  const searchResult = result(evidence);
  searchResult.queryTokens = ["tunnel", "bridge", "writes"];
  searchResult.signals = {
    tokenCoverage: 1,
    uniqueSources: 3,
    topScore: 20,
    dominantSourceShare: 1 / 3,
  };
  const answer = await answerGrounded(
    {
      question: "According to Tunnel threat model, does the bridge allow writes?",
      responseMode: "curate",
    },
    { search: async () => searchResult, listDocuments: async () => [threatModel], now: clock() },
  );
  assert.doesNotMatch(answer.answer, /\[\[|\]\]/);
  assert.match(answer.answer, /HTTP bridge is read-only; writes stay in stdio transport\./);
}

async function testFocusedCanonicalAnswer(): Promise<void> {
  const demoCard = document({
    relPath: "demo-kb/topics/demo-card.md",
    title: "Demo Card",
    body: [
      "# Demo Card",
      "",
      "- Status: Ready for review.",
      "- Owner: Operator Cockpit.",
      "- Next step: Open Capture review.",
    ].join("\n"),
  });
  const focusedHit = hit(0, {
    path: demoCard.relPath,
    title: demoCard.title,
    snippet: "Status: Ready for review.",
    matchedTokens: ["demo", "card", "status"],
    score: 8,
  });
  const focusedResult = result([focusedHit]);
  focusedResult.queryTokens = ["demo", "card", "status"];
  focusedResult.signals = {
    tokenCoverage: 1,
    uniqueSources: 1,
    topScore: 8,
    dominantSourceShare: 1,
  };

  const answer = await answerGrounded(
    { question: "What is the Demo Card status?", responseMode: "curate" },
    {
      search: async () => focusedResult,
      listDocuments: async () => [demoCard],
      now: clock(),
    },
  );

  assert.equal(answer.abstained, false);
  assert.equal(answer.gate.pass, true);
  assert.equal(answer.answer, "- Status: Ready for review.");
  assert.match(answer.confidence.rationale, /Direct match/);
}

async function testNamedVaultNoteAnswer(): Promise<void> {
  const threatModel = document({
    relPath: "kb/sources/transport-review/Tunnel threat model.md",
    title: "Tunnel threat model",
    body: [
      "# Tunnel threat model",
      "",
      "- Loopback only, plus a long random API key.",
      "- The bridge is read-only; writes stay local.",
    ].join("\n"),
  });
  const namedHit = hit(0, {
    path: threatModel.relPath,
    title: threatModel.title,
    sourceKind: "doc",
    snippet: "Loopback only, plus a long random API key.",
    matchedTokens: ["tunnel", "threat", "model"],
    score: 9,
  });
  const namedResult = result([namedHit]);
  namedResult.queryTokens = ["tunnel", "threat", "model"];
  namedResult.signals = { tokenCoverage: 1, uniqueSources: 1, topScore: 9, dominantSourceShare: 1 };
  const named = await answerGrounded(
    { question: "What is in the tunnel threat model?", responseMode: "curate" },
    { search: async () => namedResult, listDocuments: async () => [threatModel], now: clock() },
  );
  assert.equal(named.abstained, false);
  assert.equal(named.gate.pass, true);

  // Sharing one title word is not naming the note: the strict gate still applies.
  const vagueResult = result([{ ...namedHit, matchedTokens: ["tunnel"] }]);
  vagueResult.queryTokens = ["tunnel", "budget", "approved"];
  vagueResult.signals = {
    tokenCoverage: 0.33,
    uniqueSources: 1,
    topScore: 9,
    dominantSourceShare: 1,
  };
  const vague = await answerGrounded(
    { question: "Who approved the tunnel budget?", responseMode: "curate" },
    { search: async () => vagueResult, listDocuments: async () => [threatModel], now: clock() },
  );
  assert.equal(vague.abstained, true);
}

async function testFocusedCanonicalAnswerRequiresTheTopHit(): Promise<void> {
  const topResult = result([
    hit(0, {
      title: "Unknown Procedure Abstention Boundary",
      path: "kb/topics/abstention-boundary.md",
      matchedTokens: ["missing", "zephyr", "procedure", "inferred", "similar", "project"],
      score: 20,
    }),
    hit(1, {
      title: "Zephyr Active Procedure",
      path: "kb/topics/zephyr-active-procedure.md",
      matchedTokens: ["zephyr", "procedure"],
      score: 12,
    }),
  ]);
  topResult.queryTokens = ["missing", "zephyr", "procedure", "inferred", "similar", "project"];
  topResult.signals = {
    tokenCoverage: 1,
    uniqueSources: 2,
    topScore: 20,
    dominantSourceShare: 0.5,
  };

  const answer = await answerGrounded(
    {
      question: "May a missing Zephyr-Null procedure be inferred from a similar project?",
      responseMode: "curate",
    },
    { search: async () => topResult, listDocuments: async () => [], now: clock() },
  );

  assert.equal(answer.abstained, true);
  assert.equal(answer.gate.thresholds.minHits, 3);
}

/**
 * Two unrelated records share vocabulary. The top-ranked record answers the
 * question; a weakly ranked record shares one title word with it. The answer
 * must quote the record the evidence supports, never the weak neighbour.
 */
function crossProjectFixture(): {
  program: IndexedDocument;
  redesign: IndexedDocument;
  searchResult: SearchResult;
} {
  const program = document({
    relPath: "kb/projects/operations-program/project.md",
    title: "Operations Program 2026",
    sourceKind: "doc",
    body: [
      "# Operations Program 2026",
      "",
      "## Last meaningful change",
      "",
      "- Harbor scheduler pilot: decided to run the pilot on simulated bookings; Mira owns the test cases.",
      "- Harbor scheduler pilot: still open is the session date; Theo owns the date.",
      "- Office move: decided to keep the second floor.",
    ].join("\n"),
  });
  const redesign = document({
    relPath: "kb/sources/crane-redesign/review.md",
    title: "Harbor Crane Redesign Review",
    sourceKind: "doc",
    body: [
      "# Harbor Crane Redesign Review",
      "",
      "- Redesign the harbor process, not the code.",
      "- Who pays for the harbor crane trial is still open.",
      "- Pin the crane controller firmware version.",
    ].join("\n"),
  });
  const searchResult = result([
    hit(0, {
      path: program.relPath,
      title: program.title,
      lineNumber: 5,
      score: 58,
      matchedTokens: ["harbor", "scheduler", "pilot", "decided", "open", "owns"],
    }),
    hit(1, {
      path: program.relPath,
      title: program.title,
      lineNumber: 6,
      score: 55,
      matchedTokens: ["harbor", "scheduler", "pilot", "open", "owns"],
    }),
    hit(2, {
      path: "kb/topics/meeting-notes.md",
      title: "Meeting Notes",
      score: 21,
      matchedTokens: ["owns"],
    }),
    hit(3, {
      path: redesign.relPath,
      title: redesign.title,
      lineNumber: 3,
      score: 20,
      matchedTokens: ["harbor", "open"],
    }),
  ]);
  searchResult.queryTokens = ["harbor", "scheduler", "pilot", "decided", "open", "owns"];
  searchResult.signals = {
    tokenCoverage: 1,
    uniqueSources: 3,
    topScore: 58,
    dominantSourceShare: 0.5,
  };
  return { program, redesign, searchResult };
}

async function testAnswerQuotesTheSupportedRecord(): Promise<void> {
  const { program, redesign, searchResult } = crossProjectFixture();
  const answer = await answerGrounded(
    {
      question: "Harbor scheduler pilot: what is decided, what is open, and who owns what?",
      responseMode: "curate",
    },
    {
      search: async () => searchResult,
      listDocuments: async () => [redesign, program],
      now: clock(),
    },
  );

  assert.equal(answer.abstained, false);
  assert.match(answer.answer, /Mira owns the test cases/);
  assert.match(answer.answer, /Theo owns the date/);
  assert.doesNotMatch(answer.answer, /crane|Redesign the harbor process/i);
}

async function testNamedRecordStillWinsWhenAskedFor(): Promise<void> {
  const { program, redesign, searchResult } = crossProjectFixture();
  const answer = await answerGrounded(
    {
      question: "According to the Harbor Crane Redesign Review, who pays for the trial?",
      responseMode: "curate",
    },
    {
      search: async () => searchResult,
      listDocuments: async () => [program, redesign],
      now: clock(),
    },
  );

  assert.match(answer.answer, /Who pays for the harbor crane trial is still open/);
  assert.doesNotMatch(answer.answer, /Mira|Theo/);
}

/**
 * A long project log mixes subjects. Bullet lines elsewhere in the record share
 * words with the question; only the cited paragraph may be quoted. Hit lines
 * are file-relative, so the frontmatter offset must be honoured.
 */
async function testLongRecordQuotesOnlyCitedLines(): Promise<void> {
  const filler = Array.from(
    { length: 40 },
    (_, index) => `- Session ${index}: workshop deck review is open; the owner owns slides.`,
  );
  const bodyLines = [
    "# Operations Program 2026",
    "",
    "## Delivery checklist",
    "",
    ...filler,
    "",
    "## Last meaningful change",
    "",
    "2026-11-09 — Harbor scheduler pilot: decided to run on simulated bookings; Mira owns the test cases; the session date is still open.",
    "",
    "2026-11-02 — Office move: decided to keep the second floor.",
  ];
  const record = document({
    relPath: "kb/projects/operations-program/project.md",
    title: "Operations Program 2026",
    sourceKind: "doc",
    body: bodyLines.join("\n"),
    bodyLineOffset: 6,
  });
  const citedBodyIndex = bodyLines.findIndex((line) => line.includes("Harbor scheduler pilot"));
  const searchResult = result([
    hit(0, {
      path: record.relPath,
      title: record.title,
      lineNumber: citedBodyIndex + 1 + 6,
      score: 40,
      matchedTokens: ["harbor", "scheduler", "pilot", "session", "open", "owns"],
    }),
    hit(1, { score: 18, matchedTokens: ["session"] }),
    hit(2, { score: 17, matchedTokens: ["owns"] }),
  ]);
  searchResult.queryTokens = ["harbor", "scheduler", "pilot", "session", "open", "owns"];
  searchResult.signals = {
    tokenCoverage: 1,
    uniqueSources: 3,
    topScore: 40,
    dominantSourceShare: 1 / 3,
  };

  const answer = await answerGrounded(
    {
      question: "Harbor scheduler pilot session: what is open and who owns what?",
      responseMode: "curate",
    },
    {
      search: async () => searchResult,
      listDocuments: async () => [record],
      now: clock(),
    },
  );

  assert.match(answer.answer, /Mira owns the test cases/);
  assert.doesNotMatch(answer.answer, /workshop deck|Office move/);
  assert.equal(answer.citations[0]?.line, citedBodyIndex + 1 + 6);
}

async function testFastTermAndTopicPaths(): Promise<void> {
  let searchCalls = 0;
  const documents = [
    document({
      relPath: "kb/terms/MCP.md",
      title: "MCP",
      bodyLineOffset: 4,
      body: "# MCP\n\n## Definition\n\nModel Context Protocol.",
    }),
    document({
      relPath: "kb/topics/capture-routing in domain.md",
      title: "Capture Routing in Domain",
    }),
  ];
  const dependencies = {
    search: async () => {
      searchCalls += 1;
      return result([]);
    },
    listDocuments: async () => documents,
    now: clock(),
  };

  const termAnswer = await answerGrounded(
    { question: "What is MCP in Domain?", responseMode: "fast" },
    dependencies,
  );
  assert.equal(termAnswer.fastPath.strategy, "term-note");
  assert.equal(termAnswer.fastPath.alreadyCaptured, true);
  assert.equal(termAnswer.sourceTier, "exact-term");
  assert.equal(termAnswer.citations[0]?.path, "kb/terms/MCP.md");
  assert.equal(termAnswer.citations[0]?.line, 9);
  assert.equal(termAnswer.evidence[0]?.lineNumber, 9);
  assert.equal(formatAnswerEvidence(termAnswer).rating, "Evidence confidence · 94/100 · High");

  const topicAnswer = await answerGrounded(
    { question: "What is capture-routing in Domain?", responseMode: "auto" },
    dependencies,
  );
  assert.equal(topicAnswer.fastPath.strategy, "topic-note");
  assert.equal(topicAnswer.sourceTier, "exact-topic");
  assert.equal(topicAnswer.citations[0]?.line, 5);
  assert.equal(formatAnswerEvidence(topicAnswer).rating, "Evidence confidence · 91/100 · High");
  assert.equal(topicAnswer.evidence[0]?.module, "capture");
  assert.equal(searchCalls, 0);
}

/** The reply carries whole passages: a single line often lacks the fact asked for. */
async function testReplyCarriesThePassage(): Promise<void> {
  const evidence = [hit(0), hit(1), hit(2), hit(3)];
  const ask = (extra: Partial<SearchResult>, signals?: SearchResult["signals"]) =>
    answerGrounded(
      { question: "Explain capture routing", responseMode: "curate", strict: true },
      {
        search: async () => ({
          ...result(evidence),
          ...extra,
          ...(signals ? { signals } : {}),
        }),
        listDocuments: async () => [],
        passageText: (found) => `Whole passage of ${found.path}\n\nwith a second line`,
        now: clock(),
      },
    );
  const passageOf = (answer: string, index: number) =>
    answer.includes(
      `${evidence[index]!.path}:${evidence[index]!.lineNumber}\n> Whole passage of ${evidence[index]!.path}\n>\n> with a second line`,
    );

  const byWords = await ask({});
  const [ownPart, nextPart] = byWords.answer.split(/Next closest passages.*:/);
  assert.ok(passageOf(ownPart!, 0) && !passageOf(ownPart!, 1));
  assert.ok(passageOf(nextPart!, 1) && passageOf(nextPart!, 2) && !passageOf(nextPart!, 3));

  const judged = await ask({ answerLikelihood: 0.95 });
  assert.ok(judged.answer.startsWith(evidence[0]!.path), "nothing before the approved passage");
  assert.ok(!passageOf(judged.answer.split(/Next closest passages.*:/)[0]!, 1));

  const further = await ask({
    answerLikelihood: 0.95,
    answerPassages: [evidence[0]!, evidence[2]!],
  });
  assert.ok(further.answer.startsWith(evidence[0]!.path));
  assert.ok(passageOf(further.answer.split(/Next closest passages.*:/)[1]!, 2));

  // A code block that a passage opens or closes does not swallow the text after it.
  const quoted = async (text: string) =>
    (
      await answerGrounded(
        { question: "Explain capture routing", responseMode: "curate", strict: true },
        {
          search: async () => ({ ...result([evidence[0]!]), answerLikelihood: 0.95 }),
          listDocuments: async () => [],
          passageText: () => text,
          now: clock(),
        },
      )
    ).answer
      .split("\n")
      .slice(1)
      .join("\n");
  assert.equal(await quoted("run\n```bash\nls"), "> run\n> ```bash\n> ls\n> ```");
  assert.equal(await quoted("ls\n```\nthen"), "> ```\n> ls\n> ```\n> then");

  const disputed = await ask({ answerLikelihood: 0.8, answerDisputed: true });
  assert.match(disputed.answer, /different numbers/);
  assert.ok(passageOf(disputed.answer, 0) && passageOf(disputed.answer, 1));

  const refused = await ask({ answerLikelihood: 0.2 });
  assert.equal(refused.abstained, true);
  assert.deepEqual(
    [0, 1, 2, 3].map((index) => passageOf(refused.answer, index)),
    [true, true, true, false],
    "after a refusal the reader has to judge, so three are shown",
  );
}

async function main(): Promise<void> {
  await testReplyCarriesThePassage();
  await testNoEvidenceAndForwarding();
  await testEvidenceGate();
  await testDirectExtractiveAnswer();
  await testLowConfidenceSkipsExtraction();
  await testWikiLinksRenderAsLabels();
  await testFocusedCanonicalAnswer();
  await testNamedVaultNoteAnswer();
  await testFocusedCanonicalAnswerRequiresTheTopHit();
  await testAnswerQuotesTheSupportedRecord();
  await testNamedRecordStillWinsWhenAskedFor();
  await testLongRecordQuotesOnlyCitedLines();
  await testFastTermAndTopicPaths();
  console.log("Grounded answer service tests passed.");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
