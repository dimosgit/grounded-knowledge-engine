#!/usr/bin/env node
/**
 * Deterministic synthetic corpus for the scale benchmark.
 *
 * Writes Markdown notes under `<out>/kb/notes/`, plus `cases.json` (an eval
 * file the existing retrieval evaluator reads) and `queries.json` (the latency
 * workload). Every word is a generated pseudo-word, so the corpus holds no real
 * content. The same seed and size always produce the same bytes.
 *
 * Usage: tsx tools/grounding/bench/generate-corpus.ts --chunks 100000 [--out DIR] [--seed N]
 *          [--no-stopwords]
 */
import fs from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { STOPWORDS } from "../sqlite-index.js";

export interface CorpusOptions {
  out: string;
  chunks: number;
  seed: number;
  /**
   * Give the most frequent ranks to GKE's stopwords, as in natural text where
   * function words lead the frequency list. False keeps invented words at
   * every rank: a harsher case where the commonest words are never dropped.
   */
  stopwords?: boolean;
}

export interface CorpusManifest {
  seed: number;
  targetChunks: number;
  documents: number;
  paragraphs: number;
  bytes: number;
  cases: number;
  queries: number;
  vocabulary: number;
  stopwords: boolean;
}

/**
 * Vocabulary grows with the corpus as Heaps' law predicts (V = K * n^0.5):
 * 40k words at 10k chunks, about 126k at 100k and 400k at 1M.
 */
const VOCABULARY_AT_10K_CHUNKS = 40_000;
const HEAPS_BETA = 0.5;
/** Measured on this generator: one paragraph yields about 1.23 index chunks. */
const CHUNKS_PER_PARAGRAPH = 1.23;

export function vocabularySizeFor(chunks: number): number {
  return Math.round(VOCABULARY_AT_10K_CHUNKS * Math.max(1, chunks / 10_000) ** HEAPS_BETA);
}
const ZIPF_EXPONENT = 1.07;
const PARAGRAPHS_MIN = 12;
const PARAGRAPHS_MAX = 28;
const SENTENCES_MIN = 6;
const SENTENCES_MAX = 9;
const WORDS_MIN = 8;
const WORDS_MAX = 15;
const FILES_PER_SHARD = 500;
const EXACT_CASES = 80;
const VAGUE_CASES = 80;
const PARTIAL_CASES = 40;
const NEGATIVE_CASES = 40;
const DISTRACTORS_PER_VAGUE = 3;
const WORKLOAD_QUERIES = 600;
/** Planted vague words come from this rank band: present in filler, never dominant. */
const MID_BAND: [number, number] = [2_000, 8_000];

const ONSETS = [
  "b",
  "d",
  "f",
  "g",
  "k",
  "l",
  "m",
  "n",
  "p",
  "r",
  "s",
  "t",
  "v",
  "z",
  "br",
  "dr",
  "kl",
  "pr",
  "st",
  "tr",
  "sk",
  "gl",
];
const VOWELS = ["a", "e", "i", "o", "u", "ai", "eo", "ua"];
const CODAS = ["", "", "", "n", "r", "s", "l", "x", "m"];

/** mulberry32: small, fast, deterministic. */
export function createRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function intBetween(random: () => number, min: number, max: number): number {
  return min + Math.floor(random() * (max - min + 1));
}

function syllable(random: () => number): string {
  return (
    ONSETS[Math.floor(random() * ONSETS.length)] +
    VOWELS[Math.floor(random() * VOWELS.length)] +
    CODAS[Math.floor(random() * CODAS.length)]
  );
}

/** Unique pseudo-words of two to four syllables, at least five letters. */
export function buildVocabulary(
  random: () => number,
  size: number,
  exclude = new Set<string>(),
): string[] {
  const words = new Set<string>();
  while (words.size < size) {
    const count = intBetween(random, 2, 4);
    let word = "";
    for (let i = 0; i < count; i += 1) word += syllable(random);
    if (word.length < 5 || exclude.has(word)) continue;
    words.add(word);
  }
  return [...words];
}

export function buildZipfSampler(
  random: () => number,
  size: number,
  exponent: number,
): () => number {
  const cdf = new Float64Array(size);
  let total = 0;
  for (let rank = 1; rank <= size; rank += 1) {
    total += 1 / rank ** exponent;
    cdf[rank - 1] = total;
  }
  return () => {
    const target = random() * total;
    let low = 0;
    let high = size - 1;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (cdf[mid] < target) low = mid + 1;
      else high = mid;
    }
    return low;
  };
}

interface VagueNeedle {
  words: string[];
  target: number;
  distractors: number[];
}

interface ExactNeedle {
  code: string;
  subject: string;
  value: number;
  target: number;
}

function capitalize(word: string): string {
  return word.charAt(0).toUpperCase() + word.slice(1);
}

function docPath(index: number): string {
  const shard = String(Math.floor(index / FILES_PER_SHARD)).padStart(4, "0");
  return `kb/notes/s${shard}/note-${String(index).padStart(7, "0")}.md`;
}

