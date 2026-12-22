# Retrieval quality

How GKE decides whether your notes answer a question, how well that works on
real text, and where it still fails. Measured on 21 December 2026.

## What it is measured on

| Material                                                                     | Questions | Used for                                                |
| ---------------------------------------------------------------------------- | --------: | ------------------------------------------------------- |
| [Golden sets](../tools/grounding/eval/golden/README.md) (in this repository) |       338 | tuning, and floors in the tests                         |
| Obsidian Help, Kubernetes docs, Godot                                        |       294 | tuning                                                  |
| KaaS and Obsidian Hub vaults, LangChain                                      |       382 | not used to choose a rule, but seen by earlier versions |
| YOLO, Laravel                                                                |       241 | the same                                                |

Godot, LangChain, YOLO and Laravel are FreshStack sets: real Stack Overflow
questions over documentation and source code. The vault questions were written
by a language model from the notes and checked by a second one. The larger
corpora are downloaded, not committed; see
[the evaluation scripts](../scripts/eval-corpora/README.md).

"Answered right" means that a right note is among the citations of an answer.
It does not check the wording of the answer.

## When GKE answers and when it declines

A strict question is answered only when one note covers enough of it. Coverage
counts the asked words found in the best passage or in its note's title, and
weights each by how rare it is in your notes: matching "the invoice" is weak
evidence when every note mentions invoices, matching "CCI-CHNG" is strong. Below
0.45 GKE declines.

A question of one or two words matches by chance: "When is my flight?" finds any
note about flights. It is answered only when the note's title has one of the
words, or when it asks what something is ("What is singleflight?") and the
passage has every word.

A high confidence label needs at least 80% of the question's words in the passage
itself, and for a short question all of them in the title. A refusal is never
labelled high.

A refusal is not an empty result. It lists the six closest notes and asks the
assistant to read them before it says that the notes do not cover the question.

Default backend (sqlite), all 1,255 questions, 1,003 of them answerable:

| Outcome                      | Before | Now |
| ---------------------------- | -----: | --: |
| Right note in the first five |    495 | 497 |
| Answered right               |    446 | 401 |
| Answered wrong               |    527 | 281 |
| Wrong with high confidence   |    527 |  39 |
| Answerable, but declined     |    158 | 397 |

GKE is more careful, and that has a price: it now declines 40% of the
answerable questions, before it was 16%. For 25% of them the right note is
among the first five results; for the rest, search had not found it. Most of
what used to be labelled high is now medium. **Treat medium as "read the cited
note first", not as an answer.**

### Checked from outside

A separate reviewer wrote 132 questions over two public vaults that had not been
used here (a personal garden with 809 notes and a handbook with 489 pages) before
running any search:

| 98 answerable, 34 not      | Before | Now |
| -------------------------- | -----: | --: |
| Answered right             |     80 |  63 |
| Answered wrong             |     36 |  23 |
| Wrong with high confidence |     36 |   3 |

The first of the two led to changes in the rule, so only the second is a fair
test: right 42 to 35, wrong 16 to 14, wrong with high confidence 16 to 1. The
right note reached the assistant as often as before, in an answer or in the list.

## Search by meaning (optional)

Search by words misses a note that says the same thing in other words. With
`GKE_SEMANTIC=1`, GKE also compares meaning, using a small model that runs on
your machine.

```sh
npm install --no-save @huggingface/transformers@4   # about 460 MB, optional
npm run semantic -- build --repo-root /path/to/notes # downloads the 34 MB model once
```

Run both in the GKE checkout. A later `npm install` there removes the optional
package again; repeat the first line after an update.

Then set `GKE_SEMANTIC=1` in the MCP server's `env`. `gke semantic status` shows
how much is ready. Later builds embed only changed passages. Each search after an edit
also embeds up to 24 new passages, so a changed note is found at once; after a
large import, run the build again.

- Notes and questions stay on the machine. The one download is the model
  ([bge-small-en-v1.5](https://huggingface.co/BAAI/bge-small-en-v1.5), MIT).
- A build runs at about 30 to 40 passages a second on a laptop: seconds for a
  hundred notes, around ten minutes for 20,000 passages. A search then takes
  about 5 to 30 ms longer for a few thousand passages and about 0.15 s longer for
  60,000, where the first search after an edit takes about 0.7 s. Loading the
  model once takes about 0.4 s. Vectors need 1.5 KB of memory a passage.
- If the package, the model or vectors are missing, search works by words and
  the reason is logged once. A damaged vector file is made again.
- It works with the sqlite backend only, and not in a read-only workspace, where
  GKE writes no files.

It finds more notes. It does not make GKE answer more questions, see below.
Questions with the right note in the first five results:

| Set                 |   By words | With meaning |
| ------------------- | ---------: | -----------: |
| Workshop (golden)   | 187 of 199 |   191 of 199 |
| Kubernetes (golden) |   30 of 41 |     37 of 41 |
| Obsidian Help       |   35 of 60 |     43 of 60 |
| Kubernetes docs     |   37 of 59 |     43 of 59 |
| KaaS                |   37 of 59 |     41 of 59 |
| Obsidian Hub        |   40 of 42 |     41 of 42 |

Over these six sets, answered right goes from 313 to 319: the notes it adds mostly
appear in the list, for the assistant to read. The source-code sets are not
included: a build over 214,000 passages takes more than an hour.

### Meaning finds, words decide

The two best notes by words keep their places, the three closest in meaning
come next. Whether GKE answers, and how confident it is, still depends on the
words alone. That is deliberate: similarity does not separate "this note answers
the question" from "this note is about the same topic". Trap questions, which
no note answers, scored closer to a note (median 0.75) than correct matches in other
words did (0.62).

What was tried and left out:

- **A reranking model.** It added about a second to each question and moved
  the right note out of first place in 13 of 177 workshop questions. It found
  two more notes there and one fewer in the Kubernetes set.
- **Answering when words and meaning agree on a note.** It helped in the
  workshop vault (18 of 24 extra answers right) and failed on documentation
  (2 of 18 right).
- **Multilingual models.** About four times the download, with mixed results:
  the better one found 9 of 10 notes across languages instead of 6, and fewer
  notes in the workshop vault overall. Worth another look for mixed vaults.

## Known limits

- **Traps.** A note about the right topic that lacks the asked detail often
  still gets an answer: in the workshop set 12 of 17, and 9 before this change.
  Two of the 12 are still marked high, where all 9 were. The assistant has to
  read the cited note.
- **Source code and long documentation.** On the FreshStack sets the right
  passage is in the first five for only 18 to 28% of questions.
- **Other languages.** The model is English. A question in one language finds a
  note in another for 6 of 10 questions.
- **bm25 backend.** The same rule gives fewer wrong answers there, but the gain
  is smaller; on Obsidian Hub it costs more right answers than on sqlite.
- **Who wrote the questions.** Most vault questions were written by a language
  model from the notes and checked by a second one, not asked by people. The
  FreshStack questions are the exception.
