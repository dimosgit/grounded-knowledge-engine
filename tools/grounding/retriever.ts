import { workspaceRetrievalGeneration } from "./invalidation.js";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  authorizeWorkspaceRuntimePath,
  authorizeWorkspaceWrite,
} from "../workspaces/path-policy.js";
import {
  DEFAULT_DOMAIN_PROFILE,
  applyDomainScoringRules,
  domainFingerprint,
  resolveModeAlias,
} from "../workspaces/domain-profile.js";
import type { DomainProfile, WorkspaceContext } from "../workspaces/types.js";
import {
  addWordVariants,
  buildTermIndex,
  foldText,
  foldWithMap,
  textHasWordOrFamily,
  type TermIndex,
  questionCoverage,
} from "./word-match.js";
import {
  readDocumentEntries,
  buildManifestHash,
  gatherCandidateFiles,
  normalizeScalar,
  normalizeScanRoots,
  parsePositiveInt,
} from "./document-core.js";
import type {
  CandidateFile,
  DocumentSnapshotEntry,
  CachedRetrieverIndex,
  IndexedChunk,
  IndexedDocument,
  KbRetriever,
  ResolvedRetrieverOptions,
  RetrieverIndex,
  RetrieverOptions,
  SearchArgs,
  SearchContextRow,
  SearchHit,
  SearchMode,
  SearchResult,
} from "./types.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Folders the engine indexes by default. Override with KB_MCP_SCAN_ROOTS or the
// --scan-roots option to point at your own docs. `demo-kb` is the bundled demo
// corpus; `kb` holds notes captured back by the agent.
export const DEFAULT_SCAN_ROOTS = ["demo-kb", "kb"];

const INDEX_VERSION = 7;
const DEFAULT_INDEX_CACHE_FILE = ".cache/kb-retriever-index.v2.json";
const DEFAULT_INDEX_CACHE_TTL_MS = 30000;
const DEFAULT_QUERY_CACHE_TTL_MS = 45000;
const DEFAULT_QUERY_CACHE_MAX_ENTRIES = 240;

const DEFAULT_CHUNK_TARGET = 560;
const DEFAULT_CHUNK_MAX = 920;
const DEFAULT_CHUNK_OVERLAP = 140;

const DEFAULT_LIMIT = 8;
const MAX_LIMIT = 30;
const MAX_CONTEXT = 3;

const STOPWORDS = new Set([
  "a",
  "an",
  "and",
  "are",
  "as",
  "at",
  "be",
  "by",
  "for",
  "from",
  "how",
  "if",
  "in",
  "into",
  "is",
  "it",
  "its",
  "of",
  "on",
  "or",
  "that",
  "the",
  "their",
  "then",
  "there",
  "these",
  "this",
  "to",
  "was",
  "were",
  "what",
  "when",
  "where",
  "which",
  "who",
  "why",
  "with",
  "you",
  "your",
  "after",
  "before",
  "during",
  "about",
  "can",
  "could",
  "should",
  "would",
  "do",
  "does",
  "did",
  "done",
  "than",
  "over",
  "under",
  "through",
  "up",
  "down",
  "across",
  "within",
  "without",
  "using",
  "use",
  "used",
  "via",
  "only",
  "also",
  "more",
  "most",
  "less",
  "least",
  "very",
  "much",
  "many",
  "few",
  "some",
  "any",
]);

let runtimeCache = {
  loadedAt: 0,
  cacheKey: "",
  /** The file set the open index was built from; unchanged files reuse it. */
  manifestHash: "",
  retriever: null as KbRetriever | null,
};

type QueryWeights = Map<string, number>;
type CandidateScoreMap = Map<number, number>;
type MatchedTermsMap = Map<number, Set<string>>;
type TokenContributionMap = Map<number, Map<string, number>>;

interface SearchCacheKeyParts {
  allowedPaths: string[] | null;
  query: string;
  mode: string;
  limit: number;
  contextRadius: number;
  maxPerPath: number;
  track: string;
  module: string;
  includeArchive: boolean;
  debug: boolean;
  debugTopN: number;
}

interface RankedCandidate {
  chunk: IndexedChunk;
  baseScore: number;
  score: number;
  matchedTerms: string[];
  rerankAdjustments?: RerankAdjustment[];
  tokenContributions: Map<string, number> | null;
}

interface RerankAdjustment {
  reason: string;
  delta: number;
}

interface RerankArgs {
  chunk: IndexedChunk;
  baseScore: number;
  query: string;
  mode: string;
  matchedTokenCount: number;
  tokenWeights: QueryWeights;
  debug: boolean;
  domain: DomainProfile;
}

interface RerankResult {
  score: number;
  adjustments?: RerankAdjustment[];
}

interface AnchorLine {
  lineOffset: number;
  lineNumber: number;
}

interface DebugCandidateArgs {
  candidates: RankedCandidate[];
  query: string;
  tokenWeights: QueryWeights;
  limit: number;
}

interface FallbackCandidateArgs {
  chunks: IndexedChunk[];
  query: string;
  mode: string;
  domain: DomainProfile;
  activeChunks: (chunk: IndexedChunk) => boolean;
  outScores: CandidateScoreMap;
  outMatchedTerms: MatchedTermsMap;
}

interface ChunkDraft {
  startLine: number;
  endLine: number;
  text: string;
}

