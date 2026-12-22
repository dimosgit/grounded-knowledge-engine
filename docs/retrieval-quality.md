# Retrieval quality

How GKE decides whether your notes answer a question, how well that works on
real text, and where it still fails. Measured on 22 December 2026. How it was
tested, what failed on the way, and the raw results:
[Retrieval case study](retrieval-case-study.md).

## The short version

How often the reply holds the fact that was asked for, on a vault nobody had
tuned on: 1,021 notes of game rules, 83 questions that the notes answer and 30
that they do not.

|                                              | Fact in the reply | Wrong answers | Wrong and labelled high | Answerable, but declined |
| -------------------------------------------- | ----------------: | ------------: | ----------------------: | -----------------------: |
| Release before this change                   |          36 (43%) |           24% |                     24% |                      12% |
| The same search, with whole passages         |          52 (63%) |           24% |                     24% |                      12% |
| Now, by words (default)                      |          54 (65%) |           14% |                      2% |                      36% |
| Now, with the local model (`GKE_SEMANTIC=1`) |      **64 (77%)** |            6% |                      1% |                      31% |

Three things follow:

- **By words, the gain in facts comes from longer replies.** The second row shows
  it: the old search with whole passages does about as well. What the new rules
  add is an honest label.
- **The model finds more.** It is 14 points better than the same reply length
  without it (sign test, p = 0.004), mostly for questions in other words than the
  notes use.
- **A refusal is not a dead end.** It carries the closest passages, and with the
  model 12 of 26 refusals held the fact.

A reply has about 700 tokens, four times as many as before. The 95% interval of
the 77% is 67 to 85%: one vault, with questions written by a language model.

## What it is measured on

| Material                                                                     | Questions | Used for                        |
| ---------------------------------------------------------------------------- | --------: | ------------------------------- |
| [Golden sets](../tools/grounding/eval/golden/README.md) (in this repository) |       338 | tuning, and floors in the tests |
| Obsidian Help, Kubernetes docs, KaaS and Obsidian Hub vaults                 |       374 | tuning                          |
| Godot, LangChain, YOLO, Laravel (FreshStack)                                 |       543 | a check, by words               |
| Three more vaults, with a checked fact for each question                     |       336 | see below                       |

FreshStack sets are real Stack Overflow questions over documentation and source
code. The vault questions were written by a language model from the notes and
checked by a second one. The larger corpora are downloaded, not committed; see
[the evaluation scripts](../scripts/eval-corpora/README.md).

In the tables that follow, "answered right" means that a right note is among the
citations of an answer. It does not check the wording.

All ten sets by words, 1,255 questions, 1,003 of them answerable:

| Outcome                      | Before | Now |
| ---------------------------- | -----: | --: |
| Right note in the first five |    495 | 522 |
| Answered right               |    446 | 444 |
| Answered wrong               |    527 | 318 |
| Wrong with high confidence   |    527 |  49 |
| Answerable, but declined     |    158 | 319 |

The six sets of notes, with the local model, 712 questions:

| Outcome                      | Before, by words | Now, with the model |
| ---------------------------- | ---------------: | ------------------: |
| Right note in the first five |              365 |                 397 |
| Answered right               |              319 |                 331 |
| Answered wrong               |              185 |                  64 |
| Wrong with high confidence   |              185 |                   6 |

The three vaults with checked facts were each new when an independent reviewer
wrote the questions. The first two then showed what to fix, so only their first
result counts as unseen:

| Vault              | Questions with a fact | Before | First run, with the model | After the fixes |
| ------------------ | --------------------: | -----: | ------------------------: | --------------: |
| Company handbook   |                    36 |    53% |                       69% |            100% |
| Programming course |                    80 |    46% |                       72% |             82% |
| Game rules         |                    83 |    43% |                       77% |             77% |

## How GKE ranks and decides, by words

Words in a note's title count more than words in its text, rare words more than
common ones, and related words a little. A note's title is its `title` field,
else its heading, else its file name.

A strict question is answered only when one note covers enough of it: the asked
words found in the best passage or in the title, weighted by how rare each is in
your notes. Matching "the invoice" is weak evidence when every note mentions
invoices, matching "CCI-CHNG" is strong. Below 0.49 GKE declines (0.45 on bm25).

A question of one or two words matches by chance: "When is my flight?" finds any
note about flights. It is answered only when the note's title has one of the
words, or when it asks what something is ("What is singleflight?") and the
passage has every word.

A high confidence label needs at least 80% of the question's words in the passage
itself, and for a short question all of them in the title. A refusal is never
labelled high. **Treat medium as "read the passage first", not as an answer.**

## With the local model (optional)

Search by words misses a note that says the same thing in other words. With
`GKE_SEMANTIC=1`, two small models run on your machine. One finds notes by
meaning. The other, the judge, reads the ten best notes of both lists, orders
them, and says how likely the first one answers the question.

```sh
npm install --no-save @huggingface/transformers@4   # about 460 MB, optional
npm run semantic -- build --repo-root /path/to/notes # downloads both models once, 57 MB
```

Run both in the GKE checkout. A later `npm install` there removes the optional
package again; repeat the first line after an update.

Then set `GKE_SEMANTIC=1` in the MCP server's `env`. `gke semantic status` shows
how much is ready. Later builds embed only changed passages. Each search after an
edit also embeds up to 24 new passages, so a changed note is found at once; after
a large import, run the build again.

- GKE answers from a likelihood of 0.5, and says high from 0.88 if the model is
  also sure of the passage itself. On the last two vaults, 66 of 72 such answers
  held the fact. If the model clearly finds that the passage does not answer, GKE declines.
- It then reads the first three notes further. The reply carries the approved
  passage, and the next two best as "next closest passages".
- Copies of a note count as one. When two versions of a note say the same with
  another number, both are shown and GKE asks to check which is current.
- Notes and questions stay on the machine. The only downloads are the models
  ([bge-small-en-v1.5](https://huggingface.co/BAAI/bge-small-en-v1.5), MIT, and
  [ms-marco-MiniLM-L-6-v2](https://huggingface.co/Xenova/ms-marco-MiniLM-L-6-v2),
  Apache 2.0).
- A build runs at about 30 to 40 passages a second on a laptop: seconds for a
  hundred notes, around ten minutes for 20,000 passages. A question then takes
  0.4 to 0.9 seconds. Vectors need 1.5 KB of memory a passage.
- The word rules decide instead when a question is not in English, when not every
  passage is embedded yet, for team notes, and when a model is missing or fails.
  The reason is logged once.
- It works with the sqlite backend only, and not in a read-only workspace, where
  GKE writes no files.

What was tried and left out, as it gained nothing: section headings as part of a
passage, shorter passages, a larger reranking model (too slow), and
multilingual models (four times the download, mixed results).

## Known limits

- **More refusals.** GKE declines about a third of the questions it could answer,
  before it was one in eight. Most are in other words than the note: with the
  model, 21 of 27 such questions were declined in the game rules, 9 of them with
  the fact in the passages shown.
- **Traps.** A note about the right topic that lacks the asked detail often still
  gets an answer: with the model 7 of 16 in the game rules and 14 of 18 in the
  programming course. The label is mostly medium. The assistant has to read the
  passage.
- **Two versions of a note** are compared only with the local model.
- **Source code and long documentation.** On the FreshStack sets the right
  passage is in the first five for only a fifth to a third of the questions.
- **Other languages.** Both models are English.
- **bm25 backend.** Ranking there is unchanged, and the gain is smaller.
- **Who wrote the questions.** Most were written by a language model from the
  notes and checked by a second one, not asked by people. The FreshStack
  questions are the exception.
