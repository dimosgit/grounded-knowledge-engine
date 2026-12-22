import { foldText } from "../word-match.js";
import type { PassageJudge } from "./models.js";

/** A note found by words, by meaning, or both; ranks count from 0. */
export interface Candidate {
  path: string;
  wordRank?: number;
  meaningRank?: number;
  /** Its best passages, title first. */
  passages: string[];
}

export interface JudgedNote {
  path: string;
  /** Which of its passages answers best. */
  passage: number;
}

/** Lower ranks count little less than the first, so one list alone cannot decide. */
const RANK_OFFSET = 10;
const MISSING_RANK = 99;
/** The model's ranking counts ten times as much as the word or the meaning ranking. */
const JUDGE_SHARE = 10;
/** Reads as "among the best" in both lists. */
const AGREE_WITHIN = 3;
/** The score the model gives a passage about something else. */
const UNRELATED = -11.5;

/**
 * How likely the first note answers the question. A logistic model over five
 * signals, fitted on eight sets of notes (844 questions, 286 of them without an
 * answer) and checked by leaving each set out in turn: docs/retrieval-quality.md.
 */
const WEIGHTS = {
  score: 0.08,
  lead: 0.18,
  rareWords: 4.2,
  words: 0.22,
  agree: 0.85,
  bias: -4.5,
};
const MAX_WORDS = 10;
/** Passages sharing this much of their words are copies: they confirm, not compete. */
const COPY_OVERLAP = 0.7;

export function fusedRank(note: Pick<Candidate, "wordRank" | "meaningRank">): number {
  return (
    1 / (RANK_OFFSET + (note.wordRank ?? MISSING_RANK)) +
    1 / (RANK_OFFSET + (note.meaningRank ?? MISSING_RANK))
  );
}

/** Order the candidates by what the model reads in them, and judge the first. */
export async function judgeCandidates(
  judge: PassageJudge,
  question: string,
  candidates: readonly Candidate[],
  evidence: { rarityCoverage: number; askedWords: number },
): Promise<{ notes: JudgedNote[]; answerLikelihood: number }> {
  const scores = await judge.score(
    question,
    candidates.flatMap((note) => note.passages),
  );
  if (
    scores.length < candidates.flatMap((note) => note.passages).length ||
    scores.some(Number.isNaN)
  )
    throw new Error("The model that judges answers returned no usable scores.");
  let at = 0;
  const read = candidates.map((note): ReadNote => {
    const own = scores.slice(at, (at += note.passages.length));
    const score = Math.max(...own);
    return { note, score, passage: own.indexOf(score) };
  });
  const byScore = [...read].sort((a, b) => b.score - a.score);
  const place = new Map(byScore.map((item, index) => [item, index]));
  const value = (item: ReadNote) =>
    fusedRank(item.note) + JUDGE_SHARE / (RANK_OFFSET + place.get(item)!);
  const ordered = [...read].sort(
    (a, b) => value(b) - value(a) || a.note.path.localeCompare(b.note.path),
  );
  const first = ordered[0];
  const agree =
    (first?.note.wordRank ?? MISSING_RANK) < AGREE_WITHIN &&
    (first?.note.meaningRank ?? MISSING_RANK) < AGREE_WITHIN;
  const rival = first && byScore.find((item) => item !== first && !isCopy(item, first));
  const logit =
    WEIGHTS.bias +
    WEIGHTS.score * (first?.score ?? UNRELATED) +
    WEIGHTS.lead * ((first?.score ?? UNRELATED) - (rival?.score ?? UNRELATED)) +
    WEIGHTS.rareWords * evidence.rarityCoverage +
    WEIGHTS.words * Math.min(evidence.askedWords, MAX_WORDS) +
    (agree ? WEIGHTS.agree : 0);
  return {
    notes: ordered.map(({ note, passage }) => ({ path: note.path, passage })),
    answerLikelihood: Number((1 / (1 + Math.exp(-logit))).toFixed(3)),
  };
}

interface ReadNote {
  note: Candidate;
  score: number;
  passage: number;
}

/** The same text under another name, for example in a digest or a backup. */
function isCopy(a: ReadNote, b: ReadNote): boolean {
  const [one, two] = [a, b].map(({ note, passage }) => {
    const [, ...text] = (note.passages[passage] ?? "").split("\n");
    return new Set(foldText(text.join("\n")).match(/[\p{L}\p{N}]+/gu) ?? []);
  });
  let shared = 0;
  for (const word of one!) if (two!.has(word)) shared += 1;
  return shared > 0 && shared / (one!.size + two!.size - shared) >= COPY_OVERLAP;
}

const words = (text: string) => new Set(text.split(" "));
const ENGLISH = words(
  "the of and to is are were what which who whom whose when where why how do does did can " +
    "could should would will may must has have had be been for from with without by at as it its " +
    "this that these those my our your their his her you we they if or not on any there",
);
const OTHER = words(
  "el los las del que en un una es por para como cuando donde cuanto cual quien se lo al mi mis " +
    "tu su hay esta y o con der das und ist sind wie viele kann ich ein eine einen einem einer im " +
    "auf fuer mit von zu wann wo wer wen warum wir nicht bei oder dem den des wird haben ueber aus " +
    "les le la est dans avec pour quand comment qui quel quelle sur ou et du mon ma notre nos",
);

/**
 * The model learned from English questions and scores a right passage in another
 * language as unrelated. Such questions keep the word rules.
 */
export function readsAsEnglish(question: string): boolean {
  let english = 0;
  let other = 0;
  for (const word of foldText(question).split(/[^a-z]+/)) {
    if (ENGLISH.has(word)) english += 1;
    if (OTHER.has(word)) other += 1;
  }
  return !/[^\p{Script=Latin}\p{P}\p{S}\p{N}\p{Z}\p{C}]/u.test(question) && other <= english;
}
