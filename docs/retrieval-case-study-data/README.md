# Data of the retrieval case study

The questions and the results per question of the six blind tests in the
[retrieval case study](../retrieval-case-study.md). `python3 -I check.py`
compares the checksums and recomputes the counts.

| Round | Vault (commit)                                                                                 | Used                             | Notes | License of the vault                      |
| ----- | ---------------------------------------------------------------------------------------------- | -------------------------------- | ----: | ----------------------------------------- |
| 1     | [jackyzha0/jackyzha0.github.io](https://github.com/jackyzha0/jackyzha0.github.io) (`11061c67`) | `content/`                       |   809 | MIT                                       |
| 2     | [the-turing-way/the-turing-way](https://github.com/the-turing-way/the-turing-way) (`abfcc286`) | `book/website/`                  |   489 | CC BY 4.0                                 |
| 3     | [lyz-code/blue-book](https://github.com/lyz-code/blue-book) (`e494de6c`)                       | without `newsletter/`            |   636 | CC0 1.0                                   |
| 4     | [sourcegraph/handbook](https://github.com/sourcegraph/handbook) (`5752928b`)                   | without engineering and security |   581 | Apache 2.0                                |
| 5     | [TheOdinProject/curriculum](https://github.com/TheOdinProject/curriculum) (`9e279dda`)         | without `archive/`               |   321 | CC BY-NC-SA 4.0                           |
| 6     | [OldManUmby/DND.SRD.Wiki](https://github.com/OldManUmby/DND.SRD.Wiki) (`cecde944`)             | all                              | 1,021 | CC BY 4.0 (SRD 5.1, Wizards of the Coast) |

The vaults are not included, and neither are GKE's replies, since they quote the
vaults. A result says whether the reply held the fact.

- `questions.json`: the file as it was before the first search. `expectedPathPatterns`
  are the notes that hold the answer, empty for a question without one. `fact` is a
  regular expression for the fact.
  In round 2 the text of one question and the name of one note are withheld: they hold a
  word that this repository's text scan blocks. So that file no longer has its first
  checksum (`d92590b8…`). The counts are not affected. Round 1 had no checksum.
- `corrections.json`: what was corrected after the first run, for every version
  alike. In round 4 the facts were written after the first run, for 36 questions
  with a clear one.
- `results.json`: for each version whether it answered, with which label, which
  notes it cited and found, and `factInReply`. "After the fixes" are runs of the
  final version on a vault that was no longer unseen.

| Version in `results.json`   | Engine                                                                                             |
| --------------------------- | -------------------------------------------------------------------------------------------------- |
| `released`                  | 0.2.4, with a fix for a crash                                                                      |
| `released, whole passages`  | the same search, with the full text of its first three hits                                        |
| `words`, `meaning`, `judge` | the state of the branch in that round: by words, with search by meaning, with the model that reads |
