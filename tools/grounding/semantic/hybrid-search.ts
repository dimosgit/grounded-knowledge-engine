import type { KbRetriever, SearchArgs, SearchHit, SearchResult } from "../types.js";
import { fusedRank, judgeCandidates, readsAsEnglish } from "./answer-judge.js";
import type { SemanticIndex, SemanticRanking } from "./semantic-index.js";

/**
 * Without the judge, the best notes by words keep their places at the top, then
 * come the closest in meaning, then the rest in turn. With it, the best notes of
 * both lists are read and ordered by how well they answer.
 */
const WORD_LEADS = 2;
const MEANING_LEADS = 3;
const WORD_POOL = 30;
const MEANING_POOL = 50;
const DEFAULT_LIMIT = 8;
const MEANING_READ_POOL = 20;
/** Notes the judge reads, up to two passages each: 0.2 to 0.5 s on a laptop. */
const NOTES_READ = 10;
/** The first notes are read further, as the fact is often a few passages away. */
const NOTES_READ_FURTHER = 3;
/** Passages read of each of them; those with the asked words first. */
const PASSAGES_PER_NOTE = 12;
/** Passages in a reply: with three, 9 of 10 replies held the fact, with one 7 of 10. */
const PASSAGES_IN_REPLY = 3;

/**
 * Search by words, and add notes that say the same in other words.
 *
 * Closeness in meaning cannot tell whether a note answers the question:
 * questions the notes only touch on score as close as questions they answer.
 * The judge reads the passages and can. Where it does not apply, the answer
 * gate decides from the word evidence, kept beside the combined hits. Any
 * failure on the meaning side is reported once and falls back to words.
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
  const judged = await readBest(retriever, semantic, args, words, wordHits, ranking);
  if (judged) {
    const seen = new Set(judged.hits.map((hit) => hit.path));
    const rest = combine([...wordHits.keys()], [...byMeaning.keys()]).filter((p) => !seen.has(p));
    return result([...judged.hits, ...hitsFor(rest)].slice(0, limit), judged);
  }
  return result(hitsFor(combine([...wordHits.keys()], [...byMeaning.keys()]).slice(0, limit)));

  // One passage per note: a note found by its words is shown at those words.
  function hitsFor(order: string[]): SearchHit[] {
    const meaningHits = new Map(
      retriever.getChunkHits!(
        ranking!.buildId,
        order.flatMap((path): number | number[] =>
          wordHits.has(path) ? [] : (byMeaning.get(path)?.chunkId ?? []),
        ),
        args,
      ).map((hit) => [hit.path, hit]),
    );
    return order.flatMap(
      (path): SearchHit | SearchHit[] => wordHits.get(path) ?? meaningHits.get(path) ?? [],
    );
  }

  function result(found: SearchHit[], verdict?: Verdict): SearchResult | null {
    // The index was rebuilt in between: the word result is complete and current.
    if (!found.length) return null;
    const hits = found.map((hit) => {
      const similarity = byMeaning.get(hit.path)?.similarity;
      return similarity === undefined ? hit : { ...hit, similarity: Number(similarity.toFixed(3)) };
    });
    return {
      ...words,
      hits,
      hitCount: hits.length,
      metrics: { ...words.metrics, latencyMs: words.metrics.latencyMs + (Date.now() - startedAt) },
      wordEvidence: { hits: words.hits, signals: words.signals },
      ...(verdict
        ? {
            answerLikelihood: verdict.answerLikelihood,
            ...(verdict.disputed ? { answerDisputed: true } : {}),
            answerPassages: verdict.passages,
          }
        : {}),
    };
  }
}

interface Verdict {
  answerLikelihood: number;
  disputed: boolean;
  /** The approved passage, then the next best of the first notes. */
  passages: SearchHit[];
}

