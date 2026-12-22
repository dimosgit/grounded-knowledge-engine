import path from "node:path";
import { performance } from "node:perf_hooks";
import type { EvidenceConfidence } from "../../packages/contracts/src/grounding.js";
import { normalizeScalar, parsePositiveInt } from "./document-core.js";
import { DEFAULT_DOMAIN_PROFILE, resolveModeAlias } from "../workspaces/domain-profile.js";
import type { DomainProfile } from "../workspaces/types.js";
import type { IndexedDocument, SearchArgs, SearchHit, SearchResult } from "./types.js";
import { HIGH_ANSWER_LIKELIHOOD, MIN_ANSWER_LIKELIHOOD } from "./semantic/answer-judge.js";
import { asksForDefinition, foldText, wordStem } from "./word-match.js";

const DEFAULT_LIMIT = 8;
const MAX_LIMIT = 30;
const SIMILARITY_STOPWORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "that",
  "this",
  "from",
  "your",
  "into",
  "when",
  "what",
  "where",
  "which",
  "how",
  "why",
  "are",
  "was",
  "were",
  "can",
  "use",
  "using",
  "local",
  "domain",
  "note",
  "topic",
  "term",
]);

export type AnswerResponseMode = "auto" | "fast" | "curate";

export interface GroundedAnswerInput {
  question?: unknown;
  strict?: boolean;
  responseMode?: unknown;
  limit?: number | string;
  mode?: unknown;
  track?: unknown;
  module?: unknown;
  projectId?: unknown;
  includeArchive?: boolean;
  backend?: unknown;
  debug?: boolean;
  debugTopN?: number | string;
  /**
   * Accept one strongly matching note as enough evidence. For small curated
   * corpora (a team's approved notes) where a fact often lives in one note.
   * Coverage and score floors still apply, and so does the named-term check.
   */
  singleSource?: boolean;
}

export interface GroundedCitation {
  path: string;
  line: number;
  score: number;
}

export type GroundingConfidence = EvidenceConfidence;
type ScoredConfidence = Exclude<GroundingConfidence, { score: null }>;

export interface GroundingGate {
  pass: boolean;
  reasons: string[];
  thresholds: ReturnType<typeof buildGateThresholds> & { minAnswerLikelihood?: number };
  measured: {
    hitCount: number;
    uniqueSources: number;
    tokenCoverage: number;
    topScore: number;
    dominantSourceShare?: number;
    /** Share of the question's words that the best passage contains. */
    topNoteCoverage?: number;
    /** The same share with rare words counting more; decides whether to answer. */
    rarityCoverage?: number;
    /** Present when a local model read the best passages. */
    answerLikelihood?: number;
  };
}

export interface GroundedTokenUsage {
  kind: "estimate";
  scope: "gke-visible-text";
  requestTokens: number;
  evidenceTokens: number;
  answerTokens: number;
  totalTokens: number;
  method: "characters-divided-by-4";
}

export interface GroundedAnswerResult {
  question: string;
  answer: string;
  strict: boolean;
  responseMode: AnswerResponseMode;
  sourceTier: string;
  abstained: boolean;
  confidence: GroundingConfidence;
  gate: GroundingGate;
  citations: GroundedCitation[];
  evidence: SearchHit[];
  search: {
    signals: SearchResult["signals"] | null;
    debug: SearchResult["debug"] | null;
    metrics?: SearchResult["metrics"] | null;
  };
  fastPath: {
    used: boolean;
    alreadyCaptured: boolean;
    mode?: string;
    strategy?: string;
    term?: string;
    topic?: string;
    path?: string;
  };
  timings: {
    retrievalMs: number;
    synthesisMs: number;
    captureMs: null;
    totalMs: number;
  };
  tokenUsage: GroundedTokenUsage;
}

type GroundedAnswerWithoutTokenUsage = Omit<GroundedAnswerResult, "tokenUsage">;

export interface GroundedAnswerDependencies {
  search: (args: SearchArgs & { backend?: unknown }) => Promise<SearchResult>;
  /** All documents, or with `paths` at least those paths (callers still filter). */
  listDocuments: (paths?: readonly string[]) => Promise<IndexedDocument[]>;
  /** Whether any indexed note contains a named term; enables the named-term gate. */
  containsTerm?: (text: string) => boolean | Promise<boolean>;
  /** The whole passage a hit was cut from; the reply then carries it. */
  passageText?: (hit: SearchHit) => string | Promise<string>;
  now?: () => number;
  domain?: DomainProfile;
}

interface AnswerDocument extends IndexedDocument {
  lines: string[];
}

