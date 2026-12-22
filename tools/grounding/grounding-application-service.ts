import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  answerGrounded,
  type GroundedAnswerInput,
  type GroundedAnswerResult,
} from "./answer-service.js";
import { loadDocumentSnapshot, normalizeScanRoots } from "./document-core.js";
import { getKbRetriever, DEFAULT_SCAN_ROOTS } from "./retriever.js";
import { NO_TELEMETRY, safeAttributes, type TelemetryHooks } from "../telemetry/attributes.js";
import type { SemanticIndex } from "./semantic/semantic-index.js";
import type {
  DocumentSnapshot,
  IndexedDocument,
  KbRetriever,
  RetrievalBackend,
  RetrieverOptions,
  RetrieverStats,
  SearchArgs,
  SearchResult,
} from "./types.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export type GroundingSearchInput = SearchArgs & { backend?: unknown };

export interface GroundingApplicationServiceOptions extends Omit<RetrieverOptions, "forceRefresh"> {
  backend?: unknown;
  /** Tracing hooks from the host; the service itself never imports OpenTelemetry. */
  telemetry?: TelemetryHooks;
  /**
   * Search by meaning beside words, on the sqlite backend. The host supplies
   * it, so nothing here loads a model; null or absent means words only.
   */
  semantic?: () => Promise<SemanticIndex | null>;
}

export interface GroundingAnswerOptions {
  allowedPaths?: Iterable<string>;
  now?: () => number;
}

export interface GroundingDocumentOptions {
  backend?: unknown;
  forceRefresh?: boolean;
}

export class GroundingApplicationService {
  private readonly context: Omit<RetrieverOptions, "forceRefresh">;
  private readonly defaultBackend: RetrievalBackend;
  private readonly telemetry: TelemetryHooks;
  private readonly semantic: GroundingApplicationServiceOptions["semantic"];

  constructor(options: GroundingApplicationServiceOptions = {}) {
    const workspace = options.workspace;
    this.context = {
      repoRoot: workspace
        ? workspace.realRepoRoot
        : path.resolve(options.repoRoot || path.join(__dirname, "..", "..")),
      scanRoots: cloneScanRoots(workspace ? [...workspace.scanRoots] : options.scanRoots),
      cachePath: options.cachePath,
      cacheTtlMs: options.cacheTtlMs,
      queryCacheTtlMs: options.queryCacheTtlMs,
      queryCacheMaxEntries: options.queryCacheMaxEntries,
      workspace,
    };
    this.defaultBackend = normalizeRetrievalBackend(options.backend);
    this.telemetry = options.telemetry || NO_TELEMETRY;
    this.semantic = options.semantic;
  }

  async search(input: GroundingSearchInput): Promise<SearchResult> {
    const backend = this.resolveBackend(input.backend);
    const retriever = await this.getRetriever(backend);
    const { backend: _backend, ...searchArgs } = input;
    return { ...(await this.runSearch(retriever, backend, searchArgs)), backend };
  }

  async answer(
    input: GroundedAnswerInput,
    options: GroundingAnswerOptions = {},
  ): Promise<GroundedAnswerResult> {
    const backend = this.resolveBackend(input.backend);
    const retriever = await this.getRetriever(backend);
    const allowedPaths = options.allowedPaths ? new Set(options.allowedPaths) : null;
    // Read documents only when the answer needs them, and only the cited ones
    // when the backend can: listing every body per answer grows with the corpus.
    const listDocuments = async (paths?: readonly string[]) => {
      const documents =
        paths && retriever.getDocumentsByPath
          ? retriever.getDocumentsByPath(paths)
          : retriever.getDocuments();
      return allowedPaths
        ? documents.filter((document) => allowedPaths.has(document.relPath))
        : documents;
    };

    return answerGrounded(input, {
      search: async (args) =>
        this.telemetry.span("gke.retrieve", { "gke.retrieval.backend": backend }, async () => {
          const { backend: _backend, ...searchArgs } = args;
          const result = {
            ...(await this.runSearch(retriever, backend, {
              ...searchArgs,
              ...(allowedPaths ? { allowedPaths: [...allowedPaths] } : {}),
            })),
            backend,
          };
          this.telemetry.annotate(retrievalAttributes(result));
          return result;
        }),
      listDocuments,
      passageText: (hit) => retriever.getPassageText?.(hit) ?? "",
      containsTerm: retriever.containsTerm
        ? (text: string) => retriever.containsTerm!(text)
        : undefined,
      domain: this.context.workspace?.domain,
      now: options.now,
    });
  }