export async function getKbRetriever(options: RetrieverOptions = {}): Promise<KbRetriever> {
  const resolved = resolveOptions(options);
  const now = Date.now();

  if (
    !resolved.forceRefresh &&
    runtimeCache.retriever &&
    runtimeCache.cacheKey === resolved.cacheKey &&
    now - runtimeCache.loadedAt < resolved.cacheTtlMs
  ) {
    return runtimeCache.retriever;
  }

  // The re-check always walks and hashes the files, so an outside edit shows
  // on the first call after expiry. When nothing changed, the open index is
  // still current: keep it rather than re-reading the cache file from disk.
  const files =
    resolved.snapshot?.files ??
    (await gatherCandidateFiles(resolved.repoRoot, resolved.scanRoots, resolved.workspace));
  const manifestHash = `${buildManifestHash(files)}::${domainFingerprint(resolved.domain)}`;
  if (
    !resolved.forceRefresh &&
    runtimeCache.retriever &&
    runtimeCache.cacheKey === resolved.cacheKey &&
    runtimeCache.manifestHash === manifestHash
  ) {
    runtimeCache.loadedAt = now;
    return runtimeCache.retriever;
  }

  const indexed = await loadOrBuildIndex(resolved, files, manifestHash);
  const retriever = createRetriever(indexed, resolved);

  runtimeCache = {
    loadedAt: now,
    cacheKey: resolved.cacheKey,
    manifestHash,
    retriever,
  };

  return retriever;
}

function resolveOptions(options: RetrieverOptions): ResolvedRetrieverOptions {
  const workspace = options.workspace;
  const repoRoot = workspace
    ? workspace.realRepoRoot
    : path.resolve(
        options.repoRoot || process.env.KB_MCP_REPO_ROOT || path.join(__dirname, "..", ".."),
      );
  const scanRoots = workspace
    ? [...workspace.scanRoots]
    : normalizeScanRoots(
        options.scanRoots || process.env.KB_MCP_SCAN_ROOTS || DEFAULT_SCAN_ROOTS,
        DEFAULT_SCAN_ROOTS,
      );
  const cachePath = path.resolve(repoRoot, options.cachePath || DEFAULT_INDEX_CACHE_FILE);
  const cacheTtlMs = parsePositiveInt(
    options.cacheTtlMs,
    DEFAULT_INDEX_CACHE_TTL_MS,
    1000,
    10 * 60 * 1000,
  );
  const queryCacheTtlMs = parsePositiveInt(
    options.queryCacheTtlMs ?? process.env.KB_MCP_QUERY_CACHE_TTL_MS,
    DEFAULT_QUERY_CACHE_TTL_MS,
    0,
    10 * 60 * 1000,
  );
  const queryCacheMaxEntries = parsePositiveInt(
    options.queryCacheMaxEntries ?? process.env.KB_MCP_QUERY_CACHE_MAX_ENTRIES,
    DEFAULT_QUERY_CACHE_MAX_ENTRIES,
    10,
    2000,
  );
  const forceRefresh = Boolean(options.forceRefresh);
  const domain = workspace?.domain ?? DEFAULT_DOMAIN_PROFILE;
  const cacheKey = `${repoRoot}::${scanRoots.join(",")}::${cachePath}::${domainFingerprint(domain)}::${workspaceRetrievalGeneration(repoRoot)}`;

  return {
    snapshot: options.snapshot,
    workspace,
    domain,
    repoRoot,
    scanRoots,
    cachePath,
    cacheTtlMs,
    queryCacheTtlMs,
    queryCacheMaxEntries,
    forceRefresh,
    cacheKey,
  };
}

async function loadOrBuildIndex(
  options: ResolvedRetrieverOptions,
  files: CandidateFile[],
  manifestHash: string,
): Promise<RetrieverIndex> {
  if (options.workspace) {
    await authorizeWorkspaceRuntimePath(options.workspace, options.cachePath);
  }

  if (!options.forceRefresh) {
    const cached = await tryLoadCachedIndex(options.cachePath);
    if (cached && cached.version === INDEX_VERSION && cached.manifestHash === manifestHash) {
      return hydrateIndex(cached);
    }
  }

  const built = await buildIndex({
    repoRoot: options.repoRoot,
    workspace: options.workspace,
    domain: options.domain,
    entries:
      options.snapshot?.entries ??
      (await readDocumentEntries(files, options.workspace, options.domain)),
    manifestHash,
    scanRoots: options.scanRoots,
  });

  if (!options.workspace?.readOnly) {
    if (options.workspace) await authorizeWorkspaceWrite(options.workspace, options.cachePath);
    await trySaveCachedIndex(options.cachePath, built);
  }
  return hydrateIndex(built);
}

