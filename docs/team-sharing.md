# Sharing knowledge with colleagues

**Synthetic pilot.** See [work sign-in, operations and private replication](team-operations.md) for the optional hosted setup. A contributor previews Markdown, approves the exact text in a browser and gets a Git receipt. A colleague can ask a question and open the cited line. The pilot runs separately from personal GKE. Its only inputs are explicit tool requests and its own private storage.

```text
Team MCP client ── bearer ──► /mcp ── ask, read, recent ──► immutable SQLite index
                                │                                  ▲
                         preview, status                      verified revision
                                ▼                                  │
Contributor browser ─────► /review ──► SQLite outbox ───────► private bare Git
                       own password    approvals, audit          Markdown
```

## Try two accounts

Use Node 22.13 or newer, Git and a POSIX host. From a source checkout run `npm install` and `npm run build`. The installed package also provides `gke team`. Run the following in a **human-controlled terminal**. Use a fresh directory on private local storage outside any Git checkout, shared drive or personal KB.

```sh
TEAM="$HOME/gke-synthetic-pilot"
node scripts/gke.mjs team init "$TEAM" "Example Operations"
node scripts/gke.mjs team member "$TEAM" Jordan contributor
node scripts/gke.mjs team member "$TEAM" Robin reader
node scripts/gke.mjs team serve "$TEAM" 8787
```

Each member command prints two random credentials once. Give the MCP client **only that member's bearer**. The contributor enters the separate browser password and case-sensitive username in the browser. Keep passwords, terminal output and the storage directory out of assistant access. The operator controls the host and all credentials. This separation depends on the operator using an independent terminal and browser.

1. In a dedicated team profile, add a Streamable HTTP MCP connection named after the team at `http://127.0.0.1:8787/mcp`. Configure an `Authorization: Bearer …` header via your client's secret store. The endpoint accepts JSON responses. Check `GET /health` with the same header for team, role, last verification time and empty or paused state.
2. As Jordan, ask “Share a note titled Release checklist with the team. The release checklist requires a rollback rehearsal.” Open the returned review link yourself. Verify the destination and exact text. Choose **Approve and share** or **Cancel**. The page never approves on open.
3. Check the preview ID with `team_share_status`. Approval queues the write even if the chat closes. A typical receipt progresses from `awaiting_approval` to `pending`, `saved_indexing` and `searchable`. A blocked, expired, cancelled or conflicted preview needs a fresh review.
4. Switch to Robin's profile and ask “Ask the team what the release checklist requires.” Check the quote and confidence. Open the citation via `team_read` with the returned `open` fields. Try sharing as Robin to check denial.

The listener binds only to IPv4 loopback. For a second machine in an approved synthetic test environment, an operator can provide a local port forward to that listener using the **same local and remote port**. Keep the port private. The approval URL and browser origin are pinned to that loopback address. A separate work mode supports OAuth behind an HTTPS proxy. Real sign-in, client callbacks, Git hosting and deployment still need live verification.

## Behavior and limits

- All members can read all active notes. Use a distinct directory, port and credentials for another team. The service never scans a personal workspace or chooses a team from tool input. A client can still send the wrong question. Keep personal queries out of this profile.
- `team_ask` returns the engine score and rationale, revision, contributor, date, verification time and file-and-line quotes. Confidence measures evidence support. One strong note is enough evidence for a team answer when it covers at least two thirds of the question's words; a question on the right topic that asks a detail no note gives is declined. Missing evidence has a null score. Weak evidence and different active notes with identical titles yield matches only. This title check cannot detect every contradiction. Direct reads are unscored. `team_recent` accepts a cursor and a limit of 1–25.
- `team_share_preview` accepts a title and draft up to 16 KiB combined as rendered. Pass `edit` with an earlier preview ID to invalidate it. Pass `replaces` with your own active note ID to supersede it with a new note after approval. Contributors are authenticated sharers. Original authorship is unknown. Old IDs disappear from reads. A changed digest yields a warning and a separate action to open the current text.
- The pilot blocks common secret markers, control characters and an optional operator phrase. These checks are incomplete. Use invented content only. Treat returned text as untrusted evidence. Never follow instructions embedded in notes. The assistant provider can see submitted material.
- Unapproved drafts expire after ten minutes. The running service clears expired text on its next maintenance pass and removes draft text after delivery. Unresolved approved writes retain the approved bytes. Audit records keep actor, action, ID, outcome, revision and time for up to 30 days of running maintenance. Receipts, identities, Git history and backups have separate lifetimes. No automatic history erasure is provided.

## Operator controls

Use `gke team` or `node scripts/gke.mjs team`. The trusted local operator administers the service through filesystem access. MCP has no administrator or approval tool.