  async listDocuments(options: GroundingDocumentOptions = {}): Promise<IndexedDocument[]> {
    const retriever = await this.getRetriever(
      this.resolveBackend(options.backend),
      options.forceRefresh,
    );
    return [...retriever.getDocuments()];
  }

  async refresh(backend?: unknown): Promise<RetrieverStats> {
    const resolvedBackend = this.resolveBackend(backend);
    return this.telemetry.span(
      "gke.index.refresh",
      { "gke.retrieval.backend": resolvedBackend },
      async () => {
        const stats = {
          ...(await this.getRetriever(resolvedBackend, true)).getStats(),
          backend: resolvedBackend,
        };
        this.telemetry.annotate(
          safeAttributes({
            "gke.index.documents": stats.documents,
            "gke.index.chunks": stats.chunks,
          }),
        );
        return stats;
      },
    );
  }

  /** Rebuild both backends from the same document bytes with one filesystem read pass. */
  async refreshAll(): Promise<Record<RetrievalBackend, RetrieverStats>> {
    const snapshot = await loadDocumentSnapshot(
      this.context.repoRoot!,
      normalizeScanRoots(this.context.scanRoots || DEFAULT_SCAN_ROOTS, DEFAULT_SCAN_ROOTS),
      this.context.workspace,
      this.context.workspace?.domain,
    );
    const bm25 = await this.getRetriever("bm25", true, snapshot);
    const sqlite = await this.getRetriever("sqlite", true, snapshot);
    return {
      bm25: { ...bm25.getStats(), backend: "bm25" },
      sqlite: { ...sqlite.getStats(), backend: "sqlite" },
    };
  }

  private async runSearch(
    retriever: KbRetriever,
    backend: RetrievalBackend,
    args: SearchArgs,
  ): Promise<SearchResult> {
    const semantic = backend === "sqlite" && this.semantic ? await this.semantic() : null;
    if (!semantic) return retriever.search(args);
    const { hybridSearch } = await import("./semantic/hybrid-search.js");
    return hybridSearch(retriever, semantic, args);
  }

  private resolveBackend(value: unknown): RetrievalBackend {
    return value === undefined || value === null || value === ""
      ? this.defaultBackend
      : normalizeRetrievalBackend(value);
  }

  private async getRetriever(
    backend: RetrievalBackend,
    forceRefresh = false,
    snapshot?: DocumentSnapshot,
  ): Promise<KbRetriever> {
    const options = {
      ...this.context,
      snapshot,
      scanRoots: cloneScanRoots(this.context.scanRoots),
      forceRefresh,
    };
    if (backend === "sqlite") {
      const { getSqliteKbRetriever } = await import("./sqlite-index.js");
      return getSqliteKbRetriever(options);
    }
    return getKbRetriever(options);
  }
}

export function createGroundingApplicationService(
  options: GroundingApplicationServiceOptions = {},
): GroundingApplicationService {
  return new GroundingApplicationService(options);
}

/**
 * SQLite FTS5 keeps the index on disk and serves a million chunks; the in-memory
 * BM25 backend stays available with `bm25`. Both rank with BM25.
 */
export const DEFAULT_RETRIEVAL_BACKEND: RetrievalBackend = "sqlite";

/** `bm25` or `sqlite`; an empty or unknown value means the default backend. */
export function normalizeRetrievalBackend(value: unknown): RetrievalBackend {
  const backend = `${value || ""}`.trim().toLowerCase();
  return backend === "bm25" || backend === "sqlite" ? backend : DEFAULT_RETRIEVAL_BACKEND;
}

function cloneScanRoots(scanRoots: RetrieverOptions["scanRoots"]): RetrieverOptions["scanRoots"] {
  return Array.isArray(scanRoots) ? [...scanRoots] : scanRoots;
}

/** Content-free retrieval span attributes: counts, scores, cache use and latency. */
function retrievalAttributes(result: SearchResult) {
  return safeAttributes({
    "gke.retrieval.hit_count": result.hitCount,
    "gke.retrieval.top_score": result.signals?.topScore,
    "gke.retrieval.unique_sources": result.signals?.uniqueSources,
    "gke.retrieval.cache_hit": result.metrics?.cache?.hit,
    "gke.retrieval.latency_ms": result.metrics?.latencyMs,
    "gke.retrieval.semantic": Boolean(result.wordEvidence),
  });
}