async function buildIndex({
  entries,
  manifestHash,
  scanRoots,
  domain,
}: {
  repoRoot: string;
  workspace?: WorkspaceContext;
  domain: DomainProfile;
  entries: DocumentSnapshotEntry[];
  manifestHash: string;
  scanRoots: string[];
}): Promise<CachedRetrieverIndex> {
  const docs: IndexedDocument[] = [];
  const chunks: IndexedChunk[] = [];
  const postings = new Map<string, Array<[number, number]>>();
  const docFreq = new Map<string, number>();
  let totalChunkLength = 0;

  for (const { document } of entries) {
    const docId = docs.length;
    const doc = { ...document, id: docId };
    const body = doc.body;
    docs.push(doc);

    const bodyLines = body.split(/\r?\n/);
    const lineOffset = doc.bodyLineOffset ?? 0;
    const docChunks = chunkDocument(bodyLines);
    const aliasText = (doc.aliases || []).join("\n");
    for (const [pieceIndex, piece] of docChunks.entries()) {
      const chunkId = chunks.length;
      // Aliases are alternative names: index them with the first chunk only.
      const indexedText =
        pieceIndex === 0 && aliasText ? `${piece.text}\n${aliasText}` : piece.text;
      const tokens = tokenizeForIndex(indexedText, domain);
      if (!tokens.length) continue;

      const termFreq = new Map<string, number>();
      for (const token of tokens) {
        termFreq.set(token, (termFreq.get(token) || 0) + 1);
      }

      const chunk = {
        id: chunkId,
        docId,
        path: doc.relPath,
        title: doc.title,
        track: doc.track,
        module: doc.module,
        sourceKind: doc.sourceKind,
        isArchive: doc.isArchive,
        startLine: piece.startLine + lineOffset,
        endLine: piece.endLine + lineOffset,
        text: piece.text,
        length: tokens.length,
      };
      chunks.push(chunk);
      totalChunkLength += chunk.length;

      for (const [term, tf] of termFreq.entries()) {
        const termPostings = postings.get(term) || [];
        if (!postings.has(term)) postings.set(term, termPostings);
        termPostings.push([chunk.id, tf]);
        docFreq.set(term, (docFreq.get(term) || 0) + 1);
      }
    }
  }

  const avgChunkLength = chunks.length ? totalChunkLength / chunks.length : 0;

  return {
    version: INDEX_VERSION,
    createdAt: new Date().toISOString(),
    manifestHash,
    scanRoots,
    docs,
    chunks,
    postings: serializeMap(postings),
    docFreq: serializeMap(docFreq),
    avgChunkLength,
  };
}

