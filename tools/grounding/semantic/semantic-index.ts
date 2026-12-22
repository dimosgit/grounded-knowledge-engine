import type { ChunkRecord, KbRetriever } from "../types.js";
import type { PassageJudge, TextEmbedder } from "./models.js";
import { VectorStore, vectorKey, vectorPathFor } from "./vector-store.js";
import {
  authorizeWorkspaceRuntimePath,
  authorizeWorkspaceWrite,
} from "../../workspaces/path-policy.js";
import type { WorkspaceContext } from "../../workspaces/types.js";

/** Which passages a search may see; applied before any passage is ranked. */
export interface SemanticFilter {
  allowedPaths?: readonly string[];
  track?: string;
  module?: string;
  includeArchive?: boolean;
}

export interface SemanticNote {
  path: string;
  /** The passage of the note closest to the question. */
  chunkId: number;
  similarity: number;
}

export interface SemanticRanking {
  buildId: string;
  /** Every passage could be found; false until "gke semantic build" is done. */
  complete: boolean;
  notes: SemanticNote[];
}

interface Matrix {
  buildId: string;
  /** Without the text: a large vault would stay in memory twice. */
  chunks: Omit<ChunkRecord, "text">[];
  vectors: Float32Array;
  /** 1 where the passage has a vector. */
  present: Uint8Array;
  missing: number;
}

/**
 * Passages a search may embed on the way, so a note captured a moment ago is
 * found by meaning at once. The rest waits for `gke semantic build`; until then
 * those passages are still found by their words.
 */
const MAX_INLINE_PASSAGES = 24;
const BUILD_BATCH = 96;

/** Finds notes by meaning among the passages of the current search index. */
export class SemanticIndex {
  private matrix: Matrix | null = null;
  private loading: { buildId: string; matrix: Promise<Matrix> } | null = null;

  constructor(
    readonly embedder: TextEmbedder,
    private readonly options: {
      /** Its path policy guards the vector file, as it does the search index. */
      workspace?: WorkspaceContext;
      writable?: boolean;
      vectorPath?: string;
      /** Told once about each problem that makes search fall back to words. */
      log?: (message: string) => void;
      /** Reads the best passages; without it, word rules decide what is answered. */
      judge?: PassageJudge;
    } = {},
  ) {}

  get judge(): PassageJudge | undefined {
    return this.options.judge;
  }

  private readonly reported = new Set<string>();

  report(problem: unknown): void {
    const message = problem instanceof Error ? problem.message : String(problem);
    if (this.reported.has(message)) return;
    this.reported.add(message);
    this.options.log?.(message);
  }

  /** The notes closest to the question, best first; null when nothing is embedded yet. */
  async rank(
    retriever: KbRetriever,
    query: string,
    filter: SemanticFilter,
    limit: number,
  ): Promise<SemanticRanking | null> {
    if (!retriever.listChunks || !retriever.getBuildId) return null;
    const matrix = await this.load(retriever);
    if (matrix.missing) {
      this.report(
        this.options.writable === false
          ? "The workspace is read-only, so most passages are found by their words only."
          : 'Some passages are found by their words only. Run "gke semantic build" to embed them.',
      );
    }
    if (matrix.missing === matrix.chunks.length) return null;
    const question = await this.embedder.embedQuery(query);
    const allowed = filter.allowedPaths === undefined ? null : new Set(filter.allowedPaths);
    const { dimensions } = this.embedder;
    const best = new Map<string, { index: number; similarity: number }>();
    for (let index = 0; index < matrix.chunks.length; index += 1) {
      if (!matrix.present[index]) continue;
      const chunk = matrix.chunks[index];
      if (allowed && !allowed.has(chunk.path)) continue;
      if (chunk.isArchive && !filter.includeArchive) continue;
      if (filter.track && chunk.track !== filter.track) continue;
      if (filter.module && chunk.module !== filter.module) continue;
      let similarity = 0;
      for (let d = 0, at = index * dimensions; d < dimensions; d += 1, at += 1) {
        similarity += question[d] * matrix.vectors[at];
      }
      const known = best.get(chunk.path);
      if (!known || similarity > known.similarity) best.set(chunk.path, { index, similarity });
    }
    return {
      buildId: matrix.buildId,
      complete: matrix.missing === 0,
      notes: [...best]
        .sort(([a, x], [b, y]) => y.similarity - x.similarity || a.localeCompare(b))
        .slice(0, limit)
        .map(([path, { index, similarity }]) => ({
          path,
          chunkId: matrix.chunks[index].id,
          similarity,
        })),
    };
  }