export async function answerGrounded(
  input: GroundedAnswerInput,
  dependencies: GroundedAnswerDependencies,
): Promise<GroundedAnswerResult> {
  const now = dependencies.now || (() => performance.now());
  const startedAt = now();
  const question = normalizeScalar(input.question);
  if (!question) throw new Error("Missing required argument: question");

  const strict = input.strict !== false;
  const responseMode = normalizeResponseMode(input.responseMode);
  const domain = dependencies.domain ?? DEFAULT_DOMAIN_PROFILE;
  const mode = resolveModeAlias(domain, normalizeScalar(input.mode).toLowerCase());
  const fastAnswer = await tryBuildFastAnswer({
    question,
    mode,
    responseMode,
    strict,
    domain,
    listDocuments: dependencies.listDocuments,
    now,
    startedAt,
  });
  if (fastAnswer) return fastAnswer;

  const retrievalStartedAt = now();
  const searchResult = await dependencies.search({
    query: question,
    limit: parsePositiveInt(input.limit, DEFAULT_LIMIT, 3, MAX_LIMIT),
    context: 1,
    mode,
    track: normalizeScalar(input.track),
    module: normalizeScalar(input.module),
    includeArchive: Boolean(input.includeArchive),
    backend: input.backend,
    debug: Boolean(input.debug),
    debugTopN: parsePositiveInt(input.debugTopN, 5, 1, 25),
  });
  const retrievalMs = Number.isFinite(searchResult?.metrics?.latencyMs)
    ? roundMs(searchResult.metrics.latencyMs)
    : roundMs(now() - retrievalStartedAt);
  const synthesisStartedAt = now();

  if (!searchResult.hits.length) {
    const gate: GroundingGate = {
      pass: false,
      reasons: ["no evidence hits"],
      thresholds: buildGateThresholds(),
      measured: {
        hitCount: 0,
        uniqueSources: 0,
        tokenCoverage: 0,
        topScore: 0,
        dominantSourceShare: 1,
      },
    };
    return attachTokenUsage({
      question,
      answer:
        "No grounded answer available from local KB evidence for this query. Broaden the query or remove filters.",
      strict,
      responseMode,
      sourceTier: "no-local-evidence",
      abstained: true,
      confidence: {
        label: "ungrounded",
        score: null,
        rationale: "No supporting local evidence was found.",
      },
      gate,
      citations: [],
      evidence: [],
      search: {
        signals: searchResult.signals || null,
        debug: searchResult.debug || null,
        metrics: searchResult.metrics || null,
      },
      fastPath: { used: false, alreadyCaptured: false },
      timings: {
        retrievalMs,
        synthesisMs: roundMs(now() - synthesisStartedAt),
        captureMs: null,
        totalMs: roundMs(now() - startedAt),
      },
    });
  }

  // With semantic search the notes found by meaning come on top of those found
  // by words, so the evidence has room for both.
  const bestEvidence = searchResult.hits.slice(0, searchResult.wordEvidence ? 8 : 6);
  // A local model may have read the passages and judged them. Where it has not,
  // the gate reads the word evidence, exactly as without semantic search:
  // closeness in meaning does not tell whether a note answers the question.
  const { wordEvidence } = searchResult;
  const assessed = assessGrounding(
    wordEvidence ? { ...searchResult, ...wordEvidence } : searchResult,
    input.singleSource === true,
  );
  // The single-source rule has its own measured bar.
  if (searchResult.answerLikelihood !== undefined && input.singleSource !== true)
    applyJudgement(assessed, searchResult.answerLikelihood);
  const { gate } = assessed;
  let { confidence } = assessed;
  const missingTerms =
    strict && dependencies.containsTerm
      ? await findMissingNamedTerms(question, dependencies.containsTerm)
      : [];
  if (missingTerms.length) {
    gate.pass = false;
    gate.reasons.push(
      `no local note contains ${missingTerms.map((term) => `"${term}"`).join(", ")}`,
    );
    confidence = {
      label: "low",
      score: Math.min(confidence.score, 0.3),
      rationale: "The question names a term that no local note contains",
    };
  }
  const shouldAbstain = strict && !gate.pass;
  // A refusal hands the reader the search result, so it shows more of it.
  const evidenceBullets = bestEvidence
    .slice(0, shouldAbstain || wordEvidence ? 6 : 4)
    .map((hit) => `${trimSentence(hit.snippet)} (${hit.path}:${hit.lineNumber})`);
  const directAnswerLines =
    shouldAbstain || confidence.label === "low"
      ? []
      : await extractDirectAnswerLines(
          question,
          bestEvidence,
          dependencies.listDocuments,
          gate.measured.answerLikelihood === undefined ? undefined : bestEvidence[0]?.path,
        );
  // Single lines lose the fact a passage states, so the reader gets the passage:
  // first of the approved note, or of the note the lines come from, then the next
  // closest, as the fact is often in one of those.
  const judged = gate.measured.answerLikelihood !== undefined;
  const quotedPath = directAnswerLines[0]?.citation.path ?? bestEvidence[0]?.path;
  const disputed = judged && searchResult.answerDisputed === true;
  const toRead =
    disputed && !shouldAbstain
      ? firstPerNote(bestEvidence).slice(0, 2)
      : judged && searchResult.answerPassages?.length
        ? searchResult.answerPassages
        : [
            ...bestEvidence.filter((hit) => hit.path === quotedPath).slice(0, 1),
            ...bestEvidence.filter((hit) => hit.path !== quotedPath),
          ].slice(0, PASSAGES_SHOWN);
  const passages = await readPassages(toRead, dependencies.passageText);
  const shown = new Set(passages.map(({ hit }) => hit.path));
  const passageBlocks = passages.map(
    ({ hit, text }) => `${hit.path}:${hit.lineNumber}\n${quoteBlock(text)}`,
  );
  let answer: string;

  if (shouldAbstain) {
    const reasonText = gate.reasons.length
      ? gate.reasons.join("; ")
      : "evidence thresholds not met";
    answer =
      "Grounded answer withheld (strict evidence gate):\n" +
      `- Reason: ${reasonText}.\n` +
      "- These are the closest notes; it is not confirmed that they answer the question. Read them before concluding: the answer can be there in other words. If it is not, say that the notes do not cover it.\n" +
      "- If you know the specific record, project, or term, name it. Capture the answer once you know it.\n" +
      "\nBest matching local evidence:\n" +
      [
        ...passageBlocks,
        evidenceBullets
          .filter((_, index) => !shown.has(bestEvidence[index]!.path))
          .map((line) => `- ${line}`)
          .join("\n"),
      ]
        .filter(Boolean)
        .join("\n\n") +
      "\n\nNote: Strict mode avoids weakly-grounded synthesis.";
  } else if (confidence.label === "low") {
    answer =
      "Grounded answer (retrieval-based, low confidence):\n" +
      "- The current evidence is partial or weak for a reliable direct answer.\n" +
      "- Name the specific record, project, or term to narrow it down.\n" +
      "\nBest matching local evidence:\n" +
      evidenceBullets.map((line) => `- ${line}`).join("\n") +
      "\n\nNote: This output is extractive and intentionally conservative.";
  } else if (judged && passageBlocks.length) {
    // Only the first passage was approved; the others are named as what they are.
    answer = (
      disputed
        ? [
            "Two versions of this passage give different numbers. Check which one is current.",
            ...passageBlocks,
          ]
        : withLabel(passageBlocks)
    ).join("\n\n");
  } else {
    answer = [
      directAnswerLines.length
        ? directAnswerLines.map(({ text }) => `- ${text}`).join("\n")
        : evidenceBullets.map((line) => `- ${line}`).join("\n"),
      ...withLabel(passageBlocks),
    ].join("\n\n");
  }

  // Cite the extracted lines first, while retaining evidence from other records
  // for questions whose support spans multiple documents.
  const citations = directAnswerLines.map(({ citation }) => citation);
  const extractedPath = citations[0]?.path;
  for (const hit of bestEvidence) {
    if (hit.path !== extractedPath) {
      citations.push({ path: hit.path, line: hit.lineNumber, score: hit.score });
    }
  }
  return attachTokenUsage({
    question,
    answer,
    strict,
    responseMode,
    sourceTier: inferSourceTier(searchResult, bestEvidence),
    abstained: shouldAbstain,
    confidence,
    gate,
    citations,
    evidence: bestEvidence,
    search: {
      signals: searchResult.signals || null,
      debug: searchResult.debug || null,
      metrics: searchResult.metrics || null,
    },
    fastPath: { used: false, alreadyCaptured: false },
    timings: {
      retrievalMs,
      synthesisMs: roundMs(now() - synthesisStartedAt),
      captureMs: null,
      totalMs: roundMs(now() - startedAt),
    },
  });
}