/** Let the judge read the best notes of both lists; null where it does not apply. */
async function readBest(
  retriever: KbRetriever,
  semantic: SemanticIndex,
  args: SearchArgs,
  words: SearchResult,
  wordHits: Map<string, SearchHit>,
  ranking: SemanticRanking,
): Promise<({ hits: SearchHit[] } & Verdict) | null> {
  const { judge } = semantic;
  const { rarityCoverage, askedWords } = words.signals;
  if (!judge || !retriever.getPassageText || !readsAsEnglish(words.query)) return null;
  // Whether words and meaning agree says nothing while passages are missing.
  if (!ranking.complete || rarityCoverage === undefined || askedWords === undefined) return null;
  const wordRank = new Map([...wordHits.keys()].map((path, index) => [path, index]));
  const near = ranking.notes.slice(0, MEANING_READ_POOL);
  const meaningRank = new Map(near.map((note, index) => [note.path, index]));
  const ranks = (path: string) => ({
    wordRank: wordRank.get(path),
    meaningRank: meaningRank.get(path),
  });
  const best = [...new Set([...wordRank.keys(), ...meaningRank.keys()])]
    .sort((a, b) => fusedRank(ranks(b)) - fusedRank(ranks(a)) || a.localeCompare(b))
    .slice(0, NOTES_READ);
  const chunkIds = near.filter((note) => best.includes(note.path)).map((note) => note.chunkId);
  const meaningHits = new Map(
    retriever.getChunkHits!(ranking.buildId, chunkIds, args).map((hit) => [hit.path, hit]),
  );
  const passages = new Map(
    best.map((path) => {
      const own = [wordHits.get(path), meaningHits.get(path)].filter((hit) => hit !== undefined);
      return [path, own.filter((hit, at) => !at || hit.endLine !== own[0].endLine)];
    }),
  );
  const candidates = best
    .filter((path) => passages.get(path)!.length > 0)
    .map((path) => ({
      path,
      ...ranks(path),
      passages: passages
        .get(path)!
        .map((hit) => `${hit.title}\n${retriever.getPassageText!(hit) || hit.snippet}`),
    }));
  if (!candidates.length) return null;
  try {
    const { notes, ...verdict } = await judgeCandidates(judge, words.query, candidates, {
      rarityCoverage,
      askedWords,
    });
    const hits = notes.map((note) => passages.get(note.path)![note.passage]);
    const further = await readFurther(hits.slice(0, NOTES_READ_FURTHER));
    // Two versions that disagree stay as they were compared.
    if (hits[0] && further[0] && !verdict.disputed) hits[0] = further[0];
    return { hits, ...verdict, passages: further };
  } catch (error) {
    semantic.report(error);
    return null;
  }

  /** The best passage of the first note, then the best others of all these notes. */
  async function readFurther(notes: readonly SearchHit[]): Promise<SearchHit[]> {
    const pool = notes.flatMap((hit) => {
      const own = retriever.getChunkHits!(
        ranking.buildId,
        retriever.getNoteChunkIds?.(hit.path) ?? [],
        args,
      )
        .filter(({ endLine }) => endLine !== hit.endLine)
        .sort((a, b) => b.score - a.score || a.lineNumber - b.lineNumber);
      return [hit, ...own.slice(0, PASSAGES_PER_NOTE - 1)];
    });
    const scores = await judge!.score(
      words.query,
      pool.map((hit) => `${hit.title}\n${retriever.getPassageText!(hit) || hit.snippet}`),
    );
    const byScore = pool
      .map((hit, index) => ({ hit, score: scores[index] ?? -Infinity }))
      .sort((a, b) => b.score - a.score)
      .map(({ hit }) => hit);
    const first = byScore.find(({ path }) => path === notes[0]?.path);
    if (!first) return [];
    // A copy of a passage adds nothing to the reply.
    const texts = new Set([retriever.getPassageText!(first)]);
    const others = byScore.filter((hit) => {
      const text = retriever.getPassageText!(hit);
      if (texts.has(text)) return false;
      texts.add(text);
      return true;
    });
    return [first, ...others].slice(0, PASSAGES_IN_REPLY);
  }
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