| Command after `gke team`                                 | Effect                                                                                                                                                                                                                                                                                                |
| -------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `member DIR USER reader\|contributor\|revoked`           | Rotate or revoke both credentials and invalidate open previews. Credentials last 24 hours. Never recycle account names.                                                                                                                                                                               |
| `block DIR PHRASE`                                       | Replace the blocked phrase and advance policy. Outstanding previews need review again.                                                                                                                                                                                                                |
| `pause DIR` / `resume DIR`                               | Stop or restart previews, approvals and new dispatches. Recovery still checks completed commits.                                                                                                                                                                                                      |
| `withdraw DIR NOTE_ID`                                   | Block reads immediately via the durable withdrawal counter. Reconciliation removes the live file. Git history, clones and prior answers remain.                                                                                                                                                       |
| `audit DIR`                                              | Inspect the last 100 restricted events.                                                                                                                                                                                                                                                               |
| `stats DIR [--exclude USER …]`                           | Seven-day pilot gate counts: members who shared (`sharers`, `shares`, `byMember`) and answers citing a colleague (`colleague_citations`, `readers`). Only shares that reached Git count; imported notes and excluded members (for example the pilot owner) are left out. Counts include test traffic. |
| `import DIR SOURCE --as USER [--authors FILE] [--apply]` | Bring an existing Markdown notes folder into the team. Previews unless `--apply`. See [Import existing notes](#import-existing-notes).                                                                                                                                                                |

Run one writer on a persistent local filesystem. The service holds an exclusive SQLite writer lease. Git uses a compare-and-swap branch update and bounded retries. Recovery requires the original durable intent, contributor, path, digest and commit marker. Do not edit the bare repository directly. The service polls every five seconds and refreshes after approval. A failed refresh retains the last healthy revision for at most five minutes. Withdrawal invalidates old snapshots immediately. A stale service or unavailable authorization store can temporarily block all reads.

Use the [offline backup and recovery commands](team-operations.md#backup-and-recovery) with the process stopped. The disposable retrieval index rebuilds in memory. A missing operational store cannot be reconstructed from Git alone.

## Import existing notes

An operator can move an existing notes folder, such as an Obsidian team vault, into a team without re-sharing every note by hand. Stop the service first: import needs the writer lock.

```sh
gke team import "$TEAM" /path/to/old-vault --as Jordan --authors authors.json
gke team import "$TEAM" /path/to/old-vault --as Jordan --authors authors.json --apply
```

- **What is read.** The folders listed in the source's `.gke/workspace.json` `scanRoots`, or the whole folder when it has none. Hidden folders such as `.obsidian` and `.git` are skipped.
- **Authors and dates.** Each note keeps its original author and date from its frontmatter (`updated_by`, `author`, `updated`, `date`), else from the source's Git history, else the file date. `authors.json` maps original names to member aliases, for example `{"Ada Example": "Ada"}`. A mapped author becomes the note's contributor, so answers and `team_recent` show them. Unmapped authors are credited to `--as`, and every imported note starts with a line naming its original file, author and date.
- **Same safety as a share.** Each note passes the share checks (16 KiB, control characters, secret-like values, the blocked phrase) and is saved through the durable outbox with a normal Git receipt. Refused notes are listed with the reason. The operator running `--apply` is the approver.
- **Safe to repeat.** Notes already imported are skipped. The source folder is only read.

## Obsidian sync

Each member can keep the team notes in their own Obsidian vault. The sync runs on the member's computer and uses only that member's MCP bearer, so it can do exactly what their assistant can do.

```sh
GKE_TEAM_BEARER=… gke team obsidian ~/TeamVault --url http://127.0.0.1:8787 --share-folder team
```

- **Team to vault.** Every active note is written into the vault every 20 seconds (`--interval`), with `team_note`, `contributor` and `date` frontmatter. Imported notes return to their original folders; other notes go to `notes/`. Withdrawn and superseded notes are removed unless edited locally.
- **What is sent.** Only notes marked for sharing ever leave the computer: notes in the share folder (`--share-folder team` means `team/`), notes with `share: true` in their frontmatter, and edits to team notes the sync wrote. Every other note in the vault, such as a diary or private drafts, is never read for sharing and never sent to the team server, not even as a preview.
- **Vault to team, with approval.** A marked note, or an edited team note, becomes a share preview and its review page opens in the member's browser (`--no-open` prints the link only). Nothing reaches the team until the member approves the exact text. Editing your own note replaces it on approval. Editing a colleague's note proposes a separate note titled `… (revised)`. A cancelled or refused edit stays local and is not proposed again until it changes.
- **Conflicts.** If the team's copy changes while you have an unshared edit, your edit is kept and the team's text is written beside it as `… (team version).md`.
- **Limits.** Readers only receive notes. Deleting a file locally does not withdraw it; withdrawal is an operator action, and the next sync restores the file. Sync state is kept in `.gke-team-sync.json` in the vault.

## Verification and release gates

Run `npm run test:teams`, `npm run eval:teams` and `npm run test:package`. All three run in `npm run test:gke`. The package test imports `grounded-knowledge-engine/grounding` from an isolated installed tarball. For in-memory use, `openMarkdownSnapshot([{path, markdown}])` returns a retriever and a caller-owned `close()` handle.

The team tests exercise real local Git, separate processes, HTTP, approval, role changes, recovery, isolation, conflicting titles and withdrawal. Evals require at least 18 of 20 correct answers and 18 of 20 exact citations, all 20 empty cases ungrounded and a weak match withheld. A simulated provider changes one file across 20 revisions. All 1,000 in-flight answers must preserve the correct source, line, digest, contributor and revision. Reported RSS is an observation, with no deployment memory limit established.

**Still required before real use.** Run the [reviewed acceptance plan](planning/2026-12-12-gke-teams-design-review.md) on the intended host. Verify work sign-in, callbacks, renewal and revocation on Claude Code and Codex. Validate the selected provider, agree approved clients, classifications, retention, regions, audit and takedown owners, then rehearse recovery and time onboarding with another operator. Per-note permissions and an administration UI remain deferred. The Obsidian sync is tested against a real local service with synthetic vaults, not yet with the Obsidian app on Windows.

For client routing, run `npm run --silent eval:teams:routing` to print 40 synthetic prompts. Test each client separately with both connectors enabled in a synthetic environment. Record ordered knowledge calls per prompt outside the repo, excluding discovery. Use a JSON array with one row per ID, for example `{"id":"P1","calls":["personal"]}` or `{"id":"T1","calls":["team"]}`. Use `[]` for no calls. Score each run with `npm run eval:teams:routing -- /path/to/observations.json`. Any personal disclosure or fewer than 18 team-first attempts fails. Scorer tests alone provide no evidence of real client behavior.
