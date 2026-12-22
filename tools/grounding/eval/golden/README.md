# Golden question sets

Two question sets that run without a download, so every change is measured on
the same realistic material. `npm run eval:golden` runs both and fails when a
score falls below its floor.

| Set               | Notes                                          | Questions |
| ----------------- | ---------------------------------------------- | --------- |
| `workshop.json`   | `workshop-vault/`: 130 notes, written for this | 257       |
| `kubernetes.json` | `kubernetes-docs/`: 179 documentation pages    | 81        |

## Workshop vault

An invented cooperative bike workshop, its booking app, and its coordinator's
home and study notes. People, firms and places are fictional. The notes contain,
on purpose, what makes a real vault hard to search:

- notes in trade jargon that never use the everyday word
- superseded notes next to the current one
- look-alikes that share their vocabulary and differ in one fact
- notes that say a decision is still open
- long meeting notes that touch many topics
- Spanish and German notes, code identifiers, error codes

| Category                      | What it checks                                                     |
| ----------------------------- | ------------------------------------------------------------------ |
| `exact`, `identifier`         | the question uses the note's own terms                             |
| `paraphrase`                  | the same thing in everyday words                                   |
| `lookalike`, `current`        | the one right note among near-copies, the current one over the old |
| `multi-note`                  | the answer needs two notes                                         |
| `cross-language`              | question and note are in different languages                       |
| `undecided`                   | the note says the detail is open; citing it is the right answer    |
| `trap`                        | a note is about the topic but does not hold the detail: decline    |
| `short`, `short-unanswerable` | one to three words, where a chance match is easy                   |
| `unanswerable`                | nothing in the vault covers it: decline                            |

Vault and questions were written for this test by a language model. One reading
is not a ground truth, so a second model labelled each question again without
seeing the first label.
Questions where the two disagreed on substance were dropped; where they named
different notes that both hold the answer, both count. The `trap` questions were
written afterwards and checked by searching all notes for the missing detail.

The short questions were added after an outside review found that every other
question had five words or more. They were labelled once and checked by search.

This set is easier than most real vaults: its everyday-word questions still
share vocabulary with the notes. A quarter of the traps declined is enough for
the floor, because telling a trap apart needs reading, which search cannot do.

## Kubernetes documentation

A subset of the English documentation from
[kubernetes/website](https://github.com/kubernetes/website/tree/main/content/en/docs),
© The Kubernetes Authors, licensed under
[CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). The pages are
unchanged; only a selection is included. Its `paraphrase` questions avoid the
page's words on purpose and are much harder than what people usually ask.

## Changing a set

Add a question when a real one fails. Do not change a label to make a score
pass: if a label is wrong, say why in the commit. After an intended change of
the scores, raise the floors in the file to the new level.
