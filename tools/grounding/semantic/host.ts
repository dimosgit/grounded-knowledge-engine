import { loadLocalEmbedder, loadLocalJudge, SemanticUnavailableError } from "./models.js";
import { SemanticIndex } from "./semantic-index.js";
import type { WorkspaceContext } from "../../workspaces/types.js";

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
  /** Guards the vector file. When it is read-only, GKE writes nothing, not even its index. */
  workspace: WorkspaceContext;
  log: (message: string) => void;
}): SemanticProvider | undefined {
  if (!semanticEnabled()) return undefined;
  let loading: Promise<SemanticIndex | null> | null = null;
  return () => {
    loading ??= loadLocalEmbedder({ allowDownload: false }).then(
      async (embedder) => {
        const log = (message: string) => options.log(`Semantic search: ${message}`);
        // Installed before this model existed: search by meaning still works.
        const judge = await loadLocalJudge({ allowDownload: false }).catch(() => {
          log('The model that judges answers is missing. Run "gke semantic build" once.');
          return undefined;
        });
        return new SemanticIndex(embedder, { workspace: options.workspace, log, judge });
      },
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
