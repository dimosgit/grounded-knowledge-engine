import { loadLocalEmbedder, SemanticUnavailableError } from "./models.js";
import { SemanticIndex } from "./semantic-index.js";

export type SemanticProvider = () => Promise<SemanticIndex | null>;

const ON = ["1", "true", "yes", "on"];
const flag = (value: string | undefined) => `${value || ""}`.trim().toLowerCase();

export function semanticEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return ON.includes(flag(env.GKE_SEMANTIC));
}

/**
 * Semantic search for a host process, or undefined when GKE_SEMANTIC is off.
 * The model loads once, on the first search. When it cannot load, the reason is
 * logged once and every search keeps working by words.
 */
export function semanticFromEnv(options: {
  /** False for a read-only workspace, where GKE writes nothing, not even its index. */
  writable: boolean;
  log: (message: string) => void;
}): SemanticProvider | undefined {
  if (!semanticEnabled()) return undefined;
  let loading: Promise<SemanticIndex | null> | null = null;
  return () => {
    loading ??= loadLocalEmbedder({ allowDownload: false }).then(
      (embedder) =>
        new SemanticIndex(embedder, {
          writable: options.writable,
          log: (message) => options.log(`Semantic search: ${message}`),
        }),
      (error: unknown) => {
        const reason =
          error instanceof SemanticUnavailableError ? error.message : "The model did not load.";
        options.log(`Semantic search is off: ${reason} Searching by words only.`);
        return null;
      },
    );
    return loading;
  };
}
