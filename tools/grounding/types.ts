export type SearchMode = "auto" | "domain" | "project" | "generic";
export type RetrievalBackend = "bm25" | "sqlite";
import type { DomainProfile, WorkspaceContext } from "../workspaces/types.js";

export interface Frontmatter {
  [key: string]: string;
}

export interface CandidateFile {
  absPath: string;
  relPath: string;
  size: number;
  mtimeMs: number;
}

export interface DocumentSnapshotEntry {
  file: CandidateFile;
  raw: string;
  document: IndexedDocument;
}

export interface DocumentSnapshot {
  files: CandidateFile[];
  entries: DocumentSnapshotEntry[];
}

export interface RetrieverOptions {
  /** Internal snapshot used to rebuild multiple indexes from one read pass. */
  snapshot?: DocumentSnapshot;
  workspace?: WorkspaceContext;
  repoRoot?: string;
  scanRoots?: string[] | string;
  cachePath?: string;
  cacheTtlMs?: number | string;
  queryCacheTtlMs?: number | string;
  queryCacheMaxEntries?: number | string;
  forceRefresh?: boolean;
}

export interface ResolvedRetrieverOptions {
  snapshot?: DocumentSnapshot;
  workspace?: WorkspaceContext;
  domain: DomainProfile;
  repoRoot: string;
  scanRoots: string[];
  cachePath: string;
  cacheTtlMs: number;
  queryCacheTtlMs: number;
  queryCacheMaxEntries: number;
  forceRefresh: boolean;
  cacheKey: string;
}

export interface SearchArgs {
  /** Exact document scope, applied before ranking. An empty list matches nothing. */
  allowedPaths?: readonly string[];
  query?: string;
  mode?: SearchMode | string;
  limit?: number | string;
  context?: number | string;
  maxPerPath?: number | string;
  track?: string;
  module?: string;
  includeArchive?: boolean;
  disableCache?: boolean;
  debug?: boolean;
  debugTopN?: number | string;
}

export interface IndexedDocument {
  id: number;
  relPath: string;
  title: string;
  track: string;
  module: string;
  sourceKind: string;
  frontmatter: Frontmatter;
  body: string;
  /** File lines before `body` (frontmatter); citations are file-relative. */
  bodyLineOffset?: number;
  /** Frontmatter `aliases`; searchable as alternative names for the document. */
  aliases?: string[];
  isArchive: boolean;
}

export interface IndexedChunk {
  id: number;
  docId: number;
  path: string;
  title: string;
  track: string;
  module: string;
  sourceKind: string;
  isArchive: boolean;
  startLine: number;
  endLine: number;
  text: string;
  length: number;
}

export interface SearchContextRow {
  lineNumber: number;
  text: string;
  isHit: boolean;
}

export interface SearchHitDebug {
  baseScore?: number;
  rerankAdjustments?: unknown[];
  tokenContributions?: unknown;
  [key: string]: unknown;
}

export interface SearchHit {
  path: string;
  score: number;
  lineNumber: number;
  endLine: number;
  title: string;
  sourceKind: string;
  track: string;
  module: string;
  snippet: string;
  matchedTokens: string[];
  context: SearchContextRow[];
  /** Closeness in meaning to the question (cosine), set only by semantic search. */
  similarity?: number;
  debug?: SearchHitDebug;
}

/** One passage of the current index, as semantic search embeds it. */
export interface ChunkRecord {
  id: number;
  path: string;
  title: string;
  track: string;
  module: string;
  isArchive: boolean;
  text: string;
}

export interface EvidenceSignals {
  tokenCoverage: number;
  uniqueSources: number;
  topScore: number;
  dominantSourceShare: number;
  /**
   * Share of the question that the best passage or its note's name contains,
   * where a word counts by how rare it is among the indexed passages: missing "seatpost" weighs
   * far more than missing "work". Comparable between small and large vaults,
   * unlike `topScore`.
   */
  rarityCoverage?: number;
  /** Share of the asked words, without added expansions, that the best passage contains. */
  askedCoverage?: number;
  /** How many words of the question a note would have to contain. */
  askedWords?: number;
  /** How many of them are in the best note's title or file name. */
  askedWordsInName?: number;
  /** The index that produced the result. Scores are in the same units on every backend. */
  backend?: "bm25" | "sqlite";
}