/**
 * Produce a short, clearly extractive answer from the most title-relevant
 * source. This is intentionally not model synthesis: every visible line is a
 * cleaned line from canonical local Markdown, while citations remain separate
 * structured data for clients that need the provenance.
 */
async function extractDirectAnswerLines(
  question: string,
  evidence: SearchHit[],
  listDocuments: (paths?: readonly string[]) => Promise<IndexedDocument[]>,
  /** A model read this note and found the answer in it: quote no other. */
  judgedPath?: string,
): Promise<{ text: string; citation: GroundedCitation }[]> {
  try {
    const sourcePaths = judgedPath ? [judgedPath] : [...new Set(evidence.map((hit) => hit.path))];
    if (!sourcePaths.length) return [];
    const sourceRanks = new Map(sourcePaths.map((path, index) => [path, index]));
    const bestScores = new Map<string, number>();
    for (const hit of evidence) {
      const score = Number.isFinite(hit.score) ? hit.score : 0;
      bestScores.set(hit.path, Math.max(bestScores.get(hit.path) ?? 0, score));
    }
    const topScore = Math.max(0, ...bestScores.values());
    const queryTokens = new Set(tokenizeForSimilarity(question));
    const documents = (await listDocuments(sourcePaths))
      .map(toAnswerDocument)
      .filter((document) => sourceRanks.has(document.relPath))
      .filter((document) =>
        isEligibleAnswerSource(
          document,
          bestScores.get(document.relPath) ?? 0,
          topScore,
          queryTokens,
        ),
      );
    if (!documents.length) return [];

    const primary = [...documents].sort((left, right) => {
      const titleDifference =
        namedTitleOverlap(right.title, queryTokens) - namedTitleOverlap(left.title, queryTokens);
      if (titleDifference) return titleDifference;
      return (sourceRanks.get(left.relPath) || 0) - (sourceRanks.get(right.relPath) || 0);
    })[0];
    if (!primary) return [];

    // Long records (project logs, source notes) mix many subjects, so quote only
    // the lines around the cited evidence, best-ranked citation first. Short
    // notes stay whole-document.
    const longRecord = primary.lines.length > LONG_RECORD_LINES;
    const citedWindows = longRecord
      ? evidence
          .filter((hit) => hit.path === primary.relPath && Number.isFinite(hit.lineNumber))
          .map((hit) => hit.lineNumber - 1 - (primary.bodyLineOffset ?? 0))
          .map((index) => [index - CITED_WINDOW_RADIUS, index + CITED_WINDOW_RADIUS] as const)
      : [];
    /** Rank of the best citation whose window covers the entry, or -1 if none. */
    const citedWindowRank = (start: number, end: number): number =>
      citedWindows.findIndex(([from, to]) => start <= to && end >= from);

    const candidates = extractSourceAnswerEntries(primary.lines)
      .map((entry) => ({ ...entry, windowRank: citedWindowRank(entry.index, entry.endIndex) }))
      .filter(({ windowRank }) => !longRecord || windowRank >= 0)
      .map(({ rawLine, index, windowRank }) => ({
        rawLine,
        line: cleanAnswerLine(rawLine),
        index,
        windowRank,
      }))
      .map(({ rawLine, line, index, windowRank }) => ({
        rawLine,
        line,
        index,
        windowRank,
        matches: tokenizeForSimilarity(line).filter((token) => queryTokens.has(token)),
      }))
      .filter(
        ({ line, index, matches }) =>
          line && !isMarkdownHeading(primary.lines[index]) && matches.length > 0,
      )
      .map((candidate) => ({
        ...candidate,
        score:
          candidate.matches.length +
          (isMarkdownListItem(primary.lines[candidate.index]) ? 0.25 : 0),
      }))
      .sort((left, right) => right.score - left.score || left.index - right.index);
    const listCandidates = candidates.filter((candidate) => isMarkdownListItem(candidate.rawLine));
    const preferredCandidates = longRecord
      ? [...candidates].sort(
          (left, right) =>
            left.windowRank - right.windowRank ||
            right.score - left.score ||
            left.index - right.index,
        )
      : listCandidates.length >= 2
        ? listCandidates
        : candidates;
    const selectedCandidates = preferredCandidates
      .slice(0, 3)
      .sort((left, right) => left.index - right.index);

    return selectedCandidates.map((candidate) => ({
      text: compactExtractedLine(candidate.line),
      citation: {
        path: primary.relPath,
        line: candidate.index + 1 + (primary.bodyLineOffset ?? 0),
        score: bestScores.get(primary.relPath) ?? 0,
      },
    }));
  } catch {
    // Retrieval remains useful when a source document disappears between the
    // search and this optional direct-answer extraction step.
    return [];
  }
}

function titleOverlap(title: string, queryTokens: ReadonlySet<string>): number {
  return tokenizeForSimilarity(title).filter((token) => namesWord(token, queryTokens)).length;
}

/** A title word is named when the question has it, or a word of the same family ("Frachtbriefe" for "Frachtbrief"). */
function namesWord(titleToken: string, queryTokens: ReadonlySet<string>): boolean {
  if (queryTokens.has(titleToken)) return true;
  const stem = wordStem(titleToken);
  if (stem.length < 4) return false;
  for (const token of queryTokens) if (wordStem(token) === stem) return true;
  return false;
}

/**
 * A source may only be quoted when the evidence supports it: its best hit
 * scores at least half of the top hit, or the question names it (most of its
 * title appears in the question). Without this, one shared title word let a
 * weakly ranked, unrelated record supply the visible answer.
 */
const ANSWER_SOURCE_MIN_SCORE_SHARE = 0.5;
/** Records longer than this are answered only from lines near their citations. */
const LONG_RECORD_LINES = 40;
const CITED_WINDOW_RADIUS = 1;

