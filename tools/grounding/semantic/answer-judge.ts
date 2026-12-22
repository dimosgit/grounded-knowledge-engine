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
/** Shorter lines with a number are labels or list items, not statements. */
const MIN_STATEMENT_WORDS = 4;
/** Below this the model finds that the passage does not answer the question. */
const REJECTED_SCORE = -4;
/** From here on the model is sure; only then can an answer be labelled high. */
const SURE_SCORE = 2;
/** Below this, the notes more likely miss the question than answer it. */
export const MIN_ANSWER_LIKELIHOOD = 0.5;
/** From here on, about 19 of 20 answers were right (docs/retrieval-quality.md). */
export const HIGH_ANSWER_LIKELIHOOD = 0.88;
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
): Promise<{
  notes: JudgedNote[];
  answerLikelihood: number;
  /** The first two notes hold the same passage with different numbers. */
  disputed: boolean;
}> {
  const scores = await judge.score(
    question,
    candidates.flatMap((note) => note.passages),
  );
  if (
    scores.length < candidates.flatMap((note) => note.passages).length ||
    !scores.every(Number.isFinite)
  )
    throw new Error("The model that judges answers returned no usable scores.");
  let at = 0;
  const read = candidates.map((note): ReadNote => {
    const own = scores.slice(at, (at += note.passages.length));
    const score = Math.max(...own);
    return { note, score, passage: own.indexOf(score) };
  });
  const byScore = [...read].sort((a, b) => b.score - a.score);
  // Copies of a passage are one note under several names. They share the best
  // place any of them has, so that adding a copy changes nothing.
  const groups: ReadNote[][] = [];
  for (const item of byScore) {
    const group = groups.find(([head]) => overlap(head!, item) >= COPY_OVERLAP);
    if (group) group.push(item);
    else groups.push([item]);
  }
  const ranked = groups.map((notes, place) => {
    const wordRank = rankWithoutCopies(notes, groups, "wordRank");
    const meaningRank = rankWithoutCopies(notes, groups, "meaningRank");
    return {
      notes: [...notes].sort(
        (a, b) =>
          fusedRank(b.note) - fusedRank(a.note) ||
          a.note.path.length - b.note.path.length ||
          a.note.path.localeCompare(b.note.path),
      ),
      score: notes[0]!.score,
      agree: wordRank < AGREE_WITHIN && meaningRank < AGREE_WITHIN,
      value: fusedRank({ wordRank, meaningRank }) + JUDGE_SHARE / (RANK_OFFSET + place),
    };
  });
  const ordered = [...ranked].sort((a, b) => b.value - a.value);
  const first = ordered[0];
  const rival = ranked.find((group) => group !== first);
  const score = first?.score ?? UNRELATED;
  const logit =
    WEIGHTS.bias +
    WEIGHTS.score * score +
    WEIGHTS.lead * (score - (rival?.score ?? UNRELATED)) +
    WEIGHTS.rareWords * evidence.rarityCoverage +
    WEIGHTS.words * Math.min(evidence.askedWords, MAX_WORDS) +
    (first?.agree ? WEIGHTS.agree : 0);
  let likelihood = 1 / (1 + Math.exp(-logit));
  // The other signals cannot outvote what the model read.
  const disputed = disagree(first?.notes ?? []);
  if (score < SURE_SCORE || disputed)
    likelihood = Math.min(likelihood, HIGH_ANSWER_LIKELIHOOD - 0.01);
  if (score < REJECTED_SCORE) likelihood = Math.min(likelihood, MIN_ANSWER_LIKELIHOOD - 0.01);
  return {
    notes: ordered.flatMap(({ notes }) =>
      notes.map(({ note, passage }) => ({ path: note.path, passage })),
    ),
    answerLikelihood: Number(likelihood.toFixed(3)),
    disputed,
  };
}