function createRetriever(indexed: RetrieverIndex, options: ResolvedRetrieverOptions): KbRetriever {
  const { docs, chunks, postings, docFreq, avgChunkLength } = indexed;
  const byPath = new Map(docs.map((doc) => [doc.relPath, doc]));
  const queryCache = new Map<string, { createdAt: number; value: SearchResult }>();
  // Built on first search: the index's words, grouped for word-family and partial matching.
  let termIndex: TermIndex | null = null;
  const getTermIndex = (): TermIndex => (termIndex ??= buildTermIndex(postings.keys()));
  let queryCacheHits = 0;
  let queryCacheMisses = 0;
  // Titles and paths are searchable in SQLite but not in this index's chunks.
  let titleTerms: Set<string> | null = null;

  function containsTerm(text: string): boolean {
    const tokens = tokenizeQuery(text, options.domain);
    if (!tokens.length) return true;
    titleTerms ??= new Set(
      docs.flatMap((doc) => tokenizeForIndex(`${doc.title} ${doc.relPath}`, options.domain)),
    );
    return tokens.every((token) => docFreq.has(token) || titleTerms!.has(token));
  }

  function search(args: SearchArgs = {}): SearchResult {
    const startedAt = Date.now();
    const query = normalizeScalar(args.query);
    if (!query) throw new Error("Missing required argument: query");

    const mode = inferMode(query, normalizeScalar(args.mode) || "auto", options.domain);
    const limit = parsePositiveInt(args.limit, DEFAULT_LIMIT, 1, MAX_LIMIT);
    const contextRadius = parsePositiveInt(args.context, 1, 0, MAX_CONTEXT);
    const maxPerPath = parsePositiveInt(
      args.maxPerPath,
      Math.max(2, Math.ceil(limit / 2)),
      1,
      limit,
    );
    const track = normalizeScalar(args.track);
    const module = normalizeScalar(args.module);
    const includeArchive = Boolean(args.includeArchive);
    const allowedPaths =
      args.allowedPaths === undefined ? null : [...new Set(args.allowedPaths)].sort();
    const disableCache = Boolean(args.disableCache);
    const debug = Boolean(args.debug);
    const debugTopN = parsePositiveInt(args.debugTopN, 5, 1, 25);
    const shouldUseCache = options.queryCacheTtlMs > 0 && !disableCache && !debug;

    const cacheKey = buildSearchCacheKey({
      allowedPaths,
      query,
      mode,
      limit,
      contextRadius,
      maxPerPath,
      track,
      module,
      includeArchive,
      debug,
      debugTopN,
    });

    if (shouldUseCache) {
      const cached = queryCache.get(cacheKey);
      if (cached && Date.now() - cached.createdAt <= options.queryCacheTtlMs) {
        queryCacheHits += 1;
        const cachedResult = cloneSearchResult(cached.value);
        cachedResult.metrics = {
          ...(cachedResult.metrics || {}),
          latencyMs: Date.now() - startedAt,
          cache: {
            hit: true,
            ttlMs: options.queryCacheTtlMs,
          },
        };
        return cachedResult;
      }
      if (cached) queryCache.delete(cacheKey);
      queryCacheMisses += 1;
    }

    const tokenWeights = buildWeightedQueryTokens(query, options.domain);
    // Exact words keep their weight; related words (same family, longer word,
    // compound) score lower and count as a match of the word that was asked.
    const { matchWeights, variantOf } = addWordVariants(tokenWeights, getTermIndex());
    const candidateScores: CandidateScoreMap = new Map();
    const matchedTerms: MatchedTermsMap = new Map();
    const tokenContributions: TokenContributionMap | null = debug ? new Map() : null;

    const allowedPathSet = allowedPaths === null ? null : new Set(allowedPaths);
    const activeChunks = (chunk: IndexedChunk): boolean => {
      if (allowedPathSet && !allowedPathSet.has(chunk.path)) return false;
      if (!includeArchive && chunk.isArchive) return false;
      if (track && chunk.track !== track) return false;
      if (module && chunk.module !== module) return false;
      return true;
    };

    const nChunks = Math.max(chunks.length, 1);
    const idfOf = (token: string): number => {
      const df = docFreq.get(token) || 0;
      return Math.log(1 + (nChunks - df + 0.5) / (df + 0.5));
    };
    // Each asked word scores once per chunk: the best of the word and its
    // related words, never their sum. Otherwise a long text that uses many
    // forms of one word ("handler", "handlers", "handling") outranks the
    // short note that answers the question.
    const bestByWord = new Map<number, Map<string, number>>();
    for (const [token, weight] of matchWeights.entries()) {
      const posting = postings.get(token);
      if (!posting || !posting.length) continue;
      const word = variantOf.get(token) ?? token;
      // A related word never counts as rarer than the word it stands in for,
      // so a rare compound cannot outscore the exact word.
      const idf =
        word !== token && postings.has(word) ? Math.min(idfOf(token), idfOf(word)) : idfOf(token);

      for (const [chunkId, tf] of posting) {
        const chunk = chunks[chunkId];
        if (!chunk || !activeChunks(chunk)) continue;

        const bm25 = bm25Score(tf, chunk.length, avgChunkLength, idf);
        const weightedContribution = bm25 * weight;
        let chunkBest = bestByWord.get(chunkId);
        if (!chunkBest) {
          chunkBest = new Map();
          bestByWord.set(chunkId, chunkBest);
        }
        const previous = chunkBest.get(word) ?? 0;
        if (weightedContribution > previous) {
          chunkBest.set(word, weightedContribution);
          candidateScores.set(
            chunkId,
            (candidateScores.get(chunkId) || 0) + weightedContribution - previous,
          );
        }

        const chunkMatchedTerms = matchedTerms.get(chunkId) || new Set<string>();
        if (!matchedTerms.has(chunkId)) matchedTerms.set(chunkId, chunkMatchedTerms);
        chunkMatchedTerms.add(word);
        if (tokenContributions) {
          if (!tokenContributions.has(chunkId)) tokenContributions.set(chunkId, new Map());
          const chunkTokenContrib = tokenContributions.get(chunkId);
          if (!chunkTokenContrib) continue;
          chunkTokenContrib.set(token, (chunkTokenContrib.get(token) || 0) + weightedContribution);
        }
      }
    }

    if (!candidateScores.size) {
      seedFallbackCandidates({
        chunks,
        query,
        mode,
        domain: options.domain,
        activeChunks,
        outScores: candidateScores,
        outMatchedTerms: matchedTerms,
      });
    }

    const topWindow = Math.max(limit * 12, 80);
    const prelim: RankedCandidate[] = [...candidateScores.entries()]
      .map(([chunkId, baseScore]) => {
        const chunk = chunks[chunkId];
        if (!chunk) throw new Error(`Retrieval candidate references missing chunk ${chunkId}.`);
        const terms = matchedTerms.get(chunkId) || new Set<string>();
        const rerankResult = rerankCandidate({
          chunk,
          baseScore,
          query,
          mode,
          matchedTokenCount: terms.size,
          tokenWeights,
          debug,
          domain: options.domain,
        });
        return {
          chunk,
          baseScore,
          score: rerankResult.score,
          matchedTerms: [...terms],
          rerankAdjustments: rerankResult.adjustments,
          tokenContributions: tokenContributions ? (tokenContributions.get(chunkId) ?? null) : null,
        };
      })
      .sort(
        (a, b) =>
          b.score - a.score ||
          a.chunk.path.localeCompare(b.chunk.path) ||
          a.chunk.startLine - b.chunk.startLine,
      )
      .slice(0, topWindow);

    const deduped = dedupeCandidates(prelim);
    const selected = deduped.slice(0, topWindow);
    const hits: SearchHit[] = [];
    const seenHitKeys = new Set<string>();
    const pathHitCounts = new Map<string, number>();
    for (const item of selected) {
      const pathCount = pathHitCounts.get(item.chunk.path) || 0;
      if (pathCount >= maxPerPath) continue;

      const anchor = chooseAnchorLine(item.chunk, query, matchWeights, variantOf);
      const hitKey = `${item.chunk.path}:${anchor.lineNumber}`;
      if (seenHitKeys.has(hitKey)) continue;
      seenHitKeys.add(hitKey);
      pathHitCounts.set(item.chunk.path, pathCount + 1);

      const context = buildChunkContext(item.chunk, anchor.lineOffset, contextRadius);
      const hit: SearchHit = {
        path: item.chunk.path,
        score: Number(item.score.toFixed(2)),
        lineNumber: anchor.lineNumber,
        endLine: item.chunk.endLine + 1,
        title: item.chunk.title,
        sourceKind: item.chunk.sourceKind,
        track: item.chunk.track,
        module: item.chunk.module,
        snippet: buildSnippet(item.chunk.text, query, matchWeights),
        matchedTokens: item.matchedTerms,
        context,
      };
      if (debug) {
        hit.debug = {
          baseScore: round(item.baseScore),
          rerankAdjustments: item.rerankAdjustments || [],
          tokenContributions: summarizeTokenContributions(item.tokenContributions),
        };
      }
      hits.push(hit);
      if (hits.length >= limit) break;
    }

    const queryTokenList = [...tokenWeights.keys()];
    const evidenceSignals = {
      ...buildEvidenceSignals(hits, queryTokenList),
      ...questionCoverage(tokenWeights, hits[0], (token) => docFreq.get(token) || 0, chunks.length),
    };
    const debugPayload = debug
      ? {
          queryTokens: [...tokenWeights.entries()].map(([token, weight]) => ({
            token,
            weight: round(weight),
            expanded: weight < 1,
          })),
          candidateCountBeforeDedupe: prelim.length,
          candidateCountAfterDedupe: deduped.length,
          topCandidates: buildDebugCandidates({
            candidates: deduped,
            query,
            tokenWeights,
            limit: debugTopN,
          }),
        }
      : undefined;

    const result: SearchResult = {
      query,
      mode,
      queryTokens: queryTokenList,
      filters: {
        track: track || null,
        module: module || null,
        includeArchive,
      },
      retrieval: {
        maxPerPath,
      },
      metrics: {
        latencyMs: Date.now() - startedAt,
        cache: {
          hit: false,
          ttlMs: options.queryCacheTtlMs,
        },
      },
      signals: evidenceSignals,
      hitCount: hits.length,
      hits,
    };
    if (debugPayload) result.debug = debugPayload;

    if (shouldUseCache) {
      queryCache.set(cacheKey, {
        createdAt: Date.now(),
        value: cloneSearchResult(result),
      });
      trimQueryCache(queryCache, options.queryCacheMaxEntries);
    }

    return result;
  }

  function getDocuments() {
    return docs;
  }

  function getStats() {
    const byTrack: Record<string, number> = {};
    const bySourceKind: Record<string, number> = {};
    for (const chunk of chunks) {
      const track = chunk.track || "(none)";
      const kind = chunk.sourceKind || "(none)";
      byTrack[track] = (byTrack[track] || 0) + 1;
      bySourceKind[kind] = (bySourceKind[kind] || 0) + 1;
    }
    return {
      documents: docs.length,
      chunks: chunks.length,
      terms: postings.size,
      queryCache: {
        ttlMs: options.queryCacheTtlMs,
        maxEntries: options.queryCacheMaxEntries,
        currentEntries: queryCache.size,
        hits: queryCacheHits,
        misses: queryCacheMisses,
      },
      byTrack,
      bySourceKind,
    };
  }

  function getDocument(pathOrRelPath: string) {
    return byPath.get(pathOrRelPath) || null;
  }

  return {
    search,
    getDocuments,
    getDocument,
    containsTerm,
    getPassageText: (hit) =>
      chunks.find((chunk) => chunk.path === hit.path && chunk.endLine + 1 === hit.endLine)?.text ??
      "",
    getStats,
    meta: {
      scanRoots: options.scanRoots,
      repoRoot: options.repoRoot,
    },
  };
}

