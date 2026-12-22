import path from "node:path";
import { loadWorkspaceContext } from "../../workspaces/config.js";
import { getSqliteKbRetriever } from "../sqlite-index.js";
import { EMBEDDING_MODEL, loadLocalEmbedder, modelCacheDir } from "./models.js";
import { SemanticIndex } from "./semantic-index.js";

const HELP = `Search notes by meaning as well as by words, with a model that runs on this machine.

Usage:
  gke semantic build [--repo-root <path>]    Download the model once (34 MB) and embed the notes
  gke semantic status [--repo-root <path>]   Show how many passages can be found by meaning

Then set GKE_SEMANTIC=1 for the MCP server. Only changed passages are embedded again.
Your notes and questions never leave the machine; only the model file is downloaded,
from Hugging Face (${EMBEDDING_MODEL}).`;

export async function runSemanticCli(argv: string[], cwd = process.cwd()): Promise<number> {
  const [command, ...rest] = argv;
  if (!command || command === "help" || command === "--help" || command === "-h") {
    console.log(HELP);
    return 0;
  }
  if (command !== "build" && command !== "status") {
    console.error(`Unknown command "gke semantic ${command}".\n\n${HELP}`);
    return 1;
  }
  const at = rest.indexOf("--repo-root");
  const workspace = await loadWorkspaceContext({
    repoRoot: path.resolve(cwd, (at >= 0 && rest[at + 1]) || process.env.KB_MCP_REPO_ROOT || "."),
  });
  const retriever = await getSqliteKbRetriever({ workspace });
  const embedder = await loadLocalEmbedder({ allowDownload: command === "build" });
  const semantic = new SemanticIndex(embedder, { writable: !workspace.readOnly });
  if (command === "status") {
    const { passages, embedded } = await semantic.coverage(retriever);
    console.log(`${embedded} of ${passages} passages can be found by meaning.`);
    if (embedded < passages) console.log(`Run "gke semantic build" to embed the rest.`);
    return 0;
  }
  const startedAt = Date.now();
  let shownAt = 0;
  const result = await semantic.build(retriever, (done, total) => {
    if (done < total && Date.now() - shownAt < 5000) return;
    shownAt = Date.now();
    console.log(`  ${done} of ${total} passages`);
  });
  console.log(
    `Embedded ${result.embedded} new passages of ${result.passages} in ${Math.round((Date.now() - startedAt) / 1000)} s; removed ${result.removed} old ones.`,
  );
  console.log(
    `The model is in ${modelCacheDir()}. Set GKE_SEMANTIC=1 for the MCP server to use it.`,
  );
  return 0;
}