/** The best rank in a group of copies, counting other notes' copies once. */
function rankWithoutCopies(
  group: readonly ReadNote[],
  groups: readonly ReadNote[][],
  list: "wordRank" | "meaningRank",
): number {
  const best = (notes: readonly ReadNote[]) =>
    Math.min(...notes.map(({ note }) => note[list] ?? MISSING_RANK));
  const rank = best(group);
  if (rank === MISSING_RANK) return rank;
  const ahead = groups
    .filter((other) => other !== group)
    .flatMap((other) =>
      other.filter(({ note }) => (note[list] ?? MISSING_RANK) < rank && note[list] !== best(other)),
    );
  return rank - ahead.length;
}

interface ReadNote {
  note: Candidate;
  score: number;
  passage: number;
}

const wordsOf = ({ note, passage }: ReadNote): Set<string> => {
  const [, ...text] = (note.passages[passage] ?? "").split("\n");
  return new Set(foldText(text.join("\n")).match(/[\p{L}\p{N}]+/gu) ?? []);
};

/** Which share of their words two passages have in common. */
function overlap(a: ReadNote, b: ReadNote): number {
  const [one, two] = [wordsOf(a), wordsOf(b)];
  let shared = 0;
  for (const word of one) if (two.has(word)) shared += 1;
  return shared ? shared / (one.size + two.size - shared) : 0;
}

/** "Parking", "Parking (copy)" and "parking backup 2023" are versions of one note. */
function versionName({ note, passage }: ReadNote): string {
  const [title = ""] = (note.passages[passage] ?? "").split("\n");
  return foldText(title)
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/\b(?:copy|backup|old|new|draft|final|archived?|version|v?\d+)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Two versions of one note that say the same with another number, such as "closes
 * after 45 minutes" and "after 10 minutes". Notes with other names are other things:
 * two creatures or two products may share a sentence and rightly differ in it.
 */
function disagree(copies: readonly ReadNote[]): boolean {
  const [first, ...others] = copies;
  if (!first) return false;
  const statements = (copy: ReadNote) => {
    const found = new Map<string, string>();
    const [, ...text] = (copy.note.passages[copy.passage] ?? "").split("\n");
    for (const line of foldText(text.join("\n")).split(/\n|[.!?](?=\s)/)) {
      const plain = line.replace(/^[\s>*+-]*(?:\d+[.)]?\s*$|\d+[.)]\s+)?/, "").trim();
      const frame = plain.replace(/\d+/g, "#");
      if (frame.includes("#") && (frame.match(/\p{L}+/gu) ?? []).length >= MIN_STATEMENT_WORDS)
        found.set(frame, plain);
    }
    return found;
  };
  const own = statements(first);
  return others
    .filter((copy) => versionName(copy) === versionName(first))
    .some((copy) =>
      [...statements(copy)].some(([frame, plain]) => own.has(frame) && own.get(frame) !== plain),
    );
}

const words = (text: string) => new Set(text.split(" "));
const ENGLISH = words(
  "the of and to is are were what which who whom whose when where why how do does did can " +
    "could should would will may must has have had be been for from with without by at as it its " +
    "this that these those my our your their his her you we they if or not on any there",
);
/** Words of other languages that English text does not use. */
const OTHER = words(
  "el los del que una por para como cuando donde cuanto cual quien mis esta der das und ist sind " +
    "wie viele kann ich ein eine einen einem einer auf fuer mit von wann wer wen warum wir nicht " +
    "bei oder dem den wird haben ueber aus les est dans avec pour quand comment qui quel quelle " +
    "notre nos kostet cuesta",
);
/** Short ones that also occur in English ("LA office", "du -sh"): two are needed. */
const MAYBE_OTHER = words(
  "la las le un se lo al mi tu su hay es y o con im zu wo des on sur ou et du mon ma was",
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
    if (OTHER.has(word)) other += 2;
    else if (MAYBE_OTHER.has(word)) other += 1;
  }
  return (
    !/[^\p{Script=Latin}\p{P}\p{S}\p{N}\p{Z}\p{C}]/u.test(question) &&
    (other < 2 || other / 2 < english)
  );
}