function trimQueryCache(
  cache: Map<string, { createdAt: number; value: SearchResult }>,
  maxEntries: number,
): void {
  while (cache.size > maxEntries) {
    const oldestKey = cache.keys().next().value;
    if (!oldestKey) break;
    cache.delete(oldestKey);
  }
}

function buildSearchCacheKey({
  allowedPaths,
  query,
  mode,
  limit,
  contextRadius,
  maxPerPath,
  track,
  module,
  includeArchive,
  debug,
  debugTopN,
}: SearchCacheKeyParts): string {
  return JSON.stringify({
    allowedPaths,
    q: query.toLowerCase(),
    mode,
    limit,
    contextRadius,
    maxPerPath,
    track: track || "",
    module: module || "",
    includeArchive: Boolean(includeArchive),
    debug: Boolean(debug),
    debugTopN,
  });
}

function cloneSearchResult(result: SearchResult): SearchResult {
  return JSON.parse(JSON.stringify(result));
}

function buildEvidenceSignals(hits: SearchHit[], queryTokens: string[]) {
  const topHits = hits.slice(0, 5);
  const uniqueSources = new Set(topHits.map((hit) => hit.path)).size;
  const topScore = topHits[0]?.score || 0;
  const avgTopScore = topHits.length ? mean(topHits.map((hit) => hit.score || 0)) : 0;
  const coveredTokens = new Set<string>();
  for (const hit of topHits) {
    const matched = Array.isArray(hit.matchedTokens) ? hit.matchedTokens : [];
    for (const token of matched) coveredTokens.add(token);
  }
  const tokenCoverage = queryTokens.length ? coveredTokens.size / queryTokens.length : 0;
  const dominantSourceShare = topHits.length ? Math.max(...sourceShares(topHits)) : 0;
  return {
    topScore: round(topScore),
    avgTopScore: round(avgTopScore),
    uniqueSources,
    tokenCoverage: round(tokenCoverage),
    dominantSourceShare: round(dominantSourceShare),
    hitCount: hits.length,
    backend: "bm25" as const,
  };
}

