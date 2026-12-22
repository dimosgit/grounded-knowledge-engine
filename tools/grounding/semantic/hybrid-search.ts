import type { KbRetriever, SearchArgs, SearchHit, SearchResult } from "../types.js";
import type { SemanticIndex } from "./semantic-index.js";

/**
 * The best notes by words keep their places at the top, then come the closest
 * in meaning, then the rest in turn. Measured against rank fusion and a
 * cross-encoder reranker (docs/retrieval-quality.md): those find no more
 * notes, and they move right notes out of first place.
 */
const WORD_LEADS = 2;
const MEANING_LEADS = 3;
const WORD_POOL = 30;
const MEANING_POOL = 50;
const DEFAULT_LIMIT = 8;

/**
 * Search by words, and add notes that say the same in other words.
 *
 * Meaning finds notes; it cannot tell whether a note answers the question:
 * questions the notes only touch on score as close as questions they answer.
 * So the word evidence is kept beside the combined hits, and the answer gate
 * decides from it alone. Any failure on the meaning side is reported once and
 * returns the word result unchanged.
 */
export async function hybridSearch(
  retriever: KbRetriever,
  semantic: SemanticIndex,
  args: SearchArgs,
): Promise<SearchResult> {
  const words = retriever.search(args);
  try {
    return (await addByMeaning(retriever, semantic, args, words)) ?? words;
  } catch (error) {
    semantic.report(error);
    return words;
  }
}

async function addByMeaning(
  retriever: KbRetriever,
  semantic: SemanticIndex,
  args: SearchArgs,
  words: SearchResult,
): Promise<SearchResult | null> {
  if (!retriever.getChunkHits) return null;
  const startedAt = Date.now();
  const ranking = await semantic.rank(
    retriever,
    words.query,
    {
      allowedPaths: args.allowedPaths,
      track: words.filters.track || "",
      module: words.filters.module || "",
      includeArchive: words.filters.includeArchive,
    },
    MEANING_POOL,
  );
  if (!ranking?.notes.length) return null;

  const wordHits = new Map<string, SearchHit>();
  const pool = retriever.search({
    ...args,
    limit: WORD_POOL,
    maxPerPath: 1,
    debug: false,
  });
  for (const hit of pool.hits) wordHits.set(hit.path, hit);
  const byMeaning = new Map(ranking.notes.map((note) => [note.path, note]));
  const limit = Math.max(1, Number(args.limit) || DEFAULT_LIMIT);
  const order = combine([...wordHits.keys()], [...byMeaning.keys()]).slice(0, limit);
  const meaningHits = new Map(
    retriever
      .getChunkHits(
        ranking.buildId,
        order.flatMap((path) => byMeaning.get(path)?.chunkId ?? []),
        args,
      )
      .map((hit) => [hit.path, hit]),
  );

  // One passage per note: a note found by its words is shown at those words.
  const hits = order.flatMap((path) => {
    const hit = wordHits.get(path) ?? meaningHits.get(path);
    if (!hit) return [];
    const similarity = byMeaning.get(path)?.similarity;
    return similarity === undefined
      ? [hit]
      : [{ ...hit, similarity: Number(similarity.toFixed(3)) }];
  });
  // The index was rebuilt in between: the word result is complete and current.
  if (!hits.length) return null;
  return {
    ...words,
    hits,
    hitCount: hits.length,
    metrics: { ...words.metrics, latencyMs: words.metrics.latencyMs + (Date.now() - startedAt) },
    wordEvidence: { hits: words.hits, signals: words.signals },
  };
}

function combine(byWords: string[], byMeaning: string[]): string[] {
  const order = new Set(byWords.slice(0, WORD_LEADS));
  const fresh = byMeaning.filter((path) => !order.has(path));
  for (const path of fresh.slice(0, MEANING_LEADS)) order.add(path);
  const words = byWords.slice(WORD_LEADS);
  const rest = fresh.slice(MEANING_LEADS);
  for (let index = 0; index < Math.max(words.length, rest.length); index += 1) {
    if (words[index]) order.add(words[index]);
    if (rest[index]) order.add(rest[index]);
  }
  return [...order];
}
