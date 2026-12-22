import { workspaceRetrievalGeneration } from "./invalidation.js";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import { realpathSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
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
import {
  MIN_ASKED_WEIGHT,
  VARIANT_FACTORS,
  foldText,
  foldWithMap,
  questionCoverage,
  relatedWordKind,
  textHasWordOrFamily,
  umlautAlternates,
  wordStem,
  type VariantKind,
  MIN_RARITY_PASSAGES,
  wordRarity,
} from "./word-match.js";
import type { DomainProfile } from "../workspaces/types.js";
import { DEFAULT_SCAN_ROOTS } from "./retriever.js";
import {
  markdownEntry,
  readDocumentEntries,
  buildManifestHash,
  gatherCandidateFiles,
  normalizeScalar,
  normalizeScanRoots,
  parsePositiveInt,
} from "./document-core.js";
import type {
  CandidateFile,
  ChunkRecord,
  DocumentSnapshotEntry,
  IndexedDocument,
  KbRetriever,
  ResolvedRetrieverOptions,
  RetrieverOptions,
  SearchArgs,
  SearchContextRow,
  SearchHit,
  SearchMode,
  SearchResult,
} from "./types.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const INDEX_VERSION = 9;
const DEFAULT_INDEX_CACHE_TTL_MS = 30000;
const DEFAULT_QUERY_CACHE_TTL_MS = 45000;
const DEFAULT_QUERY_CACHE_MAX_ENTRIES = 240;

const DEFAULT_CHUNK_TARGET = 560;
const DEFAULT_CHUNK_MAX = 920;
const DEFAULT_CHUNK_OVERLAP = 140;
const DEFAULT_LIMIT = 8;
const MAX_LIMIT = 30;
const MAX_CONTEXT = 3;

export const STOPWORDS = new Set([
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

interface SqliteOptions extends ResolvedRetrieverOptions {
  scopeId: string;
}

let runtimeCache = {
  loadedAt: 0,
  db: null as DatabaseSync | null,
  cacheKey: "",
  /** The file set the open database was checked against; unchanged files reuse it. */
  manifestHash: "",
  retriever: null as KbRetriever | null,
};

/**
 * The re-check after the TTL expires, while it runs. Calls that arrive during
 * it wait for it instead of each walking and hashing the files again.
 */
let pendingRecheck: { cacheKey: string; retriever: Promise<KbRetriever> } | null = null;

type QueryWeights = Map<string, number>;

interface ChunkDraft {
  startLine: number;
  endLine: number;
  text: string;
}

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

interface SqliteChunkRow {
  id: number;
  path: string;
  title: string;
  sourceKind: string;
  module: string;
  track: string;
  startLine: number;
  endLine: number;
  text: string;
  tokenCount: number;
  isArchive: number;
  rank: number;
}

interface RankedSqliteRow extends SqliteChunkRow {
  score: number;
  baseScore: number;
  matchedTerms: string[];
  rerankAdjustments?: RerankAdjustment[];
}

interface RerankAdjustment {
  reason: string;
  delta: number;
}

interface RunFtsArgs {
  allowedPaths: string[] | null;
  /** False when the index holds no archived chunks, so the archive filter is a no-op. */
  hasArchivedChunks: boolean;
  ftsQuery?: string;
  /** Word families, longer words and compounds; their hits rank below exact hits. */
  broadFtsQuery?: string;
  query: string;
  mode: string;
  track: string;
  module: string;
  includeArchive: boolean;
  windowSize: number;
}

interface RerankRowArgs {
  row: SqliteChunkRow;
  query: string;
  mode: string;
  tokenWeights: QueryWeights;
  debug: boolean;
  domain: DomainProfile;
  matchWord: WordMatcher;
  rarity: (token: string) => number;
}

interface AnchorLine {
  lineOffset: number;
  lineNumber: number;
}

/** Caller-owned immutable index. Never scans a workspace or touches the runtime cache. */
export function openMarkdownSnapshot(notes: readonly { path: string; markdown: string }[]) {
  const options = resolveOptions({ repoRoot: __dirname, scanRoots: ["kb"], queryCacheTtlMs: 0 });
  const entries = notes.map(({ path, markdown }, id) =>
    markdownEntry(
      { relPath: path, absPath: path, size: Buffer.byteLength(markdown), mtimeMs: 0 },
      markdown,
      id,
    ),
  );
  const db = new DatabaseSync(":memory:");
  try {
    rebuildDatabase(db, options, entries, "isolated");
    // Before the lock: the retriever sets up its connection-local tables.
    const retriever = createSqliteRetriever(db, options);
    db.exec("PRAGMA query_only=ON");
    return { retriever, close: () => db.close() };
  } catch (error) {
    db.close();
    throw error;
  }
}

export async function getSqliteKbRetriever(options: RetrieverOptions = {}): Promise<KbRetriever> {
  const resolved = resolveOptions(options);
  if (
    !resolved.forceRefresh &&
    runtimeCache.retriever &&
    runtimeCache.cacheKey === resolved.cacheKey &&
    Date.now() - runtimeCache.loadedAt < resolved.cacheTtlMs
  ) {
    return runtimeCache.retriever;
  }

  // Many calls can arrive together once the TTL expires. They share one
  // re-check rather than each walking the files: with N calls in flight, N
  // walks contend for the same disk and threads and all of them finish late.
  // A forced refresh still runs its own re-check, so it always sees the files
  // as they are when it was asked, and a caller-supplied snapshot walks nothing.
  if (resolved.forceRefresh || resolved.snapshot) return recheckSqliteKbRetriever(resolved);
  if (pendingRecheck?.cacheKey === resolved.cacheKey) return pendingRecheck.retriever;
  const recheck = {
    cacheKey: resolved.cacheKey,
    retriever: recheckSqliteKbRetriever(resolved),
  };
  pendingRecheck = recheck;
  try {
    return await recheck.retriever;
  } finally {
    if (pendingRecheck === recheck) pendingRecheck = null;
  }
}

async function recheckSqliteKbRetriever(resolved: SqliteOptions): Promise<KbRetriever> {
  // The re-check always walks and hashes the files, so an outside edit shows
  // on the first call after expiry. Check the open database too, since
  // another process can rebuild it without changing our in-memory manifest.
  const files =
    resolved.snapshot?.files ??
    (await gatherCandidateFiles(resolved.repoRoot, resolved.scanRoots, resolved.workspace));
  const manifestHash = buildManifestHash(files);
  if (
    !resolved.forceRefresh &&
    runtimeCache.retriever &&
    runtimeCache.cacheKey === resolved.cacheKey &&
    runtimeCache.manifestHash === manifestHash &&
    runtimeCache.db &&
    isDatabaseCurrent(runtimeCache.db, resolved.scopeId, manifestHash)
  ) {
    runtimeCache.loadedAt = Date.now();
    return runtimeCache.retriever;
  }

  const db = await loadOrBuildDatabase(resolved, files, manifestHash);
  const retriever = createSqliteRetriever(db, resolved);
  runtimeCache = {
    loadedAt: Date.now(),
    db,
    cacheKey: resolved.cacheKey,
    manifestHash,
    retriever,
  };
  return retriever;
}

function resolveOptions(options: RetrieverOptions): SqliteOptions {
  const workspace = options.workspace;
  const repoRoot = workspace
    ? workspace.realRepoRoot
    : realpathSync(
        options.repoRoot || process.env.KB_MCP_REPO_ROOT || path.join(__dirname, "..", ".."),
      );
  const scanRoots = workspace
    ? [...workspace.scanRoots]
    : normalizeScanRoots(
        options.scanRoots || process.env.KB_MCP_SCAN_ROOTS || DEFAULT_SCAN_ROOTS,
        DEFAULT_SCAN_ROOTS,
      );
  const domain = workspace?.domain ?? DEFAULT_DOMAIN_PROFILE;
  const roots = [...new Set(scanRoots.map((root) => path.resolve(repoRoot, root)))].sort();
  const scopeId = crypto
    .createHash("sha256")
    .update(JSON.stringify([repoRoot, roots, domainFingerprint(domain)]))
    .digest("hex");
  const cachePath = path.resolve(
    repoRoot,
    options.cachePath || process.env.KB_MCP_SQLITE_PATH || `.cache/kb-retriever-${scopeId}.sqlite`,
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
  const cacheKey = JSON.stringify([
    scopeId,
    cachePath,
    workspace?.readOnly,
    queryCacheTtlMs,
    queryCacheMaxEntries,
    workspaceRetrievalGeneration(repoRoot),
  ]);
  return {
    scopeId,
    snapshot: options.snapshot,
    workspace,
    domain,
    repoRoot,
    scanRoots,
    cachePath,
    cacheTtlMs: parsePositiveInt(
      options.cacheTtlMs,
      DEFAULT_INDEX_CACHE_TTL_MS,
      1000,
      10 * 60 * 1000,
    ),
    queryCacheTtlMs,
    queryCacheMaxEntries,
    forceRefresh,
    cacheKey,
  };
}

async function loadOrBuildDatabase(
  options: SqliteOptions,
  files: CandidateFile[],
  manifestHash: string,
): Promise<DatabaseSync> {
  if (options.workspace) {
    await authorizeWorkspaceRuntimePath(options.workspace, options.cachePath);
  }
  if (!options.workspace?.readOnly) {
    if (options.workspace) await authorizeWorkspaceWrite(options.workspace, options.cachePath);
    await fs.mkdir(path.dirname(options.cachePath), { recursive: true });
  }

  const db = new DatabaseSync(options.workspace?.readOnly ? ":memory:" : options.cachePath);
  const { scopeId } = options;
  try {
    db.exec("PRAGMA busy_timeout = 10000; PRAGMA foreign_keys = ON;");
    db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
    if (!options.forceRefresh && isDatabaseCurrent(db, scopeId, manifestHash)) return db;

    // Never await filesystem work while holding a synchronous SQLite lock.
    const entries =
      options.snapshot?.entries ??
      (await readDocumentEntries(files, options.workspace, options.domain));
    transaction(db, "BEGIN IMMEDIATE", () => {
      // Another builder may have committed while we read Markdown or waited.
      const current = matchesManifest(readMetadata(db, scopeId), manifestHash);
      if (!current || options.forceRefresh) rebuildDatabase(db, options, entries, manifestHash);
    });
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function transaction<T>(db: DatabaseSync, begin: "BEGIN" | "BEGIN IMMEDIATE", run: () => T): T {
  db.exec(begin);
  try {
    const result = run();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

// Only an empty file can acquire a new identity. An older explicit cache
// cannot prove its scope, even if its manifest or scan_roots happen to match.
function readMetadata(db: DatabaseSync, scopeId: string) {
  if (!db.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get()) return null;
  const metadata = new Map(
    db
      .prepare("SELECT key, value FROM metadata")
      .all()
      .map((row) => [row.key, row.value]),
  );
  if (metadata.get("scope_id") !== scopeId) {
    throw new Error(
      "SQLite index scope mismatch or legacy cache. Choose a new KB_MCP_SQLITE_PATH for this repository, scan roots and domain.",
    );
  }
  return metadata;
}

function matchesManifest(metadata: ReturnType<typeof readMetadata>, manifestHash: string): boolean {
  return (
    Number(metadata?.get("index_version")) === INDEX_VERSION &&
    metadata?.get("manifest_hash") === manifestHash
  );
}

function isDatabaseCurrent(db: DatabaseSync, scopeId: string, manifestHash: string): boolean {
  return transaction(db, "BEGIN", () => matchesManifest(readMetadata(db, scopeId), manifestHash));
}

function rebuildDatabase(
  db: DatabaseSync,
  { domain, scanRoots, scopeId }: SqliteOptions,
  entries: DocumentSnapshotEntry[],
  manifestHash: string,
): void {
  db.exec(`
    DROP TABLE IF EXISTS metadata;
    DROP TABLE IF EXISTS aliases;
    DROP TABLE IF EXISTS terms;
    DROP TABLE IF EXISTS chunks;
    DROP TABLE IF EXISTS documents;
    DROP TABLE IF EXISTS query_log;
    DROP TABLE IF EXISTS embeddings;
    DROP TABLE IF EXISTS fts_chunks;
    DROP TABLE IF EXISTS vocab_trigram;

    CREATE TABLE metadata (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE documents (
      id INTEGER PRIMARY KEY,
      path TEXT NOT NULL UNIQUE,
      title TEXT NOT NULL,
      source_kind TEXT NOT NULL,
      module TEXT,
      track TEXT,
      status TEXT,
      type TEXT,
      updated TEXT,
      body TEXT NOT NULL,
      frontmatter_json TEXT NOT NULL,
      mtime_ms REAL NOT NULL,
      size INTEGER NOT NULL,
      content_hash TEXT NOT NULL,
      is_archive INTEGER NOT NULL DEFAULT 0,
      body_line_offset INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE chunks (
      id INTEGER PRIMARY KEY,
      document_id INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
      chunk_index INTEGER NOT NULL,
      path TEXT NOT NULL,
      title TEXT NOT NULL,
      source_kind TEXT NOT NULL,
      module TEXT,
      track TEXT,
      start_line INTEGER NOT NULL,
      end_line INTEGER NOT NULL,
      text TEXT NOT NULL,
      token_count INTEGER NOT NULL,
      is_archive INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE terms (
      normalized_term TEXT PRIMARY KEY,
      display_title TEXT NOT NULL,
      path TEXT NOT NULL,
      short_answer TEXT
    );

    CREATE TABLE aliases (
      alias TEXT PRIMARY KEY,
      target_kind TEXT NOT NULL,
      target_path TEXT NOT NULL,
      confidence REAL NOT NULL DEFAULT 1
    );

    CREATE TABLE embeddings (
      chunk_id INTEGER PRIMARY KEY REFERENCES chunks(id) ON DELETE CASCADE,
      provider TEXT,
      model TEXT,
      vector_json TEXT
    );

    CREATE TABLE query_log (
      id INTEGER PRIMARY KEY,
      created_at TEXT NOT NULL,
      backend TEXT NOT NULL,
      latency_ms REAL NOT NULL,
      hit_count INTEGER NOT NULL,
      mode TEXT,
      track TEXT,
      module TEXT
    );

    CREATE VIRTUAL TABLE fts_chunks USING fts5(
      text,
      title,
      path,
      content='chunks',
      content_rowid='id',
      tokenize='unicode61'
    );

    CREATE INDEX idx_documents_path ON documents(path);
    CREATE INDEX idx_documents_module_track ON documents(module, track);
    CREATE INDEX idx_chunks_path ON chunks(path);
    CREATE INDEX idx_chunks_module_track ON chunks(module, track);
  `);

  const insertDocument = db.prepare(`
    INSERT INTO documents
      (id, path, title, source_kind, module, track, status, type, updated, mtime_ms, size, content_hash, is_archive, body, frontmatter_json, body_line_offset)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertChunk = db.prepare(`
    INSERT INTO chunks
      (id, document_id, chunk_index, path, title, source_kind, module, track, start_line, end_line, text, token_count, is_archive)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertFts = db.prepare(
    "INSERT INTO fts_chunks(rowid, text, title, path) VALUES (?, ?, ?, ?)",
  );
  const insertTerm = db.prepare(`
    INSERT OR REPLACE INTO terms (normalized_term, display_title, path, short_answer)
    VALUES (?, ?, ?, ?)
  `);
  const insertAlias = db.prepare(`
    INSERT OR REPLACE INTO aliases (alias, target_kind, target_path, confidence)
    VALUES (?, ?, ?, ?)
  `);
  const setMeta = db.prepare("INSERT OR REPLACE INTO metadata (key, value) VALUES (?, ?)");

  let docId = 0;
  let chunkId = 0;
  let archivedChunks = 0;
  for (const { file, raw, document } of entries) {
    const { body, frontmatter, title, sourceKind, track, module } = document;
    // Aliases are alternative names, searchable through the FTS title column.
    const searchTitle = [title, ...(document.aliases || [])].join(" ");
    const lineOffset = document.bodyLineOffset ?? 0;
    const status = normalizeScalar(frontmatter.status);
    const type = normalizeScalar(frontmatter.type);
    const updated = normalizeScalar(frontmatter.updated);
    const contentHash = crypto.createHash("sha1").update(raw).digest("hex");
    const isArchive = document.isArchive ? 1 : 0;

    insertDocument.run(
      docId,
      file.relPath,
      title,
      sourceKind,
      module,
      track,
      status,
      type,
      updated,
      file.mtimeMs,
      file.size,
      contentHash,
      isArchive,
      body,
      JSON.stringify(frontmatter),
      lineOffset,
    );

    if (sourceKind === "kb-term") {
      const normalizedTerm = normalizeTermKey(path.basename(file.relPath, ".md"));
      if (normalizedTerm) {
        insertTerm.run(normalizedTerm, title, file.relPath, extractFastTermSummary(body));
        insertAlias.run(normalizedTerm, "term", file.relPath, 1);
        insertAlias.run(normalizeTermKey(title), "term", file.relPath, 1);
      }
    } else if (sourceKind === "kb-topic") {
      insertAlias.run(
        normalizeAliasKey(path.basename(file.relPath, ".md")),
        "topic",
        file.relPath,
        0.96,
      );
      insertAlias.run(normalizeAliasKey(title), "topic", file.relPath, 0.96);
    }

    const pieces = chunkDocument(body.split(/\r?\n/));
    let chunkIndex = 0;
    for (const piece of pieces) {
      const tokens = tokenizeQuery(piece.text, domain);
      if (!tokens.length) continue;
      insertChunk.run(
        chunkId,
        docId,
        chunkIndex,
        file.relPath,
        title,
        sourceKind,
        module,
        track,
        piece.startLine + lineOffset,
        piece.endLine + lineOffset,
        piece.text,
        tokens.length,
        isArchive,
      );
      insertFts.run(chunkId, piece.text, searchTitle, file.relPath);
      archivedChunks += isArchive;
      chunkId += 1;
      chunkIndex += 1;
    }

    docId += 1;
  }

  buildCompoundVocabulary(db);
  // Narrow covering index: filters read it instead of the chunk rows, whose
  // text makes every matched row a random page read on a large corpus.
  db.exec("CREATE INDEX idx_chunks_filter ON chunks(id, is_archive, track, module, path);");
  setMeta.run("archived_chunks", String(archivedChunks));
  setMeta.run("index_version", String(INDEX_VERSION));
  setMeta.run("manifest_hash", manifestHash);
  setMeta.run("scan_roots", scanRoots.join(","));
  setMeta.run("built_at", new Date().toISOString());
  setMeta.run("scope_id", scopeId);
  setMeta.run("build_id", crypto.randomUUID());
}

function createSqliteRetriever(db: DatabaseSync, options: SqliteOptions): KbRetriever {
  // Here and not on first use: a caller may set the connection to query-only,
  // which also forbids temporary tables.
  db.exec(
    "CREATE VIRTUAL TABLE IF NOT EXISTS temp.fts_term_frequency USING fts5vocab(main, fts_chunks, row)",
  );
  const queryCache = new Map<string, { createdAt: number; value: SearchResult }>();
  let buildId: string | undefined;
  // Validate before even a query-cache hit. All evidence reads use the same
  // snapshot as the identity check, including lookups outside search().
  function read<T>(run: (hasArchivedChunks: boolean) => T): T {
    return transaction(db, "BEGIN", () => {
      const metadata = readMetadata(db, options.scopeId);
      if (!metadata || Number(metadata.get("index_version")) !== INDEX_VERSION) {
        throw new Error("SQLite index unavailable or incompatible. Refresh the index.");
      }
      const currentBuild = String(metadata.get("build_id"));
      if (currentBuild !== buildId) {
        queryCache.clear();
        buildId = currentBuild;
      }
      return run(Number(metadata.get("archived_chunks") ?? 1) > 0);
    });
  }
  let queryCacheHits = 0;
  let queryCacheMisses = 0;

  function search(args: SearchArgs, hasArchivedChunks: boolean): SearchResult {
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
          cache: { hit: true, ttlMs: options.queryCacheTtlMs },
        };
        return cachedResult;
      }
      if (cached) queryCache.delete(cacheKey);
      queryCacheMisses += 1;
    }

    const tokenWeights = buildWeightedQueryTokens(query, options.domain);
    // Expansion words ("model context protocol" for "mcp") weigh less than the
    // words asked. FTS5 cannot weight one term of a query, so they join only the
    // broad query: they still find notes that use them, without counting as
    // full query words in the main ranking.
    const queryTokens = [...tokenWeights]
      .filter(([, weight]) => weight >= MIN_EXACT_QUERY_WEIGHT)
      .map(([token]) => token);
    const expansionTokens = [...tokenWeights]
      .filter(([, weight]) => weight < MIN_EXACT_QUERY_WEIGHT)
      .map(([token]) => token);
    const { exact: ftsQuery, broad: broadFtsQuery } = buildFtsQuery(
      queryTokens,
      compoundTerms(db, queryTokens),
      expansionTokens,
    );
    const sqlRows = runFtsQuery(db, {
      allowedPaths,
      hasArchivedChunks,
      ftsQuery,
      broadFtsQuery,
      query,
      mode,
      track,
      module,
      includeArchive,
      windowSize: Math.max(limit * 14, 90),
    });

    const matchWord = createWordMatcher();
    const reranked: RankedSqliteRow[] = sqlRows.map((row: SqliteChunkRow) =>
      rerankRow({
        row,
        query,
        mode,
        tokenWeights,
        debug,
        domain: options.domain,
        matchWord,
        rarity,
      }),
    );
    // Like the BM25 backend, a chunk none of whose words match a query word
    // (found only through its path, title or a longer word) is left out,
    // unless no chunk matches at all.
    const withWords = reranked.filter((row) => row.matchedTerms.length > 0);
    const ranked: RankedSqliteRow[] = (withWords.length ? withWords : reranked).sort(
      (a, b) => b.score - a.score || a.path.localeCompare(b.path) || a.startLine - b.startLine,
    );

    const hits: SearchHit[] = [];
    const seenHitKeys = new Set<string>();
    const pathHitCounts = new Map<string, number>();
    for (const item of ranked) {
      const pathCount = pathHitCounts.get(item.path) || 0;
      if (pathCount >= maxPerPath) continue;

      const anchor = chooseAnchorLine(item, query, tokenWeights);
      const hitKey = `${item.path}:${anchor.lineNumber}`;
      if (seenHitKeys.has(hitKey)) continue;
      seenHitKeys.add(hitKey);
      pathHitCounts.set(item.path, pathCount + 1);

      const hit = toSearchHit(item, anchor, query, tokenWeights, contextRadius);
      if (debug) {
        hit.debug = {
          baseScore: round(item.baseScore),
          rerankAdjustments: item.rerankAdjustments || [],
        };
      }
      hits.push(hit);
      if (hits.length >= limit) break;
    }

    const queryTokenList = [...tokenWeights.keys()];
    const result: SearchResult = {
      query,
      mode,
      backend: "sqlite" as const,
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
        cache: { hit: false, ttlMs: options.queryCacheTtlMs },
      },
      signals: {
        ...buildEvidenceSignals(hits, queryTokenList),
        ...questionCoverage(tokenWeights, hits[0], passagesWith, passageCount()),
      },
      hitCount: hits.length,
      hits,
    };
    if (debug) {
      result.debug = {
        queryTokens: [...tokenWeights.entries()].map(([token, weight]) => ({
          token,
          weight: round(weight),
          expanded: weight < 1,
        })),
        topCandidates: ranked.slice(0, debugTopN).map((item: RankedSqliteRow) => ({
          path: item.path,
          lineNumber: chooseAnchorLine(item, query, tokenWeights).lineNumber,
          title: item.title,
          score: round(item.score),
          baseScore: round(item.baseScore),
          matchedTokens: item.matchedTerms,
          rerankAdjustments: item.rerankAdjustments || [],
        })),
      };
    }

    if (shouldUseCache) {
      queryCache.set(cacheKey, { createdAt: Date.now(), value: cloneSearchResult(result) });
      trimQueryCache(queryCache, options.queryCacheMaxEntries);
    }

    return result;
  }

  const DOCUMENT_COLUMNS = `
      id,
      path AS relPath,
      title,
      track,
      module,
      source_kind AS sourceKind,
      status,
      type,
      updated,
      body,
      frontmatter_json,
      body_line_offset AS bodyLineOffset,
      is_archive AS isArchive`;

  function toIndexedDocument(row: Record<string, unknown>): IndexedDocument {
    return {
      id: Number(row.id || 0),
      relPath: `${row.relPath || ""}`,
      title: `${row.title || ""}`,
      track: `${row.track || ""}`,
      module: `${row.module || ""}`,
      sourceKind: `${row.sourceKind || ""}`,
      frontmatter: JSON.parse(String(row.frontmatter_json || "{}")),
      body: String(row.body || ""),
      bodyLineOffset: Number(row.bodyLineOffset || 0),
      isArchive: Boolean(row.isArchive),
    };
  }

  function getDocuments(): IndexedDocument[] {
    return db
      .prepare(`SELECT ${DOCUMENT_COLUMNS} FROM documents ORDER BY path`)
      .all()
      .map(toIndexedDocument);
  }

  function getDocumentsByPath(paths: readonly string[]): IndexedDocument[] {
    if (!paths.length) return [];
    return db
      .prepare(
        `SELECT ${DOCUMENT_COLUMNS} FROM documents WHERE path IN (SELECT value FROM json_each(?)) ORDER BY path`,
      )
      .all(JSON.stringify([...new Set(paths)]))
      .map(toIndexedDocument);
  }

  let termFrequency: ReturnType<DatabaseSync["prepare"]> | null = null;
  /** Passages that contain the word, read from the full-text index's own vocabulary. */
  function passagesWith(token: string): number {
    termFrequency ??= db.prepare("SELECT doc FROM temp.fts_term_frequency WHERE term = ?");
    // The index stores "Prüfung" as "prufung"; question words write it out.
    return Math.max(
      ...[token, ...umlautAlternates(token)].map((spelling) =>
        Number(termFrequency!.get(spelling)?.doc || 0),
      ),
    );
  }

  /** Between 0 for a word in every passage and 1 for a word in none. */
  function rarity(token: string): number {
    const corpus = Math.max(passageCount(), MIN_RARITY_PASSAGES);
    return wordRarity(passagesWith(token), corpus) / Math.log(1 + corpus);
  }

  let passages: { buildId: string | undefined; count: number } | null = null;
  function passageCount(): number {
    if (!passages || passages.buildId !== buildId) {
      const row = db.prepare("SELECT COUNT(*) AS count FROM chunks").get();
      passages = { buildId, count: Number(row?.count || 0) };
    }
    return passages.count;
  }

  function listChunks(): { buildId: string; chunks: ChunkRecord[] } {
    const rows = db
      .prepare(
        "SELECT id, path, title, track, module, is_archive AS isArchive, text FROM chunks ORDER BY id",
      )
      .all() as unknown as Array<Omit<ChunkRecord, "isArchive"> & { isArchive: number }>;
    return {
      buildId: String(buildId),
      chunks: rows.map((row) => ({
        id: Number(row.id),
        path: row.path,
        title: row.title,
        track: row.track || "",
        module: row.module || "",
        isArchive: Boolean(row.isArchive),
        text: row.text,
      })),
    };
  }

  function getNoteChunkIds(path: string): number[] {
    const rows = db.prepare("SELECT id FROM chunks WHERE path = ? ORDER BY id").all(path);
    return rows.map((row) => Number(row.id));
  }

  function getPassageText(hit: Pick<SearchHit, "path" | "endLine">): string {
    const row = db
      .prepare("SELECT text FROM chunks WHERE path = ? AND end_line = ? LIMIT 1")
      .get(hit.path, Number(hit.endLine) - 1);
    return String(row?.text ?? "");
  }

  function getChunkHits(expectedBuild: string, ids: readonly number[], args: SearchArgs) {
    if (expectedBuild !== buildId || !ids.length) return [];
    const query = normalizeScalar(args.query);
    if (!query) throw new Error("Missing required argument: query");
    const mode = inferMode(query, normalizeScalar(args.mode) || "auto", options.domain);
    const contextRadius = parsePositiveInt(args.context, 1, 0, MAX_CONTEXT);
    const tokenWeights = buildWeightedQueryTokens(query, options.domain);
    const matchWord = createWordMatcher();
    const rows = db
      .prepare(
        `SELECT id, path, title, source_kind AS sourceKind, module, track, start_line AS startLine,
           end_line AS endLine, text, token_count AS tokenCount, is_archive AS isArchive, 0 AS rank
         FROM chunks WHERE id IN (SELECT value FROM json_each(?))`,
      )
      .all(JSON.stringify([...new Set(ids)])) as unknown as SqliteChunkRow[];
    const byId = new Map(rows.map((row) => [Number(row.id), row]));
    return ids.flatMap((id) => {
      const row = byId.get(id);
      if (!row) return [];
      const item = rerankRow({
        row,
        query,
        mode,
        tokenWeights,
        debug: false,
        domain: options.domain,
        matchWord,
        rarity,
      });
      const anchor = chooseAnchorLine(item, query, tokenWeights);
      return [toSearchHit(item, anchor, query, tokenWeights, contextRadius)];
    });
  }

  let phraseLookup: ReturnType<DatabaseSync["prepare"]> | null = null;
  function containsTerm(text: string): boolean {
    const phrase = `${text || ""}`.replace(/"/g, " ").trim();
    if (!/[\p{L}\p{N}]{2,}/u.test(phrase)) return true;
    try {
      phraseLookup ??= db.prepare(
        "SELECT 1 AS found FROM fts_chunks WHERE fts_chunks MATCH ? LIMIT 1",
      );
      return Boolean(phraseLookup.get(`"${phrase}"`));
    } catch {
      // Never abstain because the check itself failed.
      return true;
    }
  }

  function getStats() {
    const docs = Number(db.prepare("SELECT COUNT(*) AS count FROM documents").get()?.count || 0);
    const chunks = Number(db.prepare("SELECT COUNT(*) AS count FROM chunks").get()?.count || 0);
    const terms = Number(db.prepare("SELECT COUNT(*) AS count FROM terms").get()?.count || 0);
    return {
      backend: "sqlite" as const,
      documents: docs,
      chunks,
      terms,
      queryCache: {
        ttlMs: options.queryCacheTtlMs,
        maxEntries: options.queryCacheMaxEntries,
        currentEntries: queryCache.size,
        hits: queryCacheHits,
        misses: queryCacheMisses,
      },
      byTrack: countBy(db, "track"),
      bySourceKind: countBy(db, "source_kind"),
    };
  }

  function getDocument(pathOrRelPath: string): IndexedDocument | null {
    const row = db.prepare("SELECT * FROM documents WHERE path = ?").get(pathOrRelPath);
    if (!row) return null;
    return {
      id: Number(row.id || 0),
      relPath: `${row.path || ""}`,
      title: `${row.title || ""}`,
      track: `${row.track || ""}`,
      module: `${row.module || ""}`,
      sourceKind: `${row.source_kind || ""}`,
      frontmatter: JSON.parse(String(row.frontmatter_json || "{}")),
      body: String(row.body || ""),
      isArchive: Boolean(row.is_archive),
    };
  }

  return {
    search: (args = {}) => read((archived) => search(args, archived)),
    getDocuments: () => read(getDocuments),
    getDocumentsByPath: (paths) => read(() => getDocumentsByPath(paths)),
    getDocument: (file) => read(() => getDocument(file)),
    containsTerm: (text) => read(() => containsTerm(text)),
    listChunks: () => read(listChunks),
    getBuildId: () => read(() => String(buildId)),
    getNoteChunkIds: (path) => read(() => getNoteChunkIds(path)),
    getPassageText: (hit) => read(() => getPassageText(hit)),
    getChunkHits: (build, ids, args) => read(() => getChunkHits(build, ids, args)),
    getStats: () => read(getStats),
    meta: {
      backend: "sqlite",
      scanRoots: options.scanRoots,
      repoRoot: options.repoRoot,
      cachePath: options.cachePath,
    },
  };
}

function toSearchHit(
  item: RankedSqliteRow,
  anchor: AnchorLine,
  query: string,
  tokenWeights: QueryWeights,
  contextRadius: number,
): SearchHit {
  return {
    path: item.path,
    score: Number(item.score.toFixed(2)),
    lineNumber: anchor.lineNumber,
    endLine: item.endLine + 1,
    title: item.title,
    sourceKind: item.sourceKind,
    track: item.track,
    module: item.module,
    snippet: buildSnippet(item.text, query, tokenWeights),
    matchedTokens: item.matchedTerms,
    context: buildChunkContext(item, anchor.lineOffset, contextRadius),
  };
}

/** A hit found only through a related word ranks at this share of its FTS score. */
const BROAD_MATCH_RANK_FACTOR = 0.7;
/**
 * Ranking weights, tuned on half of 558 questions over eight sets of notes and
 * checked on the other half (docs/retrieval-quality.md). A title or alias says
 * what a note is about, so its words count more than words in the text.
 */
const COLUMN_WEIGHTS = "1, 5, 1"; // text, title, path
/** A passage found by the word itself also counts its related words at this share. */
const RELATED_WORDS_SHARE = 0.5;
/** What a query word found in the passage adds, times the word's rarity. */
const WORD_BONUS = 4;
/** Keeps scores in the range that confidence thresholds and scoring rules expect. */
const FTS_RANK_FACTOR = 0.5;
/**
 * The reranker works on FTS5 bm25() times this factor, and every rerank
 * adjustment shared with the BM25 backend is scaled with it. Workspace scoring
 * rules for the sqlite backend and the domain project penalty are written in
 * these units. Reported scores are divided back, so hit scores and signals
 * read like BM25-backend scores.
 */
const SQLITE_SCORE_SCALE = 100;
/** Query words weighted below this (expansions) join only the broad FTS query. */
const MIN_EXACT_QUERY_WEIGHT = MIN_ASKED_WEIGHT;

export function runFtsQuery(
  db: DatabaseSync,
  {
    ftsQuery,
    broadFtsQuery,
    query,
    mode,
    track,
    module,
    includeArchive,
    windowSize,
    allowedPaths,
    hasArchivedChunks,
  }: RunFtsArgs,
): SqliteChunkRow[] {
  const rows: SqliteChunkRow[] = [];
  // Rank first, over the FTS index and the narrow filter index only; then
  // read full rows for the window alone. Joining every matched chunk row
  // before ORDER BY ... LIMIT read hundreds of thousands of rows per query.
  const fetchRows = db.prepare(
    `
      SELECT
        c.id,
        c.path,
        c.title,
        c.source_kind AS sourceKind,
        c.module,
        c.track,
        c.start_line AS startLine,
        c.end_line AS endLine,
        c.text,
        c.token_count AS tokenCount,
        c.is_archive AS isArchive
      FROM chunks c
      WHERE c.id IN (SELECT value FROM json_each(?))
    `,
  );
  const match = (expression: string): SqliteChunkRow[] => {
    const filters: string[] = [];
    const params: string[] = [expression];
    if (!includeArchive && hasArchivedChunks) filters.push("c.is_archive = 0");
    if (track) {
      filters.push("c.track = ?");
      params.push(track);
    }
    if (module) {
      filters.push("c.module = ?");
      params.push(module);
    }
    if (allowedPaths !== null) {
      filters.push("c.path IN (SELECT value FROM json_each(?))");
      params.push(JSON.stringify(allowedPaths));
    }
    const limit = Math.max(1, Math.min(500, windowSize));
    const ranked = (
      filters.length
        ? db.prepare(
            `
      SELECT fts_chunks.rowid AS id, bm25(fts_chunks, ${COLUMN_WEIGHTS}) AS rank
      FROM fts_chunks
      JOIN chunks c INDEXED BY idx_chunks_filter ON c.id = fts_chunks.rowid
      WHERE fts_chunks MATCH ? AND ${filters.join(" AND ")}
      ORDER BY rank
      LIMIT ${limit}
    `,
          )
        : db.prepare(
            `
      SELECT rowid AS id, bm25(fts_chunks, ${COLUMN_WEIGHTS}) AS rank
      FROM fts_chunks
      WHERE fts_chunks MATCH ?
      ORDER BY rank
      LIMIT ${limit}
    `,
          )
    ).all(...params) as Array<{ id: number; rank: number }>;
    if (!ranked.length) return [];
    const byId = new Map(
      (
        fetchRows.all(JSON.stringify(ranked.map((row) => row.id))) as unknown as Array<
          Omit<SqliteChunkRow, "rank">
        >
      ).map((row) => [Number(row.id), row]),
    );
    return ranked.flatMap((row) => {
      const chunk = byId.get(Number(row.id));
      return chunk ? [{ ...chunk, rank: row.rank }] : [];
    });
  };
  if (ftsQuery) rows.push(...match(ftsQuery));
  if (broadFtsQuery) {
    const found = new Map(rows.map((row) => [row.id, row]));
    for (const row of match(broadFtsQuery)) {
      const exact = found.get(row.id);
      if (exact) {
        exact.rank = Number(exact.rank || 0) + Number(row.rank || 0) * RELATED_WORDS_SHARE;
        continue;
      }
      rows.push({ ...row, rank: Number(row.rank || 0) * BROAD_MATCH_RANK_FACTOR });
    }
  }

  if (rows.length) return rows;
  return seedFallbackRows(db, {
    query,
    mode,
    track,
    module,
    includeArchive,
    windowSize,
    allowedPaths,
    hasArchivedChunks,
  });
}

function seedFallbackRows(
  db: DatabaseSync,
  { query, mode, track, module, includeArchive, windowSize, allowedPaths }: RunFtsArgs,
): SqliteChunkRow[] {
  const filters = ["LOWER(c.text) LIKE ?"];
  const params = [`%${query.toLowerCase()}%`];
  if (!includeArchive) filters.push("c.is_archive = 0");
  if (track) {
    filters.push("c.track = ?");
    params.push(track);
  }
  if (module) {
    filters.push("c.module = ?");
    params.push(module);
  }
  if (allowedPaths !== null) {
    filters.push("c.path IN (SELECT value FROM json_each(?))");
    params.push(JSON.stringify(allowedPaths));
  }
  const rows = db
    .prepare(
      `
    SELECT
      c.id,
      c.path,
      c.title,
      c.source_kind AS sourceKind,
      c.module,
      c.track,
      c.start_line AS startLine,
      c.end_line AS endLine,
      c.text,
      c.token_count AS tokenCount,
      c.is_archive AS isArchive,
      0 AS rank
    FROM chunks c
    WHERE ${filters.join(" AND ")}
    LIMIT ${Math.max(1, Math.min(500, windowSize))}
  `,
    )
    .all(...params) as unknown as SqliteChunkRow[];
  return rows.map((row: SqliteChunkRow) => ({
    ...row,
    rank: mode === "project" && row.sourceKind === "project" ? -5 : row.rank,
  }));
}

function rerankRow({
  row,
  query,
  mode,
  tokenWeights,
  debug,
  domain,
  matchWord,
  rarity,
}: RerankRowArgs): RankedSqliteRow {
  const textLower = foldText(`${row.text || ""}`);
  const pathLower = foldText(`${row.path || ""}`);
  const titleLower = foldText(`${row.title || ""}`);
  const queryLower = foldText(query);
  const matchedTerms: string[] = [];
  const scale = SQLITE_SCORE_SCALE;
  let score = Math.max(0, -Number(row.rank || 0) * scale * FTS_RANK_FACTOR);
  const baseScore = score;
  const adjustments: RerankAdjustment[] = [];

  if (queryLower.length >= 5 && textLower.includes(queryLower)) {
    score += 5 * scale;
    if (debug) adjustments.push({ reason: "exact_query_match", delta: 5 * scale });
  }

  // A query word is matched only by a word of the text under the rules the
  // BM25 backend uses (the word, its family, a short prefix or a compound),
  // never by the path, the title column, or a longer word the broad FTS query
  // found ("portfolio" for "port"). Path and title still add to the score.
  // A rare word says more about what is asked than a common one. Words that the
  // domain adds to the question were not asked, so they get no such bonus.
  for (const [token, queryWeight] of tokenWeights.entries()) {
    const asked = queryWeight >= MIN_EXACT_QUERY_WEIGHT;
    const weight = asked ? queryWeight * WORD_BONUS * rarity(token) : queryWeight * 0.5;
    const inText = matchWord(token, textLower);
    if (inText) {
      // A related word counts less than the word itself.
      score += (inText === "exact" ? 0.9 : 0.9 * VARIANT_FACTORS[inText]) * weight * scale;
      matchedTerms.push(token);
    }
    const inPath = textHasWordOrFamily(pathLower, token);
    if (inPath) {
      const delta = (inPath === "exact" ? 0.35 : 0.3) * weight * scale;
      score += delta;
      if (debug) adjustments.push({ reason: `path_token:${token}`, delta: round(delta) });
    }
    const inTitle = textHasWordOrFamily(titleLower, token);
    if (inTitle) {
      const delta = (inTitle === "exact" ? 0.55 : 0.45) * weight * scale;
      score += delta;
      if (debug) adjustments.push({ reason: `title_token:${token}`, delta: round(delta) });
    }
  }

  const tokenMatchBoost = Math.min(3.2, matchedTerms.length * 0.45) * scale;
  score += tokenMatchBoost;
  if (debug && tokenMatchBoost)
    adjustments.push({ reason: "matched_token_count", delta: round(tokenMatchBoost) });

  if (mode === "domain") {
    if (row.sourceKind === "reference-source") {
      score += 2.4 * scale;
      if (debug) adjustments.push({ reason: "mode_domain_source_preference", delta: 2.4 * scale });
    }
    if (row.track === domain.defaultTrack) {
      score += 1.1 * scale;
      if (debug) adjustments.push({ reason: "mode_domain_track_preference", delta: 1.1 * scale });
    }
    if (row.sourceKind === "project" && !domain.projectQueryPattern.test(query)) {
      score -= 420;
      if (debug) adjustments.push({ reason: "mode_domain_project_penalty", delta: -420 });
    }
  } else if (mode === "project") {
    if (row.sourceKind === "project") {
      score += 2.8 * scale;
      if (debug) adjustments.push({ reason: "mode_project_source_preference", delta: 2.8 * scale });
    }
  }

  for (const rule of applyDomainScoringRules(domain, {
    backend: "sqlite",
    mode,
    query,
    sourceKind: normalizeScalar(row.sourceKind),
    module: normalizeScalar(row.module),
    track: normalizeScalar(row.track),
  })) {
    score += rule.boost;
    if (debug) adjustments.push({ reason: rule.id, delta: rule.boost });
  }

  if (row.isArchive) {
    score -= 2 * scale;
    if (debug) adjustments.push({ reason: "archive_penalty", delta: -2 * scale });
  }
  if (/<\?xml\b/i.test(row.text) || /xmlns:/i.test(row.text)) {
    score -= 8 * scale;
    if (debug) adjustments.push({ reason: "xml_noise_penalty", delta: -8 * scale });
  }
  if ((row.text.match(/</g) || []).length >= 8) {
    score -= 4 * scale;
    if (debug) adjustments.push({ reason: "markup_density_penalty", delta: -4 * scale });
  }

  // Ranking works in FTS units; results are reported in BM25-backend units.
  return {
    ...row,
    score: score / scale,
    baseScore: baseScore / scale,
    matchedTerms: [...new Set(matchedTerms)],
    rerankAdjustments: debug
      ? adjustments.map((item) => ({ ...item, delta: round(item.delta / scale) }))
      : undefined,
  };
}

type WordMatcher = (token: string, foldedText: string) => "exact" | VariantKind | null;

const VARIANT_RANK: Record<VariantKind, number> = { family: 0, prefix: 1, compound: 2 };

function isWordCode(code: number): boolean {
  return (code >= 97 && code <= 122) || (code >= 48 && code <= 57) || code === 95;
}

/** The whole words of a folded text that contain `needle`. */
function wordsContaining(foldedText: string, needle: string): Set<string> {
  const words = new Set<string>();
  let from = 0;
  for (;;) {
    const at = foldedText.indexOf(needle, from);
    if (at < 0) return words;
    let start = at;
    while (start > 0 && isWordCode(foldedText.charCodeAt(start - 1))) start -= 1;
    let end = at + needle.length;
    while (end < foldedText.length && isWordCode(foldedText.charCodeAt(end))) end += 1;
    words.add(foldedText.slice(start, end));
    from = end;
  }
}

/**
 * The best relation between a query word and the words of one chunk. Every
 * related word contains the query word's stem, less an "ate" or "y" the stem
 * may have gained ("relational" → "relate", "categories" → "category"), so
 * only words holding that piece are checked. Answers per word pair are kept
 * for the whole search, since chunks in one result window share most words.
 */
function createWordMatcher(): WordMatcher {
  const stems = new Map<string, string>();
  const stemOf = (word: string): string => {
    let stem = stems.get(word);
    if (stem === undefined) {
      stem = wordStem(word);
      stems.set(word, stem);
    }
    return stem;
  };
  const memo = new Map<string, Map<string, VariantKind | null>>();
  return (token, foldedText) => {
    const variants = token.length >= 4 && !/^\d+$/.test(token);
    const tokenStem = variants ? stemOf(token) : token;
    const needle = !variants
      ? token
      : tokenStem.endsWith("ate")
        ? tokenStem.slice(0, -3)
        : tokenStem.endsWith("y")
          ? tokenStem.slice(0, -1)
          : tokenStem;
    const words = wordsContaining(foldedText, needle || token);
    if (words.has(token)) return "exact";
    if (!variants) return null;
    let known = memo.get(token);
    if (!known) {
      known = new Map();
      memo.set(token, known);
    }
    let best: VariantKind | null = null;
    for (const word of words) {
      let kind = known.get(word);
      if (kind === undefined) {
        const found = relatedWordKind(token, word, tokenStem, stemOf(word));
        kind = found === "exact" ? null : found;
        known.set(word, kind);
      }
      if (kind && (!best || VARIANT_RANK[kind] < VARIANT_RANK[best])) {
        best = kind;
        if (kind === "family") break;
      }
    }
    return best;
  };
}

function countBy(db: DatabaseSync, column: string): Record<string, number> {
  const out: Record<string, number> = {};
  const safeColumn = column === "source_kind" ? "source_kind" : "track";
  for (const row of db
    .prepare(
      `SELECT COALESCE(${safeColumn}, '(none)') AS key, COUNT(*) AS count FROM chunks GROUP BY key`,
    )
    .all()) {
    const typedRow = row as { key: string; count: number };
    out[typedRow.key] = typedRow.count;
  }
  return out;
}

/**
 * Indexed words that contain a query word inside them ("lieferschein" for
 * "scheine"), read from SQLite's own vocabulary of the full-text index.
 * FTS5 prefix queries cannot reach inside compound words.
 */
/**
 * Compound lookup finds indexed words that contain a query word after their
 * first letter ("approv" -> "preapproval"). Only words of at least
 * COMPOUND_MIN_TERM_LENGTH letters can qualify, so the build stores just
 * those in a trigram index; the lookup then reads the matching words instead
 * of scanning the whole vocabulary on every query.
 */
const COMPOUND_MIN_PART_LENGTH = 6;
const COMPOUND_MIN_TERM_LENGTH = COMPOUND_MIN_PART_LENGTH + 3;

function buildCompoundVocabulary(db: DatabaseSync): void {
  db.exec(`
    CREATE VIRTUAL TABLE vocab_trigram USING fts5(term, tokenize='trigram');
    CREATE VIRTUAL TABLE temp.fts_vocab_build USING fts5vocab(main, fts_chunks, row);
    INSERT INTO vocab_trigram(term)
      SELECT term FROM temp.fts_vocab_build WHERE length(term) >= ${COMPOUND_MIN_TERM_LENGTH};
    DROP TABLE temp.fts_vocab_build;
  `);
}

export function compoundTerms(db: DatabaseSync, tokens: string[]): string[] {
  const parts = [
    ...new Set(
      tokens
        .filter((token) => token.length >= COMPOUND_MIN_PART_LENGTH && /^[a-z0-9_]+$/.test(token))
        .map((token) => {
          const stem = wordStem(token);
          return stem.length >= COMPOUND_MIN_PART_LENGTH ? stem : token;
        }),
    ),
  ].slice(0, 8);
  if (!parts.length) return [];
  try {
    const lookup = db.prepare(
      "SELECT term FROM vocab_trigram WHERE vocab_trigram MATCH ? AND instr(term, ?) > 1 AND length(term) > ? ORDER BY length(term), term LIMIT 10",
    );
    const out = new Set<string>();
    for (const part of parts) {
      for (const row of lookup.all(`"${part}"`, part, part.length + 2) as Array<{
        term: string;
      }>) {
        if (/^[a-z0-9_]+$/.test(row.term)) out.add(row.term);
      }
    }
    return [...out];
  } catch {
    return [];
  }
}

/**
 * The exact expression matches the query words and their umlaut spelling as
 * stored by unicode61 ("prufung"). The broad one adds, from four letters,
 * every word starting with the word's stem ("approv"*) and compounds that
 * contain it; its hits rank lower.
 */
export function buildFtsQuery(
  tokens: string[],
  compounds: string[] = [],
  expansions: string[] = [],
): { exact: string; broad: string } {
  const cleaned = tokens
    .map((token) => token.replace(/"/g, ""))
    .filter((token) => /^[a-z0-9_/-]{2,}$/i.test(token))
    .slice(0, 16);
  if (!cleaned.length) return { exact: "", broad: "" };
  const cleanedExpansions = expansions
    .map((token) => token.replace(/"/g, ""))
    .filter((token) => /^[a-z0-9_/-]{2,}$/i.test(token) && !cleaned.includes(token))
    .slice(0, 16);
  const exact = new Set<string>();
  const broad = new Set<string>();
  for (const token of cleaned) {
    for (const spelling of [token, ...umlautAlternates(token)]) {
      exact.add(`"${spelling}"`);
      const stem = wordStem(spelling);
      if (stem.length >= 4 && /^[a-z0-9_]+$/.test(stem)) broad.add(`"${stem}"*`);
      else if (spelling.length >= 5 && /^[a-z0-9_]+$/.test(spelling)) broad.add(`"${spelling}"*`);
    }
  }
  for (const term of compounds) broad.add(`"${term}"`);
  for (const term of cleanedExpansions) broad.add(`"${term}"`);
  return { exact: [...exact].join(" OR "), broad: [...broad].join(" OR ") };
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
    backend: "sqlite" as const,
  };
}

function sourceShares(hits: SearchHit[]): number[] {
  const counts = new Map<string, number>();
  for (const hit of hits) counts.set(hit.path, (counts.get(hit.path) || 0) + 1);
  return [...counts.values()].map((count) => count / hits.length);
}

function chooseAnchorLine(
  chunk: SqliteChunkRow | RankedSqliteRow,
  query: string,
  tokenWeights: QueryWeights,
): AnchorLine {
  const lines = `${chunk.text || ""}`.split(/\r?\n/);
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
      const found = textHasWordOrFamily(lower, token);
      if (found) lineScore += found === "exact" ? 2 : 1.5;
    }
    if (lineScore > bestScore) {
      bestScore = lineScore;
      bestOffset = i;
    }
  }
  return {
    lineOffset: bestOffset,
    lineNumber: Number(chunk.startLine || 0) + bestOffset + 1,
  };
}

function buildChunkContext(
  chunk: SqliteChunkRow | RankedSqliteRow,
  anchorLineOffset: number,
  radius: number,
): SearchContextRow[] {
  const lines = `${chunk.text || ""}`.split(/\r?\n/);
  const start = Math.max(0, anchorLineOffset - radius);
  const end = Math.min(lines.length - 1, anchorLineOffset + radius);
  const out: SearchContextRow[] = [];
  for (let i = start; i <= end; i += 1) {
    out.push({
      lineNumber: Number(chunk.startLine || 0) + i + 1,
      text: lines[i],
      isHit: i === anchorLineOffset,
    });
  }
  return out;
}

function buildSnippet(text: string, query: string, tokenWeights: QueryWeights): string {
  const compact = `${text || ""}`.replace(/\s+/g, " ").trim();
  if (!compact) return "";
  const { folded: lower, map } = foldWithMap(compact);
  const queryLower = foldText(query);
  if (queryLower.length >= 4) {
    const idx = lower.indexOf(queryLower);
    if (idx >= 0) return trimWindow(compact, map[idx] ?? 0, queryLower.length, 240);
  }
  for (const token of tokenWeights.keys()) {
    const idx = lower.indexOf(token);
    if (idx >= 0) return trimWindow(compact, map[idx] ?? 0, token.length, 240);
  }
  for (const token of tokenWeights.keys()) {
    const stem = wordStem(token);
    const idx = stem.length >= 4 ? lower.indexOf(stem) : -1;
    if (idx >= 0) return trimWindow(compact, map[idx] ?? 0, stem.length, 240);
  }
  return compact.length > 240 ? `${compact.slice(0, 237)}...` : compact;
}

function trimWindow(text: string, index: number, length: number, maxChars: number): string {
  const pivot = index + Math.floor(length / 2);
  const half = Math.floor(maxChars / 2);
  let start = Math.max(0, pivot - half);
  const end = Math.min(text.length, start + maxChars);
  if (end - start < maxChars) start = Math.max(0, end - maxChars);
  let snippet = text.slice(start, end).trim();
  if (start > 0) snippet = `...${snippet}`;
  if (end < text.length) snippet = `${snippet}...`;
  return snippet;
}

function buildWeightedQueryTokens(query: string, domain: DomainProfile): QueryWeights {
  const tokens = tokenizeQuery(query, domain);
  const weighted: QueryWeights = new Map();
  for (const token of tokens) weighted.set(token, 1);
  for (const token of tokens) {
    const expansions = domain.queryExpansions[token] || [];
    for (const expanded of expansions) {
      for (const expandedToken of tokenizeQuery(expanded, domain)) {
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

function tokenizeQuery(text: string, domain: DomainProfile): string[] {
  const normalized = normalizeForTokenization(text, domain);
  const raw = normalized
    .split(/[^a-z0-9_]+/)
    .map((token) => token.trim())
    .filter(Boolean);
  const out: string[] = [];
  for (const token of raw) {
    if (token.length < 2) continue;
    if (STOPWORDS.has(token)) continue;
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
  // Umlauts written out and accents removed, as in the BM25 backend.
  return foldText(normalized);
}

function extractFastTermSummary(body: string): string {
  const lines = `${body || ""}`.split(/\r?\n/);
  const minuteIndex = lines.findIndex((line) => /^##\s+1-minute explanation\b/i.test(line));
  if (minuteIndex >= 0) {
    const bullets: string[] = [];
    for (let i = minuteIndex + 1; i < lines.length; i += 1) {
      if (/^##\s+/.test(lines[i])) break;
      const match = lines[i].match(/^\s*-\s+(.*)$/);
      if (!match) continue;
      bullets.push(singleLine(match[1]));
      if (bullets.length >= 2) break;
    }
    if (bullets.length) return bullets.join(" ");
  }
  const definitionIndex = lines.findIndex((line) => /^##\s+Definition\b/i.test(line));
  if (definitionIndex >= 0) {
    for (let i = definitionIndex + 1; i < lines.length; i += 1) {
      const line = singleLine(lines[i]);
      if (!line) continue;
      if (/^##\s+/.test(line)) break;
      return line;
    }
  }
  return "";
}

function inferMode(query: string, explicitMode: string, domain: DomainProfile): SearchMode {
  const resolved = resolveModeAlias(domain, explicitMode);
  if (resolved === "domain" || resolved === "project" || resolved === "generic") return resolved;
  const q = query.toLowerCase();
  if (domain.inferModeProject.some((pattern) => pattern.test(q))) return "project";
  if (domain.inferModeDomain.some((pattern) => pattern.test(q))) return "domain";
  return "generic";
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

function buildSearchCacheKey(payload: SearchCacheKeyParts): string {
  return JSON.stringify({
    allowedPaths: payload.allowedPaths,
    q: payload.query.toLowerCase(),
    mode: payload.mode,
    limit: payload.limit,
    contextRadius: payload.contextRadius,
    maxPerPath: payload.maxPerPath,
    track: payload.track || "",
    module: payload.module || "",
    includeArchive: Boolean(payload.includeArchive),
    debug: Boolean(payload.debug),
    debugTopN: payload.debugTopN,
  });
}

function cloneSearchResult(result: SearchResult): SearchResult {
  return JSON.parse(JSON.stringify(result));
}

function normalizeTermKey(value: unknown): string {
  return normalizeScalar(value)
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "");
}

function normalizeAliasKey(value: unknown): string {
  return normalizeScalar(value)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function singleLine(value: unknown): string {
  return `${value || ""}`.replace(/\s+/g, " ").trim();
}

function mean(values: number[]): number {
  if (!values.length) return 0;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function round(value: number): number {
  return Number(Number(value || 0).toFixed(3));
}