function isEligibleAnswerSource(
  document: AnswerDocument,
  bestScore: number,
  topScore: number,
  queryTokens: ReadonlySet<string>,
): boolean {
  if (topScore <= 0 || bestScore >= topScore * ANSWER_SOURCE_MIN_SCORE_SHARE) return true;
  return isNamedInQuestion(document.title, queryTokens);
}

function isNamedInQuestion(title: string, queryTokens: ReadonlySet<string>): boolean {
  const titleTokens = [...new Set(tokenizeForSimilarity(title))];
  if (!titleTokens.length) return false;
  const overlap = titleTokens.filter((token) => namesWord(token, queryTokens)).length;
  return overlap >= 2 && overlap / titleTokens.length >= 0.6;
}

/** Title overlap counts only when the question names the source. */
function namedTitleOverlap(title: string, queryTokens: ReadonlySet<string>): number {
  return isNamedInQuestion(title, queryTokens) ? titleOverlap(title, queryTokens) : 0;
}

/** Markdown often wraps one list item across several physical lines. */
function extractSourceAnswerEntries(
  lines: string[],
): Array<{ rawLine: string; index: number; endIndex: number }> {
  const entries: Array<{ rawLine: string; index: number; endIndex: number }> = [];
  for (let index = 0; index < lines.length; index += 1) {
    const rawLine = lines[index];
    if (!rawLine.trim() || isMarkdownHeading(rawLine)) continue;
    if (!isMarkdownListItem(rawLine)) {
      entries.push({ rawLine, index, endIndex: index });
      continue;
    }
    const parts = [rawLine.trim()];
    let nextIndex = index + 1;
    while (nextIndex < lines.length) {
      const next = lines[nextIndex];
      if (!next.trim() || isMarkdownHeading(next) || isMarkdownListItem(next)) break;
      parts.push(next.trim());
      nextIndex += 1;
    }
    entries.push({ rawLine: parts.join(" "), index, endIndex: nextIndex - 1 });
    index = nextIndex - 1;
  }
  return entries;
}

function isMarkdownListItem(value: string | undefined): boolean {
  return /^\s*[-*+]\s+/.test(value || "");
}

function isMarkdownHeading(value: string | undefined): boolean {
  return /^\s{0,3}#{1,6}\s+/.test(value || "");
}

