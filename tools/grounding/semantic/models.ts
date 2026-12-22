import os from "node:os";
import path from "node:path";

/** Turns text into unit vectors whose dot product is closeness in meaning. */
export interface TextEmbedder {
  /** Identifies model and settings; vectors of different ids never mix. */
  readonly id: string;
  readonly dimensions: number;
  embedPassages(texts: readonly string[]): Promise<Float32Array[]>;
  embedQuery(text: string): Promise<Float32Array>;
}

/** Characters of a passage a model reads; index passages are rarely longer. */
const MAX_PASSAGE_CHARS = 1600;
const EMBED_BATCH = 12;
const LIBRARY = "@huggingface/transformers";

export const EMBEDDING_MODEL = "Xenova/bge-small-en-v1.5";
export const EMBEDDING_DIMENSIONS = 384;
const QUERY_PREFIX = "Represent this sentence for searching relevant passages: ";

export class SemanticUnavailableError extends Error {}

export function modelCacheDir(): string {
  return path.resolve(
    process.env.GKE_MODEL_CACHE || path.join(os.homedir(), ".cache", "gke", "models"),
  );
}

/**
 * Load the local model. Notes and questions never leave the machine: it
 * runs in this process. Files are fetched from Hugging Face only when
 * `allowDownload` is set, which only `gke semantic build` does; a search uses
 * what is already on disk.
 */
export async function loadLocalEmbedder(options: {
  allowDownload: boolean;
}): Promise<TextEmbedder> {
  let library: typeof import("@huggingface/transformers");
  try {
    library = await import("@huggingface/transformers");
  } catch {
    throw new SemanticUnavailableError(
      `Semantic search needs the optional package ${LIBRARY}. Install it next to GKE, then run "gke semantic build".`,
    );
  }
  library.env.cacheDir = modelCacheDir();
  library.env.allowRemoteModels = options.allowDownload;
  try {
    const extract = await library.pipeline("feature-extraction", EMBEDDING_MODEL, {
      dtype: "q8",
      // Embedding a vault takes minutes; leave the machine usable meanwhile.
      session_options: {
        intraOpNumThreads: Math.max(1, Math.floor(os.availableParallelism() / 2)),
      },
    });
    const embed = async (texts: readonly string[]): Promise<Float32Array[]> => {
      const out: Float32Array[] = [];
      for (let from = 0; from < texts.length; from += EMBED_BATCH) {
        const batch = texts.slice(from, from + EMBED_BATCH);
        const { data } = await extract(batch, { pooling: "cls", normalize: true });
        for (let row = 0; row < batch.length; row += 1) {
          out.push(
            Float32Array.from(
              data.subarray(row * EMBEDDING_DIMENSIONS, (row + 1) * EMBEDDING_DIMENSIONS),
            ),
          );
        }
      }
      return out;
    };
    return {
      id: `${EMBEDDING_MODEL}:q8:cls`,
      dimensions: EMBEDDING_DIMENSIONS,
      embedPassages: (texts) => embed(texts.map((text) => text.slice(0, MAX_PASSAGE_CHARS))),
      embedQuery: async (text) =>
        (await embed([QUERY_PREFIX + text.slice(0, MAX_PASSAGE_CHARS)]))[0],
    };
  } catch (error) {
    if (options.allowDownload) throw error;
    throw new SemanticUnavailableError(
      `The semantic search model is not on this machine yet. Run "gke semantic build" once.`,
    );
  }
}