  /** Embed every passage that has no vector yet and drop vectors of removed text. */
  async build(
    retriever: KbRetriever,
    onProgress: (done: number, total: number) => void = () => {},
  ): Promise<{ passages: number; embedded: number; removed: number }> {
    if (!retriever.listChunks) {
      throw new Error("Semantic search needs the sqlite retrieval backend.");
    }
    const store = await this.openStore(retriever);
    if (!store?.writable) {
      store?.close();
      throw new Error("The workspace is read-only, so passage vectors cannot be stored.");
    }
    try {
      const { chunks } = retriever.listChunks();
      const texts = new Map(
        chunks.map((chunk) => {
          const text = passageText(chunk);
          return [vectorKey(this.embedder.id, text), text];
        }),
      );
      const known = store.readAll();
      // Similar lengths together: a batch is as slow as its longest passage.
      const todo = [...texts]
        .filter(([key]) => !known.has(key))
        .sort(([, a], [, b]) => a.length - b.length);
      for (let from = 0; from < todo.length; from += BUILD_BATCH) {
        const batch = todo.slice(from, from + BUILD_BATCH);
        const vectors = await this.embedder.embedPassages(batch.map(([, text]) => text));
        // Written batch by batch, so an interrupted build continues where it stopped.
        store.write(batch.map(([key], index) => ({ key, vector: vectors[index] })));
        onProgress(Math.min(from + BUILD_BATCH, todo.length), todo.length);
      }
      const removed = store.prune(new Set(texts.keys()));
      this.matrix = null;
      return { passages: chunks.length, embedded: todo.length, removed };
    } finally {
      store.close();
    }
  }

  /** How many passages of the current index can be found by meaning. */
  async coverage(retriever: KbRetriever): Promise<{ passages: number; embedded: number }> {
    if (!retriever.listChunks) return { passages: 0, embedded: 0 };
    const { chunks } = retriever.listChunks();
    const store = await this.openStore(retriever, false);
    const known = store?.readAll() ?? new Map<string, Uint8Array>();
    store?.close();
    const embedded = chunks.filter((chunk) =>
      known.has(vectorKey(this.embedder.id, passageText(chunk))),
    ).length;
    return { passages: chunks.length, embedded };
  }

  private async load(retriever: KbRetriever): Promise<Matrix> {
    const buildId = retriever.getBuildId!();
    if (this.matrix?.buildId === buildId) return this.matrix;
    if (this.loading?.buildId === buildId) return this.loading.matrix;
    const loading = { buildId, matrix: this.readMatrix(retriever) };
    this.loading = loading;
    try {
      this.matrix = await loading.matrix;
      return this.matrix;
    } finally {
      if (this.loading === loading) this.loading = null;
    }
  }

  private async readMatrix(retriever: KbRetriever): Promise<Matrix> {
    const { buildId, chunks } = retriever.listChunks!();
    const { dimensions } = this.embedder;
    const vectors = new Float32Array(chunks.length * dimensions);
    const present = new Uint8Array(chunks.length);
    const store = await this.openStore(retriever);
    try {
      const known = store?.readAll() ?? new Map<string, Uint8Array>();
      const missing: Array<{ index: number; key: string; text: string }> = [];
      chunks.forEach((chunk, index) => {
        const text = passageText(chunk);
        const key = vectorKey(this.embedder.id, text);
        const bytes = known.get(key);
        if (bytes?.byteLength === dimensions * 4) {
          // Copy the bytes: a stored blob is not always aligned for floats.
          vectors.set(new Float32Array(Uint8Array.from(bytes).buffer), index * dimensions);
          present[index] = 1;
        } else missing.push({ index, key, text });
      });
      const inline = missing.slice(0, MAX_INLINE_PASSAGES);
      if (inline.length) {
        const fresh = await this.embedder.embedPassages(inline.map(({ text }) => text));
        inline.forEach(({ index }, at) => {
          vectors.set(fresh[at], index * dimensions);
          present[index] = 1;
        });
        if (store?.writable) {
          store.write(inline.map(({ key }, at) => ({ key, vector: fresh[at] })));
        }
      }
      return {
        buildId,
        chunks: chunks.map(({ text: _text, ...chunk }) => chunk),
        vectors,
        present,
        missing: missing.length - inline.length,
      };
    } finally {
      store?.close();
    }
  }

  private async openStore(retriever: KbRetriever, wanted = true): Promise<VectorStore | null> {
    const { workspace } = this.options;
    const writable = wanted && this.options.writable !== false && !workspace?.readOnly;
    const indexPath = String(retriever.meta.cachePath || "");
    const file = this.options.vectorPath || (indexPath ? vectorPathFor(indexPath) : "");
    if (!file) return null;
    if (workspace) {
      if (writable) await authorizeWorkspaceWrite(workspace, file);
      else await authorizeWorkspaceRuntimePath(workspace, file);
    }
    // SQLite itself refuses links on the -wal, -shm and -journal files next to it.
    const store = VectorStore.open(file, { writable });
    if (store?.replacedDamaged) {
      this.report('The passage vectors were damaged and start again. Run "gke semantic build".');
    }
    return store;
  }
}

/** A passage is read together with its note's title, which often names the subject. */
function passageText(chunk: ChunkRecord): string {
  return `${chunk.title}\n${chunk.text}`;
}