/** `[[target#fragment|label]]` and `![[embed]]`; answers show the label or target. */
const WIKI_LINK_MARKUP = /!?\[\[([^\]|#\n]*)(?:#([^\]|\n]*))?(?:\|([^\]\n]*))?\]\]/g;

function cleanAnswerLine(value: string): string {
  return value
    .trim()
    .replace(/^[-*+]\s+/, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(WIKI_LINK_MARKUP, (_match, target: string, fragment = "", label = "") =>
      `${label || target || fragment}`.trim(),
    )
    .replace(/[*_`]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** Make common source-list patterns answer-sized without adding new claims. */
function compactExtractedLine(value: string): string {
  const stdioMatch = value.match(
    /^(.+?) communicates over standard input\/output streams\s+—\s+the natural fit for (.+)$/i,
  );
  if (stdioMatch) {
    return `${stdioMatch[1]}: standard input/output for ${stdioMatch[2]}`;
  }
  const httpSseMatch = value.match(
    /^(.+?) streams server-to-client over Server-Sent Events while the client posts requests over HTTP\s+—\s+suited to (.+)$/i,
  );
  if (httpSseMatch) {
    return `${httpSseMatch[1]}: server-to-client events plus HTTP requests for ${httpSseMatch[2]}`;
  }
  return value;
}

async function tryBuildFastAnswer({
  question,
  mode,
  responseMode,
  strict,
  domain,
  listDocuments,
  now,
  startedAt,
}: {
  question: string;
  mode: string;
  responseMode: AnswerResponseMode;
  strict: boolean;
  domain: DomainProfile;
  listDocuments: (paths?: readonly string[]) => Promise<IndexedDocument[]>;
  now: () => number;
  startedAt: number;
}): Promise<GroundedAnswerResult | null> {
  if (responseMode === "curate" || mode === "project") return null;
  const extractedTerm = extractSimpleTerm(question, domain);
  if (!extractedTerm) return null;
  const retrievalStartedAt = now();
  const documents = (await listDocuments()).map(toAnswerDocument);

  const termDoc = findFastTermDocument(documents, extractedTerm);
  if (termDoc) {
    const retrievalMs = roundMs(now() - retrievalStartedAt);
    const synthesisStartedAt = now();
    const summary = extractFastTermSummary(termDoc);
    const citationLine = (termDoc.bodyLineOffset ?? 0) + (summary?.line ?? 1);
    const shortAnswer =
      summary?.text ?? `${termDoc.title} is a curated ${domain.label} term in the local KB.`;
    const answer = [
      "Fast grounded answer (term cache hit):",
      `- ${trimSentence(shortAnswer)}`,
      "",
      "Note: Fast mode reused an existing curated term note.",
    ].join("\n");
    return buildFastResult({
      question,
      answer,
      strict,
      responseMode,
      sourceTier: "exact-term",
      confidenceScore: 0.94,
      confidenceRationale: "Direct match to an existing curated term note",
      score: 99,
      document: termDoc,
      citationLine,
      endLine: Math.min((termDoc.bodyLineOffset ?? 0) + termDoc.lines.length, citationLine + 1),
      snippet: shortAnswer,
      matchedTokens: [normalizeScalar(extractedTerm).toLowerCase()],
      fastPath: {
        used: true,
        mode: responseMode === "fast" ? "forced-fast" : "auto-fast",
        strategy: "term-note",
        term: extractedTerm,
        path: termDoc.relPath,
        alreadyCaptured: true,
      },
      retrievalMs,
      synthesisStartedAt,
      startedAt,
      now,
    });
  }

  const topicQuery = extractLikelyTopicQuery(question);
  if (!topicQuery) return null;
  const topicDoc = findFastTopicDocument(documents, topicQuery);
  if (!topicDoc) return null;

  const retrievalMs = roundMs(now() - retrievalStartedAt);
  const synthesisStartedAt = now();
  const summary = extractFastTopicSummary(topicDoc);
  const citationLine = (topicDoc.bodyLineOffset ?? 0) + (summary?.line ?? 1);
  const shortAnswer = summary?.text ?? `${topicDoc.title} is a curated local KB topic.`;
  const answer = [
    "Fast grounded answer (topic cache hit):",
    `- ${trimSentence(shortAnswer)}`,
    "",
    "Note: Fast mode reused an existing curated topic note.",
  ].join("\n");
  return buildFastResult({
    question,
    answer,
    strict,
    responseMode,
    sourceTier: "exact-topic",
    confidenceScore: 0.91,
    confidenceRationale: "Direct match to an existing curated topic note",
    score: 95,
    document: topicDoc,
    citationLine,
    endLine: Math.min((topicDoc.bodyLineOffset ?? 0) + topicDoc.lines.length, citationLine + 3),
    snippet: shortAnswer,
    matchedTokens: tokenizeForSimilarity(topicQuery).slice(0, 12),
    fastPath: {
      used: true,
      mode: responseMode === "fast" ? "forced-fast" : "auto-fast",
      strategy: "topic-note",
      topic: topicQuery,
      path: topicDoc.relPath,
      alreadyCaptured: true,
    },
    retrievalMs,
    synthesisStartedAt,
    startedAt,
    now,
  });
}

function buildFastResult({
  question,
  answer,
  strict,
  responseMode,
  sourceTier,
  confidenceScore,
  confidenceRationale,
  score,
  document,
  citationLine,
  endLine,
  snippet,
  matchedTokens,
  fastPath,
  retrievalMs,
  synthesisStartedAt,
  startedAt,
  now,
}: {
  question: string;
  answer: string;
  strict: boolean;
  responseMode: AnswerResponseMode;
  sourceTier: string;
  confidenceScore: number;
  confidenceRationale: string;
  score: number;
  document: AnswerDocument;
  citationLine: number;
  endLine: number;
  snippet: string;
  matchedTokens: string[];
  fastPath: GroundedAnswerResult["fastPath"];
  retrievalMs: number;
  synthesisStartedAt: number;
  startedAt: number;
  now: () => number;
}): GroundedAnswerResult {
  return attachTokenUsage({
    question,
    answer,
    strict,
    responseMode,
    sourceTier,
    abstained: false,
    confidence: {
      label: "high",
      score: confidenceScore,
      rationale: confidenceRationale,
    },
    gate: {
      pass: true,
      reasons: [],
      thresholds: {
        ...buildGateThresholds(),
        minHits: 1,
        minUniqueSources: 1,
        minTokenCoverage: 0,
        minTopScore: 0,
        maxDominantSourceShare: 1,
      },
      measured: {
        hitCount: 1,
        uniqueSources: 1,
        tokenCoverage: 1,
        topScore: score,
        dominantSourceShare: 1,
      },
    },
    citations: [{ path: document.relPath, line: citationLine, score }],
    evidence: [
      {
        path: document.relPath,
        score,
        lineNumber: citationLine,
        endLine,
        title: document.title,
        sourceKind: document.sourceKind,
        track: document.track,
        module: document.module,
        snippet,
        matchedTokens,
        context: [],
      },
    ],
    search: { signals: null, debug: null },
    fastPath,
    timings: {
      retrievalMs,
      synthesisMs: roundMs(now() - synthesisStartedAt),
      captureMs: null,
      totalMs: roundMs(now() - startedAt),
    },
  });
}

function attachTokenUsage(result: GroundedAnswerWithoutTokenUsage): GroundedAnswerResult {
  const requestTokens = estimateTokens(result.question);
  const evidenceTokens = estimateTokens(
    result.evidence
      .map((item) => [item.title, item.path, item.snippet, ...(item.context || [])].join("\n"))
      .join("\n"),
  );
  const answerTokens = estimateTokens(result.answer);
  return {
    ...result,
    tokenUsage: {
      kind: "estimate",
      scope: "gke-visible-text",
      requestTokens,
      evidenceTokens,
      answerTokens,
      totalTokens: requestTokens + evidenceTokens + answerTokens,
      method: "characters-divided-by-4",
    },
  };
}

function estimateTokens(value: string): number {
  const characters = Array.from(value.trim()).length;
  return characters ? Math.max(1, Math.ceil(characters / 4)) : 0;
}

function toAnswerDocument(document: IndexedDocument): AnswerDocument {
  return { ...document, lines: document.body.split(/\r?\n/) };
}

function findFastTermDocument(documents: AnswerDocument[], term: string): AnswerDocument | null {
  const termDocs = documents.filter(
    (document) => document.relPath.startsWith("kb/terms/") && document.relPath.endsWith(".md"),
  );
  const target = normalizeTermKey(term);
  if (!target) return null;
  const exact = termDocs.find((document) => {
    const base = path.basename(document.relPath, ".md");
    return normalizeTermKey(base) === target || normalizeTermKey(document.title) === target;
  });
  if (exact) return exact;
  const normalizedQuery = normalizeForMatch(term);
  const best = termDocs
    .map((document) => ({ document, score: scoreDocumentMatch(document, normalizedQuery) }))
    .sort(
      (left, right) =>
        right.score - left.score || left.document.relPath.localeCompare(right.document.relPath),
    )[0];
  return best && best.score >= 95 ? best.document : null;
}

function findFastTopicDocument(
  documents: AnswerDocument[],
  topicQuery: string,
): AnswerDocument | null {
  const normalizedQuery = normalizeForMatch(topicQuery);
  const best = documents
    .filter(
      (document) => document.relPath.startsWith("kb/topics/") && document.relPath.endsWith(".md"),
    )
    .map((document) => ({ document, score: scoreDocumentMatch(document, normalizedQuery) }))
    .sort(
      (left, right) =>
        right.score - left.score || left.document.relPath.localeCompare(right.document.relPath),
    )[0];
  return best && best.score >= 95 ? best.document : null;
}

function extractSimpleTerm(question: string, domain: DomainProfile): string {
  const q = singleLine(question);
  const excluded = new Set(
    [domain.label, ...domain.labelTokens].map((token) => normalizeTermKey(token).toLowerCase()),
  );
  for (const pattern of domain.termQuestionPatterns) {
    const match = q.match(pattern);
    const candidate = normalizeScalar(match?.[1]).replace(/[^A-Za-z0-9/_-]+/g, "");
    if (candidate && !excluded.has(normalizeTermKey(candidate).toLowerCase())) return candidate;
  }
  return "";
}

function extractLikelyTopicQuery(question: string): string {
  const q = singleLine(question).replace(/\?+$/, "");
  const patterns = [
    /^\s*(?:explain|summarize|tell\s+me\s+about)\s+(.+)$/i,
    /^\s*what(?:'s|\s+is)\s+(.+)$/i,
    /^\s*how\s+does\s+(.+)\s+work\s*$/i,
  ];
  for (const pattern of patterns) {
    const match = q.match(pattern);
    if (match?.[1]) return singleLine(match[1]);
  }
  return q.length <= 160 ? q : "";
}

interface FastSummary {
  text: string;
  /** One-based line within the Markdown body, before adding frontmatter. */
  line: number;
}

function extractFastTermSummary(document: AnswerDocument): FastSummary | null {
  const { lines } = document;
  const minuteHeading = findHeadingLine(lines, /^##\s+1-minute explanation\b/i);
  if (minuteHeading) {
    const bullets: string[] = [];
    let bulletLine = 0;
    for (let index = minuteHeading; index < lines.length; index += 1) {
      if (/^##\s+/.test(lines[index])) break;
      const bullet = lines[index].match(/^\s*-\s+(.*)$/)?.[1];
      if (bullet) {
        bulletLine ||= index + 1;
        bullets.push(singleLine(bullet));
      }
      if (bullets.length >= 2) break;
    }
    if (bullets.length) return { text: bullets.join(" "), line: bulletLine };
  }
  const definitionHeading = findHeadingLine(lines, /^##\s+Definition\b/i);
  if (definitionHeading) {
    for (let index = definitionHeading; index < lines.length; index += 1) {
      const line = singleLine(lines[index]);
      if (!line) continue;
      if (/^##\s+/.test(line)) break;
      return { text: line, line: index + 1 };
    }
  }
  for (const [index, raw] of lines.entries()) {
    const line = singleLine(raw);
    if (!line || line.startsWith("#")) continue;
    return { text: line.startsWith("- ") ? line.slice(2).trim() : line, line: index + 1 };
  }
  return null;
}

function extractFastTopicSummary(document: AnswerDocument): FastSummary | null {
  const { lines } = document;
  const heading = lines.findIndex((line) =>
    /^##\s+(Decision|Definition|Goal|Purpose|1-minute explanation|Current status|Summary)\b/i.test(
      line,
    ),
  );
  const start = heading >= 0 ? heading + 1 : 0;
  const bullets: string[] = [];
  let bulletLine = 0;
  const paragraphs: string[] = [];
  let paragraphLine = 0;
  for (let index = start; index < lines.length; index += 1) {
    if (index > start && /^##\s+/.test(lines[index])) break;
    const line = singleLine(lines[index]);
    if (!line || line.startsWith("#")) continue;
    const bullet = line.match(/^[-*]\s+(.+)$/)?.[1];
    if (bullet) {
      bulletLine ||= index + 1;
      bullets.push(singleLine(bullet));
      if (bullets.length >= 2) break;
    } else {
      paragraphLine ||= index + 1;
      paragraphs.push(line);
      if (paragraphs.join(" ").length >= 180) break;
    }
  }
  if (bullets.length) return { text: bullets.join(" "), line: bulletLine };
  return paragraphs.length ? { text: paragraphs.join(" "), line: paragraphLine } : null;
}

/**
 * Words that name something specific: a letter plus a digit ("TKT-4821",
 * "S4"), or a capital letter after the first character ("LumenKey",
 * "Nacre-Delta", "ACME"). Plain capitalised words ("Paris") are not counted.
 */
export function extractNamedTerms(question: string): string[] {
  const terms: string[] = [];
  for (const match of `${question || ""}`.matchAll(/[\p{L}\p{N}]+(?:[-_./][\p{L}\p{N}]+)*/gu)) {
    const word = match[0];
    if (!/\p{L}/u.test(word)) continue;
    if (!/\p{N}/u.test(word) && !/^.+\p{Lu}/su.test(word)) continue;
    if (!terms.includes(word)) terms.push(word);
  }
  return terms;
}

async function findMissingNamedTerms(
  question: string,
  containsTerm: (text: string) => boolean | Promise<boolean>,
): Promise<string[]> {
  const missing: string[] = [];
  for (const term of extractNamedTerms(question)) {
    if (!(await containsTerm(term))) missing.push(term);
  }
  return missing;
}

function assessGrounding(
  searchResult: SearchResult,
  singleSource = false,
): {
  confidence: ScoredConfidence;
  gate: GroundingGate;
} {
  const hits = searchResult.hits || [];
  const queryTokens = searchResult.queryTokens || [];
  const topHits = hits.slice(0, 5);
  const signals = searchResult.signals as SearchResult["signals"] & { hitCount?: number };
  const topScore = Number.isFinite(signals?.topScore) ? signals.topScore : topHits[0]?.score || 0;
  const hitCount =
    typeof signals?.hitCount === "number" && Number.isFinite(signals.hitCount)
      ? signals.hitCount
      : hits.length;
  const uniqueSources = Number.isFinite(signals?.uniqueSources)
    ? signals.uniqueSources
    : new Set(topHits.map((hit) => hit.path)).size;
  const tokenCoverage = Number.isFinite(signals?.tokenCoverage)
    ? signals.tokenCoverage
    : estimateTokenCoverage(topHits, queryTokens);
  const dominantSourceShare = Number.isFinite(signals?.dominantSourceShare)
    ? signals.dominantSourceShare
    : estimateDominantSourceShare(topHits);
  const focusedCanonicalHit = findFocusedCanonicalHit(topHits, queryTokens);
  // Single-source mode replaces both other rules: naming a note's title is
  // not enough on its own when one note may be the whole answer.
  const thresholds = singleSource
    ? buildSingleSourceGateThresholds()
    : focusedCanonicalHit
      ? buildFocusedCanonicalGateThresholds()
      : buildGateThresholds();
  if (searchResult.backend === "sqlite") thresholds.minRarityCoverage = SQLITE_MIN_RARITY_COVERAGE;
  const minTopScore = thresholds.minTopScore;
  const reasons: string[] = [];
  if (hitCount < thresholds.minHits)
    reasons.push(`evidence hits ${hitCount} < ${thresholds.minHits}`);
  if (uniqueSources < thresholds.minUniqueSources)
    reasons.push(`unique sources ${uniqueSources} < ${thresholds.minUniqueSources}`);
  if (tokenCoverage < thresholds.minTokenCoverage)
    reasons.push(`token coverage ${tokenCoverage} < ${thresholds.minTokenCoverage}`);
  if (dominantSourceShare > thresholds.maxDominantSourceShare)
    reasons.push(`source dominance ${dominantSourceShare} > ${thresholds.maxDominantSourceShare}`);
  // Word coverage across five notes is nearly always high in a large vault, and
  // an absolute match score grows with the vault: 14 refused most good answers
  // among 130 notes and hardly any bad ones among 6,000. So the passage that
  // would be cited must itself hold the question, its rare words above all.
  // Measured in docs/retrieval-quality.md.
  const topNoteCoverage =
    signals?.askedCoverage ??
    (queryTokens.length
      ? Number(
          (
            queryTokens.filter((token) => topHits[0]?.matchedTokens?.includes(token)).length /
            queryTokens.length
          ).toFixed(3),
        )
      : 1);
  const rarityCoverage = signals?.rarityCoverage;
  const { askedWords = 0, askedWordsInName = 0 } = signals ?? {};
  const isShort = rarityCoverage !== undefined && askedWords <= SHORT_QUESTION_WORDS;
  if (rarityCoverage === undefined) {
    // A search service without rarity data keeps the absolute rules.
    if (topScore < minTopScore) reasons.push(`top score ${topScore} < ${minTopScore}`);
    if (topNoteCoverage < thresholds.minTopNoteCoverage)
      reasons.push(
        `top note covers ${topNoteCoverage} of the question < ${thresholds.minTopNoteCoverage}`,
      );
  } else {
    if (topScore < MIN_ANY_SCORE) reasons.push(`top score ${topScore} < ${MIN_ANY_SCORE}`);
    if (rarityCoverage < thresholds.minRarityCoverage)
      reasons.push(
        `best note covers ${rarityCoverage} of the question, rare words weighted, < ${thresholds.minRarityCoverage}`,
      );
    // One or two words are easily covered by a note about something else:
    // "When is my flight?" finds every flight. The note must be named for one,
    // or hold all the words of a question like "What is singleflight?".
    // The single-source rule has its own measured bar for word coverage.
    const isDefinition = topNoteCoverage === 1 && asksForDefinition(searchResult.query);
    if (!singleSource && isShort && askedWordsInName === 0 && !isDefinition)
      reasons.push("the question is short and no word of it is in the best note's title");
  }

  const score = Number(
    (
      0.45 * Math.min(1, topScore / 18) +
      0.3 * (queryTokens.length ? Math.min(1, tokenCoverage) : 0.5) +
      0.25 * Math.min(1, uniqueSources / 3)
    ).toFixed(2),
  );
  const scored: ScoredConfidence =
    focusedCanonicalHit && reasons.length === 0
      ? {
          label: "high",
          score: Math.max(score, 0.8),
          rationale: "Direct match to a canonical local source",
        }
      : score >= 0.75
        ? {
            label: "high",
            score,
            rationale: "High-scoring evidence with strong query coverage and source diversity",
          }
        : score >= 0.5
          ? {
              label: "medium",
              score,
              rationale: "The evidence is partial. Verify the answer against the cited sources.",
            }
          : {
              label: "low",
              score,
              rationale: "The evidence is weak. Narrow the question or name a specific record.",
            };
  // A few words match by chance, so a short question needs a note named for all.
  const coversQuestion =
    topNoteCoverage >= thresholds.highTopNoteCoverage &&
    (singleSource || !isShort || askedWordsInName === askedWords);
  const confidence: ScoredConfidence =
    scored.label === "high" && (reasons.length > 0 || !coversQuestion)
      ? {
          label: "medium",
          score: Math.min(scored.score, 0.74),
          rationale:
            "The best note covers only part of the question. Verify the answer against the cited source.",
        }
      : scored;
  return {
    confidence,
    gate: {
      pass: reasons.length === 0,
      reasons,
      thresholds,
      measured: {
        hitCount,
        uniqueSources,
        tokenCoverage: Number(tokenCoverage.toFixed(3)),
        topScore: Number(topScore.toFixed(3)),
        dominantSourceShare: Number(dominantSourceShare.toFixed(3)),
        topNoteCoverage,
        ...(rarityCoverage === undefined ? {} : { rarityCoverage }),
      },
    },
  };
}

const PASSAGES_SHOWN = 3;
const MAX_PASSAGE_CHARS = 1200;

function withLabel([first, ...further]: readonly string[]): string[] {
  if (!first) return [];
  if (!further.length) return [first];
  return [first, "Next closest passages, in case the one above leaves something out:", ...further];
}

function firstPerNote(hits: readonly SearchHit[]): SearchHit[] {
  return hits.filter((hit, index) => hits.findIndex(({ path }) => path === hit.path) === index);
}

async function readPassages(
  hits: readonly SearchHit[],
  passageText: GroundedAnswerDependencies["passageText"],
): Promise<{ hit: SearchHit; text: string }[]> {
  if (!passageText) return [];
  const read = await Promise.all(
    hits.map(async (hit) => ({ hit, text: (await passageText(hit)).trim() })),
  );
  return read.filter(({ text }) => text);
}

/** As a Markdown quote: note text stays apart from what GKE says about it. */
function quoteBlock(text: string): string {
  const cut = text.length > MAX_PASSAGE_CHARS ? `${text.slice(0, MAX_PASSAGE_CHARS)} …` : text;
  // An open code block would swallow the text after it, and a passage cut from
  // inside one starts with its closing fence.
  const fences = cut.match(/^ {0,3}(?:```|~~~).*$/gm) ?? [];
  const opensInside = fences.length % 2 === 1 && /^ {0,3}(?:```|~~~)\s*$/.test(fences[0]!);
  const balanced =
    fences.length % 2 === 0 ? cut : opensInside ? `\`\`\`\n${cut}` : `${cut}\n\`\`\``;
  return balanced
    .replace(/\n{3,}/g, "\n\n")
    .split("\n")
    .map((line) => `> ${line}`.trimEnd())
    .join("\n");
}

/** What a model read in the passages replaces what the word rules guess about them. */
function applyJudgement(
  assessed: { confidence: ScoredConfidence; gate: GroundingGate },
  likelihood: number,
): void {
  const { gate } = assessed;
  gate.reasons = [];
  gate.pass = likelihood >= MIN_ANSWER_LIKELIHOOD;
  gate.thresholds = { ...gate.thresholds, minAnswerLikelihood: MIN_ANSWER_LIKELIHOOD };
  gate.measured = { ...gate.measured, answerLikelihood: likelihood };
  if (!gate.pass) {
    gate.reasons.push(
      `the closest notes do not seem to answer the question (likelihood ${likelihood} < ${MIN_ANSWER_LIKELIHOOD})`,
    );
  }
  const high = likelihood >= HIGH_ANSWER_LIKELIHOOD;
  assessed.confidence = {
    label: high ? "high" : gate.pass ? "medium" : "low",
    score: Number(likelihood.toFixed(2)),
    rationale: high
      ? "A local model read the best passage and found that it answers the question"
      : gate.pass
        ? "The best passage probably answers the question. Verify it against the cited source."
        : "The closest notes do not seem to answer the question.",
  };
}

/** Any match worth showing scores at least this, in a vault of any size. */
const MIN_ANY_SCORE = 4;
const SHORT_QUESTION_WORDS = 2;
/**
 * The sqlite ranking puts notes first whose title has the asked words, and words
 * in a title count as covered, so it covers more of every question.
 */
const SQLITE_MIN_RARITY_COVERAGE = 0.49;

function buildGateThresholds() {
  return {
    minHits: 3,
    minUniqueSources: 2,
    minTokenCoverage: 0.45,
    minTopScore: 14,
    maxDominantSourceShare: 0.9,
    /** Below this, the note that would be cited misses most of the question: decline. */
    minRarityCoverage: 0.45,
    /** The same rule, and `minTopScore`, where a search service gives no rarity data. */
    minTopNoteCoverage: 0.5,
    /** Below this, an answer is at most medium confidence. */
    highTopNoteCoverage: 0.8,
  };
}

/**
 * A question that names a note directly is safely answerable from that one
 * source: a canonical topic or term sharing two title words, or any top-ranked
 * note (an Obsidian vault keeps notes in any folder) whose title the question
 * names. Broad questions still use the stricter multi-source gate.
 */
function buildFocusedCanonicalGateThresholds() {
  return {
    ...buildGateThresholds(),
    minHits: 1,
    minUniqueSources: 1,
    minTopScore: 4,
    maxDominantSourceShare: 1,
  };
}

/**
 * Opt-in rule for corpora where one note is often the whole answer. One source
 * is enough, but the evidence must cover at least two thirds of the question's
 * words: measured on team questions, answerable ones covered 0.67 or more and
 * near misses (right topic, unanswered detail) 0.6 or less
 * (tools/teams/single-source-test.ts).
 */
function buildSingleSourceGateThresholds() {
  return {
    ...buildGateThresholds(),
    minHits: 1,
    minUniqueSources: 1,
    maxDominantSourceShare: 1,
    minTokenCoverage: 0.65,
    minTopScore: 4,
  };
}

function findFocusedCanonicalHit(hits: SearchHit[], queryTokens: string[]): SearchHit | undefined {
  const topHit = hits[0];
  if (!topHit) return undefined;
  const tokens = new Set(queryTokens);
  const namesCanonicalNote =
    isCanonicalTopicOrTerm(topHit) && titleOverlap(topHit.title, tokens) >= 2;
  return namesCanonicalNote || isNamedInQuestion(topHit.title, tokens) ? topHit : undefined;
}

function isCanonicalTopicOrTerm(hit: SearchHit): boolean {
  return (
    hit.sourceKind === "kb-topic" ||
    hit.sourceKind === "kb-term" ||
    /(?:^|\/)(?:demo-kb|kb)\/(?:topics|terms)\//.test(hit.path)
  );
}

function inferSourceTier(searchResult: SearchResult, evidence: SearchHit[]): string {
  if (evidence.some((hit) => hit.sourceKind === "reference-source")) return "local-book";
  return searchResult.backend === "sqlite" ? "sqlite" : "bm25";
}

function estimateTokenCoverage(hits: SearchHit[], queryTokens: string[]): number {
  if (!queryTokens.length) return 0;
  const covered = new Set(hits.flatMap((hit) => hit.matchedTokens || []));
  return covered.size / queryTokens.length;
}

function estimateDominantSourceShare(hits: SearchHit[]): number {
  if (!hits.length) return 1;
  const counts = new Map<string, number>();
  for (const hit of hits) counts.set(hit.path, (counts.get(hit.path) || 0) + 1);
  return Math.max(...counts.values()) / hits.length;
}

function normalizeResponseMode(value: unknown): AnswerResponseMode {
  const mode = normalizeScalar(value).toLowerCase();
  return mode === "fast" || mode === "curate" ? mode : "auto";
}

function normalizeForMatch(value: unknown): string {
  return normalizeScalar(value).toLowerCase().replace(/\\/g, "/").replace(/\.md$/i, "");
}

function normalizeTermKey(value: unknown): string {
  return normalizeScalar(value)
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "");
}

function scoreDocumentMatch(document: AnswerDocument, normalizedQuery: string): number {
  const rel = normalizeForMatch(document.relPath);
  const base = normalizeForMatch(path.basename(document.relPath, path.extname(document.relPath)));
  const title = normalizeForMatch(document.title);
  let score = 0;
  if (rel === normalizedQuery) score += 120;
  if (rel.endsWith(`/${normalizedQuery}`)) score += 100;
  if (base === normalizedQuery) score += 95;
  if (base.includes(normalizedQuery)) score += 60;
  if (title && title.includes(normalizedQuery)) score += 40;
  if (normalizedQuery.includes(base)) score += 25;
  return score;
}

function findHeadingLine(lines: string[], pattern: RegExp): number {
  for (let index = 0; index < lines.length; index += 1) {
    if (pattern.test(lines[index])) return index + 1;
  }
  return 0;
}

function singleLine(value: unknown): string {
  return `${value || ""}`.replace(/\s+/g, " ").trim();
}

function tokenizeForSimilarity(value: unknown): string[] {
  return foldText(normalizeScalar(value))
    .replace(/[^a-z0-9\s]+/g, " ")
    .split(/\s+/)
    .filter((token) => token.length >= 3 && !SIMILARITY_STOPWORDS.has(token));
}

function trimSentence(text: string): string {
  const clean = text
    .replace(WIKI_LINK_MARKUP, (_match, target: string, fragment = "", label = "") =>
      `${label || target || fragment}`.trim(),
    )
    .replace(/\s+/g, " ")
    .trim();
  return clean.length > 180 ? `${clean.slice(0, 177)}...` : clean;
}

function roundMs(value: number): number {
  return Number(Number(value || 0).toFixed(2));
}