export interface SearchMetrics {
  latencyMs: number;
  cache: {
    hit: boolean;
    ttlMs: number;
  };
}

export interface SearchDebugQueryToken {
  token: string;
  weight: number;
  expanded: boolean;
}

export interface SearchDebugCandidate {
  path?: string;
  lineNumber?: number;
  title?: string;
  score?: number;
  baseScore?: number;
  matchedTokens?: string[];
  rerankAdjustments?: unknown[];
  [key: string]: unknown;
}

export interface SearchDebug {
  queryTokens?: SearchDebugQueryToken[];
  candidateCountBeforeDedupe?: number;
  candidateCountAfterDedupe?: number;
  topCandidates?: SearchDebugCandidate[];
  [key: string]: unknown;
}

export interface SearchResult {
  query: string;
  mode: string;
  backend?: RetrievalBackend;
  queryTokens: string[];
  filters: {
    track: string | null;
    module: string | null;
    includeArchive: boolean;
  };
  retrieval: {
    maxPerPath: number;
  };
  metrics: SearchMetrics;
  signals: EvidenceSignals;
  hitCount: number;
  hits: SearchHit[];
  /**
   * What the question's words alone found, present when `hits` also holds
   * notes found by meaning. Whether to answer is decided from this.
   */
  wordEvidence?: { hits: SearchHit[]; signals: EvidenceSignals };
  /**
   * How likely the first hit answers the question, from 0 to 1, when a local
   * model read the best passages. It then decides instead of the word rules.
   */
  answerLikelihood?: number;
  /** The first two notes hold the same passage with different numbers. */
  answerDisputed?: boolean;
  /** What to read for the answer: the approved passage, then the next best ones. */
  answerPassages?: SearchHit[];
  debug?: SearchDebug;
}

export interface RetrieverStats {
  backend?: RetrievalBackend;
  documents: number;
  chunks: number;
  terms: number;
  queryCache: {
    ttlMs: number;
    maxEntries: number;
    currentEntries: number;
    hits: number;
    misses: number;
  };
  byTrack: Record<string, number>;
  bySourceKind: Record<string, number>;
}

export interface KbRetriever {
  search(args?: SearchArgs): SearchResult;
  getDocuments(): IndexedDocument[];
  /**
   * Documents for the given paths, in path order. Optional: a backend that
   * omits it is read through getDocuments(), so callers must still filter.
   */
  getDocumentsByPath?(paths: readonly string[]): IndexedDocument[];
  getDocument(pathOrRelPath: string): IndexedDocument | null;
  /**
   * Whether any indexed note contains the named term (for example
   * "Nacre-Delta"), read with the index's own tokenizer. Optional.
   */
  containsTerm?(text: string): boolean;
  /** Every passage of the current index build. Optional; needed by semantic search. */
  listChunks?(): { buildId: string; chunks: ChunkRecord[] };
  /** Identity of the current index build, without reading its passages. Optional. */
  getBuildId?(): string;
  /**
   * The given passages as search hits, in the given order, scored by their own
   * words only. Empty when the index was rebuilt since `buildId`. The caller
   * must already have applied the search filters to the ids. Optional.
   */
  getChunkHits?(buildId: string, ids: readonly number[], args: SearchArgs): SearchHit[];
  /** Ids of all passages of one note, in order, for `getChunkHits`. Optional. */
  getNoteChunkIds?(path: string): number[];
  /** The whole passage a hit was cut from; empty when it is gone. Optional. */
  getPassageText?(hit: Pick<SearchHit, "path" | "endLine">): string;
  getStats(): RetrieverStats;
  meta: Record<string, unknown>;
}

export interface RetrieverIndex {
  version: number;
  createdAt: string;
  manifestHash: string;
  scanRoots: string[];
  docs: IndexedDocument[];
  chunks: IndexedChunk[];
  postings: Map<string, Array<[number, number]>>;
  docFreq: Map<string, number>;
  avgChunkLength: number;
}

export interface CachedRetrieverIndex extends Omit<RetrieverIndex, "postings" | "docFreq"> {
  postings: Array<[string, Array<[number, number]>]>;
  docFreq: Array<[string, number]>;
}