function spread(count: number, total: number, offset: number): number[] {
  return Array.from(
    { length: count },
    (_, i) => Math.floor(((i + offset) * total) / (count + 1)) % total,
  );
}

export async function generateCorpus(options: CorpusOptions): Promise<CorpusManifest> {
  const random = createRandom(options.seed);
  const stopwords = options.stopwords !== false;
  const size = vocabularySizeFor(options.chunks);
  const invented = buildVocabulary(random, size, STOPWORDS);
  const vocabulary = stopwords
    ? [...STOPWORDS, ...invented.slice(0, size - STOPWORDS.size)]
    : invented;
  // Planted and query words are drawn by rank among content words only.
  const offset = stopwords ? STOPWORDS.size : 0;
  const content = (rank: number) => vocabulary[offset + rank];
  const vocabSet = new Set(vocabulary);
  // Codes and unseen codes use words that never occur in filler text.
  const codeWords = buildVocabulary(random, EXACT_CASES + NEGATIVE_CASES, vocabSet);
  const sample = buildZipfSampler(random, vocabulary.length, ZIPF_EXPONENT);

  const averageParagraphs = (PARAGRAPHS_MIN + PARAGRAPHS_MAX) / 2;
  const documents = Math.max(
    EXACT_CASES + VAGUE_CASES * (1 + DISTRACTORS_PER_VAGUE),
    Math.round(options.chunks / (averageParagraphs * CHUNKS_PER_PARAGRAPH)),
  );

  // Planted facts: positions depend only on the document count.
  const exact: ExactNeedle[] = spread(EXACT_CASES, documents, 1).map((target, i) => ({
    code: `${codeWords[i]}-${String(1000 + i * 37).padStart(4, "0")}`,
    subject: content(intBetween(random, 300, 1500)),
    value: intBetween(random, 10, 990),
    target,
  }));
  const usedVague = new Set<string>();
  const vague: VagueNeedle[] = spread(VAGUE_CASES, documents, 0.5).map((target, i) => {
    const words: string[] = [];
    while (words.length < 4) {
      const word = content(intBetween(random, MID_BAND[0], MID_BAND[1]));
      if (usedVague.has(word)) continue;
      usedVague.add(word);
      words.push(word);
    }
    const distractors = Array.from(
      { length: DISTRACTORS_PER_VAGUE },
      (_, d) =>
        (target + 1 + Math.floor(((d + 1) * documents) / (DISTRACTORS_PER_VAGUE + 2)) + i) %
        documents,
    ).filter((index) => index !== target);
    return { words, target, distractors };
  });

  const plantedByDoc = new Map<number, string[]>();
  const plant = (doc: number, sentence: string) => {
    const list = plantedByDoc.get(doc) ?? [];
    list.push(sentence);
    plantedByDoc.set(doc, list);
  };
  for (const needle of exact) {
    plant(
      needle.target,
      `The ${needle.code} limit for ${needle.subject} is ${needle.value} units.`,
    );
  }
  const subsets = [
    [0, 1],
    [2, 3],
    [0, 2],
  ];
  for (const needle of vague) {
    plant(needle.target, `${capitalize(needle.words.join(" "))} stay aligned in this note.`);
    needle.distractors.forEach((doc, d) => {
      const pair = subsets[d % subsets.length].map((index) => needle.words[index]);
      plant(doc, `${capitalize(pair.join(" "))} appear here without the rest.`);
    });
  }

  const sentence = (): string => {
    const count = intBetween(random, WORDS_MIN, WORDS_MAX);
    const words: string[] = [];
    for (let i = 0; i < count; i += 1) words.push(vocabulary[sample()]);
    return `${capitalize(words.join(" "))}.`;
  };

  await fs.rm(path.join(options.out, "kb"), { recursive: true, force: true });
  let bytes = 0;
  let paragraphs = 0;
  let shardMade = -1;
  for (let index = 0; index < documents; index += 1) {
    const shard = Math.floor(index / FILES_PER_SHARD);
    const relPath = docPath(index);
    if (shard !== shardMade) {
      await fs.mkdir(path.join(options.out, path.dirname(relPath)), { recursive: true });
      shardMade = shard;
    }
    const title = `${capitalize(vocabulary[sample()])} ${vocabulary[sample()]} ${vocabulary[sample()]}`;
    const count = intBetween(random, PARAGRAPHS_MIN, PARAGRAPHS_MAX);
    const planted = plantedByDoc.get(index) ?? [];
    const blocks: string[] = [];
    for (let p = 0; p < count; p += 1) {
      const lines: string[] = [];
      const sentences = intBetween(random, SENTENCES_MIN, SENTENCES_MAX);
      for (let s = 0; s < sentences; s += 1) lines.push(sentence());
      // Planted facts go mid-paragraph in the middle of the note.
      if (p === Math.floor(count / 2) && planted.length) lines.splice(2, 0, ...planted);
      blocks.push(lines.join("\n"));
    }
    paragraphs += count;
    const text = `---\ntitle: ${title}\ntype: note\n---\n\n# ${title}\n\n${blocks.join("\n\n")}\n`;
    bytes += Buffer.byteLength(text);
    await fs.writeFile(path.join(options.out, relPath), text);
  }

  const cases: Record<string, unknown>[] = [];
  for (const needle of exact) {
    cases.push({
      id: `exact-${needle.code}`,
      category: "exact",
      query: `${needle.code} limit`,
      mode: "generic",
      expectedPathPatterns: [docPath(needle.target)],
      forbiddenPathPatterns: [],
      expectAbstention: false,
    });
  }
  vague.forEach((needle, i) => {
    cases.push({
      id: `vague-${i}`,
      category: "vague",
      query: needle.words.join(" "),
      mode: "generic",
      expectedPathPatterns: [docPath(needle.target)],
      forbiddenPathPatterns: [],
      expectAbstention: false,
    });
  });
  vague.slice(0, PARTIAL_CASES).forEach((needle, i) => {
    cases.push({
      id: `partial-${i}`,
      category: "partial",
      query: `${needle.words.slice(0, 3).join(" ")} ${content(intBetween(random, 50, 400))}`,
      mode: "generic",
      expectedPathPatterns: [docPath(needle.target)],
      forbiddenPathPatterns: [],
      expectAbstention: false,
    });
  });
  for (let i = 0; i < NEGATIVE_CASES; i += 1) {
    const unseen = `${codeWords[EXACT_CASES + i]}-${String(9000 + i).padStart(4, "0")}`;
    cases.push({
      id: `negative-${unseen}`,
      category: "negative",
      query: `exact limit for ${unseen} ${content(intBetween(random, 100, 900))}`,
      mode: "generic",
      expectedPathPatterns: [],
      forbiddenPathPatterns: [],
      expectAbstention: true,
    });
  }

  // Floors are the requirement, set before any measurement.
  const evalFile = {
    description: `Synthetic scale set: ${documents} notes, seed ${options.seed}, ${stopwords ? "stopwords at the top ranks" : "no stopwords"}.`,
    floors: {
      overall: { recallAtK: 0.95, top1Accuracy: 0.85, abstentionAccuracy: 0.9 },
      categories: {
        exact: { recallAtK: 1, top1Accuracy: 0.95 },
        vague: { recallAtK: 0.95, top1Accuracy: 0.85 },
        partial: { recallAtK: 0.9 },
        negative: { abstentionAccuracy: 0.9 },
      },
    },
    cases,
  };

  // Latency workload: common-word queries, planted queries and code lookups.
  const queries: string[] = [];
  const caseQueries = cases.map((item) => String(item.query));
  for (let i = 0; i < WORKLOAD_QUERIES; i += 1) {
    const roll = random();
    if (roll < 0.5) {
      const count = intBetween(random, 2, 3);
      const words: string[] = [];
      for (let w = 0; w < count; w += 1) {
        let rank = sample();
        while (rank < offset) rank = sample();
        words.push(vocabulary[Math.min(rank, offset + 4_999)]);
      }
      queries.push(words.join(" "));
    } else {
      queries.push(caseQueries[Math.floor(random() * caseQueries.length)]);
    }
  }

  await fs.writeFile(
    path.join(options.out, "cases.json"),
    `${JSON.stringify(evalFile, null, 2)}\n`,
  );
  await fs.writeFile(
    path.join(options.out, "queries.json"),
    `${JSON.stringify(queries, null, 2)}\n`,
  );
  const manifest: CorpusManifest = {
    seed: options.seed,
    targetChunks: options.chunks,
    documents,
    paragraphs,
    bytes,
    cases: cases.length,
    queries: queries.length,
    vocabulary: vocabulary.length,
    stopwords,
  };
  await fs.writeFile(
    path.join(options.out, "manifest.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
  return manifest;
}

function parseArgs(argv: string[]): CorpusOptions {
  let chunks = 10_000;
  let seed = 20261128;
  let out = "";
  let stopwords = true;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      const value = argv[i + 1];
      if (value === undefined) throw new Error(`Missing value for ${arg}`);
      i += 1;
      return value;
    };
    if (arg === "--chunks") chunks = Number(next());
    else if (arg === "--seed") seed = Number(next());
    else if (arg === "--out") out = next();
    else if (arg === "--no-stopwords") stopwords = false;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (!Number.isInteger(chunks) || chunks < 1_000)
    throw new Error("--chunks must be an integer >= 1000");
  if (!Number.isInteger(seed)) throw new Error("--seed must be an integer");
  return {
    chunks,
    seed,
    stopwords,
    out: path.resolve(
      out || path.join(".cache", "scale-bench", `${chunks}${stopwords ? "" : "-nostop"}`),
    ),
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]).endsWith("generate-corpus.ts");
if (isMain) {
  const options = parseArgs(process.argv.slice(2));
  const startedAt = Date.now();
  const manifest = await generateCorpus(options);
  console.log(
    JSON.stringify({ out: options.out, ...manifest, seconds: (Date.now() - startedAt) / 1000 }),
  );
}