function sourceShares(hits: SearchHit[]): number[] {
  const counts = new Map<string, number>();
  for (const hit of hits) {
    counts.set(hit.path, (counts.get(hit.path) || 0) + 1);
  }
  return [...counts.values()].map((count) => count / hits.length);
}

function summarizeTokenContributions(
  contribMap: Map<string, number> | null,
): Array<{ token: string; score: number }> {
  if (!(contribMap instanceof Map)) return [];
  return [...contribMap.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 8)
    .map(([token, score]) => ({ token, score: round(score) }));
}

function buildDebugCandidates({ candidates, query, tokenWeights, limit }: DebugCandidateArgs) {
  return candidates.slice(0, limit).map((item) => {
    const anchor = chooseAnchorLine(item.chunk, query, tokenWeights);
    return {
      path: item.chunk.path,
      lineNumber: anchor.lineNumber,
      title: item.chunk.title,
      score: round(item.score),
      baseScore: round(item.baseScore),
      matchedTokens: item.matchedTerms,
      rerankAdjustments: item.rerankAdjustments || [],
      tokenContributions: summarizeTokenContributions(item.tokenContributions),
    };
  });
}

function mean(values: number[]): number {
  if (!values.length) return 0;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function round(value: number): number {
  return Number(Number(value || 0).toFixed(3));
}

function bm25Score(tf: number, docLength: number, avgDocLength: number, idf: number): number {
  const k1 = 1.2;
  const b = 0.75;
  const safeAvg = avgDocLength > 0 ? avgDocLength : 1;
  const numerator = tf * (k1 + 1);
  const denominator = tf + k1 * (1 - b + b * (docLength / safeAvg));
  return idf * (numerator / denominator);
}

function rerankCandidate({
  chunk,
  baseScore,
  query,
  mode,
  matchedTokenCount,
  tokenWeights,
  debug,
  domain,
}: RerankArgs): RerankResult {
  let score = baseScore;
  const adjustments: RerankAdjustment[] = [];
  const queryLower = foldText(query);
  const textLower = foldText(chunk.text);
  const pathLower = foldText(chunk.path);
  const titleLower = foldText(chunk.title || "");

  if (queryLower.length >= 5 && textLower.includes(queryLower)) {
    score += 5;
    if (debug) adjustments.push({ reason: "exact_query_match", delta: 5 });
  }

  const tokenMatchBoost = Math.min(3.2, matchedTokenCount * 0.45);
  score += tokenMatchBoost;
  if (debug && tokenMatchBoost)
    adjustments.push({ reason: "matched_token_count", delta: round(tokenMatchBoost) });

  for (const token of tokenWeights.keys()) {
    const inPath = textHasWordOrFamily(pathLower, token);
    if (inPath) {
      const delta = inPath === "exact" ? 0.35 : 0.3;
      score += delta;
      if (debug) adjustments.push({ reason: `path_token:${token}`, delta });
    }
    const inTitle = textHasWordOrFamily(titleLower, token);
    if (inTitle) {
      const delta = inTitle === "exact" ? 0.55 : 0.45;
      score += delta;
      if (debug) adjustments.push({ reason: `title_token:${token}`, delta });
    }
  }

  if (mode === "domain") {
    if (chunk.sourceKind === "reference-source") {
      score += 2.4;
      if (debug) adjustments.push({ reason: "mode_domain_source_preference", delta: 2.4 });
    }
    if (chunk.track === domain.defaultTrack) {
      score += 1.1;
      if (debug) adjustments.push({ reason: "mode_domain_track_preference", delta: 1.1 });
    }
  } else if (mode === "project") {
    if (chunk.sourceKind === "project") {
      score += 2.8;
      if (debug) adjustments.push({ reason: "mode_project_source_preference", delta: 2.8 });
    }
  }

  for (const rule of applyDomainScoringRules(domain, {
    backend: "bm25",
    mode,
    query,
    sourceKind: chunk.sourceKind,
    module: chunk.module,
    track: chunk.track,
  })) {
    score += rule.boost;
    if (debug) adjustments.push({ reason: rule.id, delta: rule.boost });
  }

  if (chunk.isArchive) {
    score -= 2;
    if (debug) adjustments.push({ reason: "archive_penalty", delta: -2 });
  }
  if (/<\?xml\b/i.test(chunk.text) || /xmlns:/i.test(chunk.text)) {
    score -= 8;
    if (debug) adjustments.push({ reason: "xml_noise_penalty", delta: -8 });
  }
  if ((chunk.text.match(/</g) || []).length >= 8) {
    score -= 4;
    if (debug) adjustments.push({ reason: "markup_density_penalty", delta: -4 });
  }

  return {
    score,
    adjustments: debug ? adjustments : undefined,
  };
}

function dedupeCandidates(candidates: RankedCandidate[]): RankedCandidate[] {
  const seen = new Set<string>();
  const out: RankedCandidate[] = [];
  for (const item of candidates) {
    const key = `${item.chunk.path}::${normalizeSnippetKey(item.chunk.text)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

function normalizeSnippetKey(text: string): string {
  return text.replace(/\s+/g, " ").trim().toLowerCase().slice(0, 180);
}

function chooseAnchorLine(
  chunk: IndexedChunk,
  query: string,
  tokenWeights: QueryWeights,
  related?: Map<string, string>,
): AnchorLine {
  const lines = chunk.text.split(/\r?\n/);
  const queryLower = foldText(query);
  const tokens = [...tokenWeights.keys()];

  let bestOffset = 0;
  let bestScore = -1;
  for (let i = 0; i < lines.length; i += 1) {
    const lower = foldText(lines[i]);
    if (!lower.trim()) continue;

    let lineScore = 0;
    if (queryLower.length >= 4 && lower.includes(queryLower)) lineScore += 10;
    for (const token of tokens) {
      if (lower.includes(token)) lineScore += related?.has(token) ? 1.5 : 2;
    }
    if (lineScore > bestScore) {
      bestScore = lineScore;
      bestOffset = i;
    }
  }

  return {
    lineOffset: bestOffset,
    lineNumber: chunk.startLine + bestOffset + 1,
  };
}

function buildChunkContext(
  chunk: IndexedChunk,
  anchorLineOffset: number,
  radius: number,
): SearchContextRow[] {
  const lines = chunk.text.split(/\r?\n/);
  const start = Math.max(0, anchorLineOffset - radius);
  const end = Math.min(lines.length - 1, anchorLineOffset + radius);
  const out: SearchContextRow[] = [];
  for (let i = start; i <= end; i += 1) {
    out.push({
      lineNumber: chunk.startLine + i + 1,
      text: lines[i],
      isHit: i === anchorLineOffset,
    });
  }
  return out;
}

function buildSnippet(text: string, query: string, tokenWeights: QueryWeights): string {
  const compact = text.replace(/\s+/g, " ").trim();
  if (!compact) return "";

  const { folded: lower, map } = foldWithMap(compact);
  const queryLower = foldText(query);
  if (queryLower.length >= 4) {
    const idx = lower.indexOf(queryLower);
    if (idx >= 0) {
      return trimWindow(compact, map[idx] ?? 0, queryLower.length, 240);
    }
  }

  for (const token of tokenWeights.keys()) {
    const idx = lower.indexOf(token);
    if (idx >= 0) {
      return trimWindow(compact, map[idx] ?? 0, token.length, 240);
    }
  }

  return compact.length > 240 ? `${compact.slice(0, 237)}...` : compact;
}

function trimWindow(text: string, index: number, length: number, maxChars: number): string {
  const pivot = index + Math.floor(length / 2);
  const half = Math.floor(maxChars / 2);
  let start = Math.max(0, pivot - half);
  const end = Math.min(text.length, start + maxChars);
  if (end - start < maxChars) {
    start = Math.max(0, end - maxChars);
  }

  let snippet = text.slice(start, end).trim();
  if (start > 0) snippet = `...${snippet}`;
  if (end < text.length) snippet = `${snippet}...`;
  return snippet;
}

function seedFallbackCandidates({
  chunks,
  query,
  mode,
  domain,
  activeChunks,
  outScores,
  outMatchedTerms,
}: FallbackCandidateArgs): void {
  const queryLower = query.toLowerCase().trim();
  if (!queryLower) return;

  const fallbackTokens = tokenizeQuery(query, domain);
  for (const chunk of chunks) {
    if (!activeChunks(chunk)) continue;
    const textLower = chunk.text.toLowerCase();
    if (!textLower.includes(queryLower)) continue;

    let score = 5;
    for (const token of fallbackTokens) {
      if (textLower.includes(token)) score += 0.8;
    }
    if (mode === "domain" && chunk.track === domain.defaultTrack) score += 1;
    if (mode === "project" && chunk.sourceKind === "project") score += 1.5;

    outScores.set(chunk.id, score);
    outMatchedTerms.set(
      chunk.id,
      new Set(fallbackTokens.filter((token) => textLower.includes(token))),
    );
  }
}

function buildWeightedQueryTokens(query: string, domain: DomainProfile): QueryWeights {
  const tokens = tokenizeQuery(query, domain);
  const weighted: QueryWeights = new Map();

  for (const token of tokens) {
    weighted.set(token, 1);
  }

  for (const token of tokens) {
    const expansions = domain.queryExpansions[token] || [];
    for (const expanded of expansions) {
      const expandedTokens = tokenizeQuery(expanded, domain);
      for (const expandedToken of expandedTokens) {
        if (!expandedToken || STOPWORDS.has(expandedToken)) continue;
        weighted.set(expandedToken, Math.max(weighted.get(expandedToken) || 0, 0.58));
      }
    }
  }

  if (query.toLowerCase().includes("sales order")) {
    weighted.set("sales", Math.max(weighted.get("sales") || 0, 0.9));
    weighted.set("order", Math.max(weighted.get("order") || 0, 0.9));
    weighted.set("so", Math.max(weighted.get("so") || 0, 0.85));
  }
  if (query.toLowerCase().includes("change request")) {
    weighted.set("change", Math.max(weighted.get("change") || 0, 0.9));
    weighted.set("request", Math.max(weighted.get("request") || 0, 0.9));
    weighted.set("cr", Math.max(weighted.get("cr") || 0, 0.85));
  }

  return weighted;
}

function chunkDocument(lines: string[]): ChunkDraft[] {
  const chunks: ChunkDraft[] = [];
  let buffer: string[] = [];
  let bufferChars = 0;
  let chunkStartLine = 0;

  const flush = (lineIndex: number): void => {
    const text = buffer.join("\n").trim();
    // trim() drops leading blank lines; shift the start so line offsets stay true.
    const leadingBlank = buffer.findIndex((line) => line.trim() !== "");
    if (text) {
      chunks.push({
        startLine: chunkStartLine + Math.max(0, leadingBlank),
        endLine: lineIndex,
        text,
      });
    }

    const overlapLines: string[] = [];
    let overlapChars = 0;
    for (let i = buffer.length - 1; i >= 0; i -= 1) {
      const candidate = buffer[i];
      const projected = overlapChars + candidate.length + 1;
      if (overlapLines.length && projected > DEFAULT_CHUNK_OVERLAP) break;
      overlapLines.unshift(candidate);
      overlapChars = projected;
      if (overlapChars >= DEFAULT_CHUNK_OVERLAP) break;
    }

    if (overlapLines.length >= buffer.length) {
      overlapLines.splice(0, Math.max(0, overlapLines.length - 1));
      overlapChars = overlapLines.reduce((sum, line) => sum + line.length + 1, 0);
    }

    chunkStartLine = lineIndex - overlapLines.length + 1;
    buffer = overlapLines;
    bufferChars = overlapChars;
  };

  for (let i = 0; i < lines.length; i += 1) {
    if (!buffer.length) chunkStartLine = i;

    const line = lines[i];
    buffer.push(line);
    bufferChars += line.length + 1;

    const boundary = !line.trim();
    if (bufferChars >= DEFAULT_CHUNK_TARGET && (boundary || bufferChars >= DEFAULT_CHUNK_MAX)) {
      flush(i);
    }
  }

  if (buffer.length) flush(lines.length - 1);
  return chunks;
}

function tokenizeForIndex(text: string, domain: DomainProfile): string[] {
  return tokenizeCore(text, domain, { keepStopwords: false });
}

function tokenizeQuery(text: string, domain: DomainProfile): string[] {
  return tokenizeCore(text, domain, { keepStopwords: false });
}

function tokenizeCore(
  text: string,
  domain: DomainProfile,
  { keepStopwords }: { keepStopwords: boolean },
): string[] {
  const normalized = normalizeForTokenization(text, domain);
  const raw = normalized
    .split(/[^a-z0-9_]+/)
    .map((token) => token.trim())
    .filter(Boolean);

  const out: string[] = [];
  for (const token of raw) {
    if (token.length < 2) continue;
    if (!keepStopwords && STOPWORDS.has(token)) continue;
    if (/^\d+$/.test(token)) continue;
    out.push(token);
  }
  return out;
}

function normalizeForTokenization(text: string, domain: DomainProfile): string {
  let normalized = `${text || ""}`
    .toLowerCase()
    .replace(/\bbrown[\s-]+field\b/g, " brownfield ")
    .replace(/\bgreen[\s-]+field\b/g, " greenfield ")
    // "can't" says nothing a note could hold; "Nia's" and "what's" are Nia and what.
    .replace(/\b[a-z]+n[’']t\b/g, " ")
    .replace(/[’'](?:s|re|ve|ll|d|m)\b/g, " ")
    .replace(/[’']/g, "")
    .replace(/[\u2013\u2014]/g, "-");
  for (const rule of domain.textNormalizations) {
    normalized = normalized.replace(rule.pattern, rule.replacement);
  }
  // Umlauts written out and accents removed, so "Prüfung" and "Pruefung" are one word.
  return foldText(normalized);
}

async function tryLoadCachedIndex(cachePath: string): Promise<CachedRetrieverIndex | null> {
  try {
    const raw = await fs.readFile(cachePath, "utf8");
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function trySaveCachedIndex(
  cachePath: string,
  index: CachedRetrieverIndex | RetrieverIndex,
): Promise<void> {
  try {
    await fs.mkdir(path.dirname(cachePath), { recursive: true });
    await fs.writeFile(cachePath, JSON.stringify(index), "utf8");
  } catch {
    // Cache is an optimization; fail open.
  }
}

function hydrateIndex(payload: CachedRetrieverIndex | RetrieverIndex): RetrieverIndex {
  return {
    version: payload.version,
    createdAt: payload.createdAt,
    manifestHash: payload.manifestHash,
    scanRoots: payload.scanRoots,
    docs: payload.docs || [],
    chunks: payload.chunks || [],
    postings: deserializeMap(payload.postings || []),
    docFreq: deserializeMap(payload.docFreq || []),
    avgChunkLength: Number.isFinite(payload.avgChunkLength) ? payload.avgChunkLength : 0,
  };
}

function serializeMap<T>(map: Map<string, T>): Array<[string, T]> {
  return [...map.entries()];
}

function deserializeMap<T>(serialized: Array<[string, T]> | Map<string, T>): Map<string, T> {
  return serialized instanceof Map ? serialized : new Map(serialized);
}

function inferMode(query: string, explicitMode: string, domain: DomainProfile): SearchMode {
  const resolved = resolveModeAlias(domain, explicitMode);
  if (resolved === "domain" || resolved === "project" || resolved === "generic") return resolved;
  const q = query.toLowerCase();
  if (domain.inferModeProject.some((pattern) => pattern.test(q))) return "project";
  if (domain.inferModeDomain.some((pattern) => pattern.test(q))) return "domain";
  return "generic";
}
