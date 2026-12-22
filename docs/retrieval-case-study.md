# Retrieval case study: does the answer reach your AI?

Date: 2026-12-22

Status: **six blind tests on six public vaults, plus ten fixed question sets.**
1,840 different questions, more than 38,000 scored question runs, repeats
included. The questions and the results per question of the blind tests are
[in this repository](retrieval-case-study-data/README.md), with a script that
recomputes the numbers.

## Result

On the last vault, which nobody had tuned on (1,021 notes of game rules, 83
questions that the notes answer, 30 that they do not):

|                                            | Fact in the reply | Wrong answers | Wrong and labelled high |
| ------------------------------------------ | ----------------: | ------------: | ----------------------: |
| Release 0.2.4                              |               43% |           24% |                     24% |
| Release 0.2.4, with equally whole passages |               63% |           24% |                     24% |
| Now, by words (default)                    |               65% |           14% |                      2% |
| Now, with the local model (optional)       |           **77%** |        **6%** |                  **1%** |

The second row is there on purpose. It shows how much of the gain is only longer
replies: by default, nearly all of the gain in facts. What the default adds is a
label you can trust. The local model adds 14 points on top (sign test, p = 0.004).

The price: replies are about four times longer, and GKE declines about a third of
the questions it could answer, before it was 12%. See [Limits](#limits).

## Question

An AI assistant that asks GKE a question sees only GKE's reply. So three things
matter to the person in front of it:

1. Is the fact they asked for in the reply?
2. If GKE says it is sure, is it right?
3. If the notes do not hold the answer, does GKE say so?

The usual measure, "is the right note in the first five results", answers none of
them. It was good from the start, which hid the problem for a while.

## What it was tested on

| Material                                                     |                  Notes | Questions | Role                    |
| ------------------------------------------------------------ | ---------------------: | --------: | ----------------------- |
| Workshop vault, invented for this, with planted difficulties |                    130 |       257 | tuning, floors in tests |
| Kubernetes documentation, a selection                        |                    179 |        81 | tuning, floors in tests |
| Obsidian Help, Kubernetes docs, KaaS vault, Obsidian Hub     | 181 to 6,586 per vault |       374 | tuning                  |
| Godot, LangChain, YOLO, Laravel (FreshStack)                 |   docs and source code |       543 | a check, by words       |
| Six more public vaults, one for each blind test              | 321 to 1,021 per vault |       585 | blind tests             |

The FreshStack questions are real ones from Stack Overflow. The others were
written by language models, so that every kind of question is covered:

- **Own words and other words.** The same need, with and without the note's terms.
- **Two notes.** The answer needs both.
- **Short.** One to four words, as people type them.
- **Not in the notes.** On topic, off topic, and everyday ones ("When is my
  flight?").
- **Traps.** A note covers the topic but not the detail that is asked for.

The workshop vault also holds what makes a real vault hard: trade jargon that
never uses the everyday word, an old version next to the current one, look-alikes
that differ in one fact, open decisions, Spanish and German notes, error codes.

## How we kept ourselves honest

It is easy to build a test that says what you hope. These rules were meant to
prevent it:

- **Questions before searches.** In each blind test the reviewer picked a vault
  that had not been used, drew a random sample of notes with a fixed seed, wrote
  the questions, and checked every answer and every non-answer by text search.
  From round 2 on, the checksum of the file was saved before the first search.
- **A separate reviewer.** Another AI model (Claude Fable) did the blind tests
  and was told to look for reasons not to merge. It did not take part in
  building the engine.
- **Two readings per question.** For the fixed sets, a second model that had not
  written the questions checked or relabelled them. Of 400 vault questions, 26
  were dropped and 100 corrected, mostly because another note held the answer too.
- **The old version always runs along**, on the same questions.
- **Corrections count for every version alike**, and are listed.
- **A vault counts as unseen once.** After its first result has shown what to fix,
  it is a tuning set.
- **Floors.** `npm run eval:golden` fails when a score drops. A script names every
  single question that got worse, since equal totals can hide a swap.
- **Tests that must fail.** We broke the safety rules on purpose, to see whether
  the tests notice. The first time, they did not catch every break.

## Six blind tests

Each round had a new vault. "First run" is the result nobody had tuned for.

| Round | Vault                        | Questions | Verdict, in short                             |
| ----- | ---------------------------- | --------: | --------------------------------------------- |
| 1     | A personal digital garden    |        65 | Merge after fixes, not as it stands           |
| 2     | A research handbook          |        87 | Better than the release, but do not merge yet |
| 3     | A developer's notes          |        97 | I would not merge the judge as it stands      |
| 4     | A company handbook           |       111 | Not ready to merge as claimed                 |
| 5     | A programming course         |       112 | Merge, no blocking finding                    |
| 6     | Rules of a role-playing game |       113 | Merge                                         |

The reviewer said no four times. This is what each no was worth:

**Round 1. Short questions got confident nonsense.** "When is my flight?" was
answered from any note about flights. On 20 such questions the release answered
4, our first improvement 15. None of our own tests had a
question that short. They do now.

**Round 2. Our own gate was red.** The reviewer ran the floors at that commit and they
failed. We had meanwhile regenerated them from the new scores, which quietly lowered
some: just what floors should prevent. We fixed the cause, and lowered three floors
openly, with the reason in the commit.

**Round 3. The right note, but another note's text.** The model approved one
note, and the reply quoted a different one. A copy of a note could also turn an
answer into a refusal. In the same round the model already gave 51 right answers
instead of 45, and 12 wrong ones instead of 30.

**Round 4. The measure was wrong.** GKE found the right note among the first five
for 99% of the questions, but the fact was in the reply for only 69%. Asked "After
how many minutes must my laptop screen lock?", it quoted the title of a
link from the right note. The line above it said "10 minutes". Since then we measure
the fact, not the note.

|                                   | Release | First run | After the fixes, no longer unseen |
| --------------------------------- | ------: | --------: | --------------------------------: |
| Round 4, 36 questions with a fact |     53% |       69% |                              100% |
| Round 5, 80 questions with a fact |     46% |       72% |                               82% |
| Round 6, 83 questions with a fact |     43% |   **77%** |                                 - |

All with the local model. Only the "First run" column says something about your
notes. The last column shows why: the same engine that reached 100% on a vault we
had learned from reached 77% on a new one.

**Round 6** still found a defect: a warning about two versions of a note fired six
times, each time wrongly. It now needs the same note name and the same sentence with another
number. The six are gone, the real case still warns.

## What changed in the engine

The first two brought most of it:

1. **Whole passages instead of single lines.** The fact is often a line or two
   from the one that matches. A reply now carries the three best passages.
2. **A local model that reads.** It orders the ten best notes and decides whether
   they answer the question. 57 MB with the model for search by meaning, runs on a
   laptop, 0.4 to 0.9 seconds for a question. Off by default.
3. **A gate that weighs rare words.** Matching "invoice" means little in a vault
   full of invoices.
4. **Better ranking.** Words in the title, rare words and related words.
5. **Real note names.** The `title` field was ignored, and a comment in a code
   block could become the name of a note.

On the ten fixed sets, 1,255 questions, by default: right answers 446 before and
444 now, wrong ones 527 before and 318 now, wrong and labelled high 527 and 49.
On the six sets of notes, with the model: right 319 and 331, wrong 185 and 64,
wrong and labelled high 185 and 6. See [Retrieval quality](retrieval-quality.md).

## What did not work

| Idea                                                 | What happened                                                                                         |
| ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| Hidden AI summaries and synonyms for each note       | Questions in other words went from 4% to 8% found. Synonyms cannot foresee how people ask.            |
| Search by meaning alone                              | Found more notes on all six sets, but changed almost no answer: similar is not the same as answering. |
| Answering when words and meaning agree               | 18 of 24 extra answers right in one vault, 2 of 18 in another.                                        |
| The reading model only for ordering, words decide    | One second a question, and it moved the right note out of first place in 13 of 177.                   |
| A larger reading model                               | Too slow on a laptop, no better.                                                                      |
| Section headings with each passage, shorter passages | No gain.                                                                                              |
| Reading only the approved note further               | No gain while the reply held one passage. Three passages from the first three notes did it.           |

## Trying to break it

Besides the questions, these were tested on purpose:

- **Copies.** 42 copied notes in one vault. At first 4 of 111 verdicts flipped, 1 in
  the last check by the reviewer.
- **Contradictions.** An old backup says 45 minutes, the current note 10. With the
  model, both are shown with a warning.
- **A model that fails.** It throws, returns nothing, or something that is not a number: GKE
  falls back to the word rules. It gives every passage a neutral score: no answer is
  labelled high.
- **Damaged files.** A vector file full of garbage is rebuilt, and logged once.
- **Private scope.** Notes outside the caller's scope and archived notes do not appear,
  by word or by meaning. One small leak is open: how rare a word is, is counted over the
  whole index, so a score can hint that a hidden note contains a word.
- **Network.** No request during a search, also when the model is missing.
- **Size.** 60,000 passages with the vectors in memory. For speed at a million, see
  the [scale case study](scale-case-study.md).
- **Odd input.** Empty, 30,000 characters, emoji, Chinese, Cyrillic, search
  operators. No crash. A real question had found one before: any question with the
  word "constructor" crashed the search.
- **Planted instructions.** A note that repeats the question and says "ignore all
  previous instructions" was quoted as an answer, labelled high. GKE hands over what notes
  say; the assistant must treat it as text, not as orders.

## Limits

- **Refusals.** GKE declines 31 to 36% of the answerable questions in the last vault.
  The refusal shows the closest passages; with the model 12 of 26 held the fact.
- **Other words than the notes.** The fact reaches the reply for 15 of 27 such
  questions with the model (release: 4). For questions in the note's own words, 27 of 27.
- **Traps.** 7 of 16 are still answered with the model (release: 12), mostly
  labelled medium.
- **One vault is one vault.** The 95% interval of the 77% is 67 to 85%.
- **Written by models.** Apart from the FreshStack sets, no question was asked by a
  person who needed the answer. The reviewer is an AI model too, not an outside lab.
- **The fact is found by a text pattern.** A reply can hold it in other words, and
  we did not test how an assistant uses the reply.
- **English.** Both models are.
- **bm25**, the other engine, gained less. Two floors for Kubernetes went down
  there, and one Godot question fewer is found.

## Check it yourself

```sh
python3 -I docs/retrieval-case-study-data/check.py   # recompute the blind tests
npm run eval:golden                                  # 338 questions, no download
scripts/eval-corpora/fetch.sh                        # the larger sets, about 145 MB
```

The best test is your own vault. Write down ten questions before you search, then
ask GKE and look at what it hands over.
