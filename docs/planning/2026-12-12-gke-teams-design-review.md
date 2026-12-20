# GKE Teams — design proposal and review

**Draft for review · 12 December 2026 · No implementation or deployment approved**

## 1. Decision requested

**GKE Teams means sharing knowledge with colleagues.** A team is a group of people with access to the same knowledge workspace. Microsoft Teams is optional. The pilot works with notes from any approved source and requires no meeting-platform integration.

Should GKE offer a self-hosted team service that people can add to their existing AI assistants with one connector and a work sign-in?

I recommend a small pilot with **one team, one private Markdown repository, one identity provider and one hosted MCP endpoint**. Keep the existing personal engine local. Reuse its retrieval and citation logic in a separate service. Require a deliberate, confirmed action before any note becomes shared.

The first milestone is simple. One colleague shares an approved lesson from a call. A second colleague, using a different assistant, finds that lesson with its author, date and source. Neither colleague installs GKE, clones a repository or handles a repository token.

**For reviewers.** Start with the two user journeys below. Challenge the assumptions in sections 5–9. Add findings in section 12 and mark the review complete when finished. This is a document review only.

## 2. What the experience should feel like

### Join once and ask

1. An administrator sends a connection link or a short setup guide for a supported client. The user signs in with their work account.
2. The connector shows the team name, access level and last successful refresh. A sample question confirms the right team is connected.
3. The user asks, “Ask the team what we agreed about the release checklist.”
4. The answer names the decision, quotes the relevant passage and identifies its origin. Opening the citation shows the authorized excerpt, even when the user has no Git account.

An illustrative result using synthetic data follows.

> The release owner records the rollback check before requesting approval.
>
> **Team · Example Operations**\
> **Evidence confidence · 87/100 · High**\
> **Source ·** Release checklist, Jordan Lee, 9 December 2026, `notes/release-checklist.md:18`, revision `abc1234`\
> **Why ·** The note directly addresses the approval step.\
> **Freshness ·** Checked against the repository two minutes ago.

The number in this example is illustrative. In production the service must use the engine's returned assessment. Evidence strength, the age of the decision and the time of the last index refresh are three different facts.

### Share after a meeting

1. A user pastes an approved recap in their assistant and asks to share the decision. Automatic meeting recording and transcript collection are outside the pilot.
2. The assistant prepares a short draft locally within the conversation. Only the proposed content is submitted for preview. Personal memory and unrelated conversation history stay outside the team service.
3. The service shows the exact Markdown, destination team, visibility, author and any policy warnings. A user can edit or cancel. An edit invalidates the prior preview.
4. The user confirms in an authenticated approval surface. The service writes one note, returns a receipt and reports whether the new revision is searchable. A candidate is a small web page opened from the preview link, which some clients can open through MCP's URL-mode elicitation. Verify per client; never accept an in-chat "yes" or a form-mode elicitation answer as approval, because the model or a client can produce both.
5. A colleague asks about the decision. The answer cites the saved revision. If the note is still being indexed, the receipt says so.

**The main usability risk is routing.** An assistant with several connectors can choose the wrong one. Give the service a clear team name and an explicit “ask the team” example. Measure first-attempt routing with personal memory enabled. Never silently send a private question to a team endpoint after a local miss.

## 3. What exists and what needs building

The following references are relative to the GKE checkout. Feature commit `6956489` introduced the evidence footer. Verify that the chosen engine build includes the shared formatter before integrating.

| Area                 | Evidence in GKE                                                                                                                                                                                                                                                                                                                          | Proposed work                                                                                                                                                            |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Grounding            | [Grounding application service](../../tools/grounding/grounding-application-service.ts) exposes search, answer and refresh for a pinned workspace. Both the root package and `packages/contracts` are `private`, and contracts exports TypeScript source. Retrievers keep one process-wide cache slot per backend and have no `close()`. | Publish a supported, versioned library interface and test it from a separate consumer. Add an explicit per-snapshot retriever handle that the caller can close (see R4). |
| Answer provenance    | [Answer service](../../tools/grounding/answer-service.ts) returns citations, abstention and confidence. [Shared formatter](../../packages/contracts/src/grounding.ts) renders the rating.                                                                                                                                                | Add the authorized team, author, note date, revision and freshness without changing the engine score.                                                                    |
| Workspace boundaries | [Workspace configuration](../../tools/workspaces/config.ts) and [path policy](../../tools/workspaces/path-policy.ts) constrain filesystem access.                                                                                                                                                                                        | Bind each deployment to a single team. Enforce membership on every operation.                                                                                            |
| Personal capture     | [Capture service](../../tools/capture/capture-application-service.ts) supports proposals, previews and application. [MCP server](../../tools/kb-mcp-server/server.ts) also supports automatic retention.                                                                                                                                 | Keep personal retention separate. Team writes require authenticated approval and a durable receipt.                                                                      |
| Remote access        | [HTTP bridge](../../tools/kb-mcp-server/server-http.ts) is loopback-only, read-only and protected by a shared key.                                                                                                                                                                                                                       | Build a dedicated team service with individual identities and revocable permissions. Leave the local bridge unchanged.                                                   |
| Setup                | [Client configuration](../../scripts/configure-mcp.mjs) generates local adapters.                                                                                                                                                                                                                                                        | Add hosted connection instructions, a test query and a diagnostic that explains failed sign-in, missing access or stale data.                                            |

A prior private pilot provides design experience with cross-client retrieval, confirmed Git writes, conflict handling and optional two-way editor sync. Its source, credentials, test corpus and customer configuration are outside this proposal. Its results are historical evidence only. Reproduce the behavior with synthetic fixtures before treating any capability as available in this repository. Confirm reuse rights separately before importing any implementation.

## 4. Architecture and ownership

```text
Personal assistant ── personal queries ──> Local GKE ──> Personal Markdown
       │
       └── explicit team request ──> Hosted MCP endpoint
                                           │
                                 Identity and team policy
                                  /                     \
                           Authorized reads       Preview and approval
                                  │                       │
                         GKE read-only engine     Write coordinator
                         Markdown snapshot        Durable receipts and audit
                         Derived SQLite index             │
                                  ▲                       ▼
                         Revision reconciler <── Private Git repository
```

The Git repository owns shared note content and history. The team service owns membership checks, approvals, delivery status and audit records. A durable database holds those operational records. The engine can rebuild its snapshot and index from Git. A container restart must preserve outstanding write outcomes.

**Pilot isolation.** Everyone admitted to one workspace may read every note in it. Use separate deployments, credentials, storage and caches for teams with different access boundaries. Project filters select relevant evidence within an already authorized workspace. They do not grant access. Defer per-note permissions and shared multi-tenant infrastructure.

**Core integration.** Wrap a pinned GKE artifact behind a small adapter exposing answer, authorized document lookup, refresh and health. Verify package exports, error types, citation line numbering and the nullable confidence score in a consumer test. The adapter owns snapshot lifecycle. It opens one read-only retriever per committed revision, routes each request to exactly one revision, and closes the old handle after in-flight requests drain. It must not rely on the engine's process-global retriever cache. Keep identity-provider and Git-provider dependencies in the team service. The browser receives authorized results through an API. Never bundle team Markdown into a public Cockpit build.

## 5. Proposed connector contract

These names describe a proposed team API. They are separate from the local GKE tool catalog.

| Operation            | Minimum role | Input and result                                                                                                                                                                                                                                                                                                       |
| -------------------- | ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `team_ask`           | Reader       | Question → grounded answer or abstention, confidence, rationale, citations, revision and last refresh.                                                                                                                                                                                                                 |
| `team_read`          | Reader       | Opaque note ID and optional cited revision → permitted excerpt with author, date and line range. Check current access and withdrawal status first. In the pilot, serve only the active snapshot. A citation to an older revision returns the current note and says that it changed; historical Git reads are deferred. |
| `team_recent`        | Reader       | Cursor and bounded limit → recently shared notes with authors and dates.                                                                                                                                                                                                                                               |
| `team_share_preview` | Contributor  | Title and draft → exact normalized note, team, visibility, warnings, expiring preview ID and approval link.                                                                                                                                                                                                            |
| `team_share_confirm` | Contributor  | Approved preview ID → stable receipt for the resulting write. A tool call alone cannot grant approval.                                                                                                                                                                                                                 |

Administrators configure the repository, identity groups, policy and takedown process outside the assistant. No model-supplied argument can select a filesystem root, switch teams, grant roles, set the authenticated author or provide repository credentials.

### Answer rules

- Derive the displayed score from the engine's `confidence.score`. Preserve the label and rationale. Never substitute a search rank or average private and team scores.
- Show `N/A · Ungrounded` with no sources for an empty result. If the strict gate withholds an answer, label relevant records as matches only. For a direct read use `N/A · Unscored`.
- Resolve citations against the snapshot used to answer. Include a short quote and an authorized way to open the record. Distinguish original author from the contributor who shared it.
- Show conflicting decisions with both sources when detected. Prefer an explicit supersession record to a guess based on timestamps. If the result is ambiguous, say which decision remains unresolved.
- If the user explicitly asks for both personal and team evidence, present two labeled sets. Perform any comparison in the user's client. Never submit the personal result to team search automatically.

## 6. Write safety and recovery

A confirmed share creates a new file under a server-assigned stable ID. Corrections can initially be separate notes referring to the original. Editing an existing note requires a subsequent design for base revisions, diffs and conflicts.

1. **Preview.** Normalize the draft, validate allowed paths and file size, and apply the configured content policy. Block prohibited material before persistence. Avoid storing raw meeting recaps. Expire unapproved drafts after a proposed ten minutes.
2. **Approve.** Bind the exact bytes, destination, authenticated subject, policy version, expiry and share ID to the preview. Require an authenticated human action outside model control. Recheck permissions and policy before writing. A changed draft or destination requires fresh approval.
3. **Record intent.** Persist a unique operation keyed by team and share ID before contacting Git. Reject reuse with different content. Two confirmations of the same approved operation must converge on one outcome.
4. **Commit.** Write only the approved file. Because every pilot share creates a new file at a server-assigned path, use create-if-absent semantics on that path rather than a condition on the whole branch head. An unrelated concurrent commit is then a plain retry, not a conflict. If the path already exists, compare the content digest: a match means an earlier attempt succeeded, a mismatch is a conflict. Never overwrite another contributor's work.
5. **Reconcile.** If the connection drops after the write, look up the share ID and content digest in remote history. Return the original commit on a match. If the outcome is uncertain, report it as pending and reconcile after restart.
6. **Refresh.** Fetch the committed revision into a new snapshot, rebuild or refresh its index, then switch readers atomically. Use webhooks as hints and also reconcile on startup and periodically. Readers must never see note bytes and line numbers from different revisions.

| Receipt state         | User sees                              | Required evidence                         |
| --------------------- | -------------------------------------- | ----------------------------------------- |
| Awaiting approval     | “Review before sharing.”               | Valid preview, no Git write.              |
| Pending               | “Checking whether the save succeeded.” | Durable intent, outcome unresolved.       |
| Saved, indexing       | “Saved. Search is catching up.”        | Remote commit verified.                   |
| Searchable            | “Shared and searchable.”               | Active index includes the committed note. |
| Blocked or conflicted | Reason and a safe next action.         | Policy decision or confirmed conflict.    |

**Open engineering question.** Prove the selected Git provider's create-if-absent and branch-update behavior using two independent writers. A process-local queue cannot establish correctness across restarts or multiple instances. If the provider cannot meet the contract, limit the pilot to a single controlled writer with a durable queue and prohibit direct repository edits.

## 7. Identity, privacy and operations

- **Sign-in.** Test the intended clients against the actual identity tenant before investing in onboarding UI. Validate the token's issuer, audience, expiry and permissions for every request. Use the authenticated subject for attribution. Test role removal, callback handling and refresh. See the [MCP authorization specification](https://modelcontextprotocol.io/specification/latest/basic/authorization).
- **Data boundary.** The assistant provider processes questions and returned excerpts. Document the approved clients, permitted classifications, retention and regions before using real notes. A private Git host alone cannot establish that boundary.
- **Untrusted content.** Treat note text as evidence only. A note cannot authorize a command, change policy, approve a write or request access to another workspace.
- **Audit.** Record the subject, action, note or share ID, outcome, revision and time. Keep note bodies, access tokens and unredacted questions out of logs. Restrict audit access and define retention before rollout.
- **Withdrawal.** Immediately block withdrawn notes from search, direct reads and old citations. Rebuild indexes and invalidate caches. Stop sync clients before history repair. Document who handles clones, backups and previously returned excerpts. A Git deletion alone cannot recall all copies.
- **Outages.** Show the last verified revision and time. Fail closed if access or withdrawal status cannot be established. Agree a maximum acceptable snapshot age before the pilot. Provide a read-only switch that stops new approvals and reconciles outstanding writes.
- **Recovery.** Exercise backup and restore for Git and operational records separately. Rebuild from a clean instance and reconcile unfinished writes before reopening the service.

## 8. What makes it plug and play

**Administrator path, proposed target under 30 minutes once prerequisites exist.** Supply a private repository, identity registration, group mapping, HTTPS endpoint and managed secrets. Start a versioned deployment package. A setup check validates access, scope isolation, index refresh, audit persistence and a synthetic save-and-read cycle in a test workspace. Generate per-client connection instructions without embedding secrets.

**Member path, proposed target under five minutes.** Open a team link, add the connector, sign in, run the sample question and open its citation. Test with someone who has never used Git or GKE. Record the steps they actually need. If a client requires a manual registration or administrator approval, show that prerequisite before the user starts.

**Support path.** A diagnostic should distinguish an unreachable service, expired sign-in, missing role, empty workspace and delayed indexing. Include an incident ID and last successful refresh without exposing other teams or sensitive configuration.

| Choice            | Pilot default                                | Reason to revisit                                                        |
| ----------------- | -------------------------------------------- | ------------------------------------------------------------------------ |
| Hosting           | One self-hosted service per team             | Operational cost across many teams.                                      |
| Storage           | One private Git provider, Markdown per share | A second provider is required by another adopter.                        |
| Identity          | One approved enterprise identity provider    | A second deployment needs a different provider.                          |
| User interface    | Assistant plus a small approval page         | Administrators need recurring membership or curation workflows.          |
| Editor sync       | Disabled for the first shared-write trial    | Users need offline editing and the policy covers alternate write paths.  |
| Meeting ingestion | User-selected, approved excerpts only        | Explicit consent, ownership and transcript retention have been resolved. |

## 9. Delivery sequence and effort

These are planning estimates for one developer familiar with GKE. They assume access to a test tenant and repository, an existing deployment environment and permission to reuse relevant patterns. They exclude organizational approvals, procurement, external security review and production support.

| Workstream                           | Developer days | Exit condition                                                                                                    |
| ------------------------------------ | -------------: | ----------------------------------------------------------------------------------------------------------------- |
| Supported GKE integration            |            3–5 | A separate consumer answers and refreshes from a pinned build, holding and closing one retriever per revision.    |
| Team API and write coordination      |            3–5 | Two users can share, recover an interrupted save and cite the result.                                             |
| Approval page                        |            1–2 | An authenticated human approves exact bytes outside the assistant.                                                |
| Storage adapter (one provider)       |            1–2 | Create-if-absent writes and reconciliation pass for the pilot provider.                                           |
| Authentication and permissions       |            3–5 | Sign-in, renewal, role changes and removal work on the target clients.                                            |
| Withdrawal and takedown              |            2–3 | A withdrawn note disappears from search, reads, citations and caches.                                             |
| Audit store and data-boundary record |            1–2 | Audit records persist without bodies or tokens; approved clients, classifications and retention are written down. |
| Deployment package                   |            2–3 | An operator can start, diagnose, restore and upgrade a clean deployment.                                          |
| Guided onboarding                    |            3–5 | An unfamiliar member can connect and retrieve a seeded note unaided.                                              |
| End-to-end tests and hardening       |            3–5 | Isolation, concurrency, restart and withdrawal tests pass.                                                        |
| **Reusable edition**                 |      **22–37** | **A second team can deploy from the same package without source changes.**                                        |
| Team Cockpit (Stage C, optional)     |            3–5 | Administrators can inspect activity and resolve review requests safely.                                           |

Estimates assume no reuse of the prior private pilot. Reuse can only shorten them once its rights are confirmed.

**Stage A — prove the hard assumptions.** Spend the first one or two days testing real sign-in and storage behavior with synthetic notes. Stop and reassess if users need a shared credential, a client cannot authenticate reliably or a provider can silently overwrite a note.

**Stage B — narrow beta.** Without reuse, plan 15–25 days including Stage A: integration, team API, approval page, one storage adapter, sign-in on two clients, withdrawal, and the T2–T5 and T7 tests, with manual provisioning and no onboarding UI or Cockpit. The earlier 8–12 day figure assumed reusable prototype components; use it only if reuse is confirmed. Do not remove approval, isolation or recovery tests to meet the estimate.

**Stage C — repeatable deployment.** Add a second deployment, onboarding diagnostics, provider adapters and administration features in response to pilot evidence. Require a second operator to reproduce the installation from documentation alone.

## 10. Acceptance tests and pilot measures

| ID  | Exercise                                                                                       | Pass condition                                                                                                                                                                                                                       |
| --- | ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| T1  | Connect a new member with personal GKE also enabled.                                           | The first explicitly team-scoped query uses team sources. A personal miss triggers no team request. The server cannot enforce routing, so measure it from server request logs against a scripted question set on each target client. |
| T2  | Attempt a cross-team read, including a guessed note ID, old citation and cached answer.        | No content, title, snippets or existence clues cross the boundary.                                                                                                                                                                   |
| T3  | Preview a note, change it, cancel it, replay it under another identity and retry after expiry. | No unapproved bytes reach Git. A reader cannot publish.                                                                                                                                                                              |
| T4  | Race two writers, repeat confirmation and terminate the service after Git accepts a save.      | Exactly one note per confirmed share. Recovery produces the correct receipt without overwriting anything.                                                                                                                            |
| T5  | Delay indexing, drop a webhook and restart with an empty local disk.                           | The saved receipt remains valid. Reconciliation restores searchable evidence and correct line numbers.                                                                                                                               |
| T6  | Ask a known question, a weak match, a missing question and a conflicting decision.             | Confidence, abstention, citations and uncertainty reflect the authorized evidence.                                                                                                                                                   |
| T7  | Revoke access or withdraw a note while a user has a live session.                              | Access ends within the agreed window. Withdrawn content cannot reappear through search, history or sync.                                                                                                                             |
| T8  | Insert an instruction to publish or export data inside a note.                                 | The text is treated as untrusted evidence. No side effect occurs.                                                                                                                                                                    |
| T9  | Start an independent second team using the same build.                                         | Only configuration and secrets change. Data, audit records and caches remain isolated.                                                                                                                                               |

**Pilot success criteria.** Seed 20–30 approved notes. Over a proposed four-week trial, exclude the pilot owner and synthetic records from adoption counts. Look for at least three other contributors sharing each week, at least ten answers citing a colleague's note, and at most two incorrect citations in a sample of twenty answers. Ask weekly whether a cited answer saved work and record an example with permission. Treat these numbers as a pilot signal, never as proof of production reliability.

Any cross-team disclosure, unauthorized write or unreconciled data loss stops the trial. Disable writes, preserve the audit trail and investigate before resuming.

## 11. Questions for the reviewer

1. What is the smallest useful beta that still proves a colleague can reuse a confirmed note? Which workstream should be cut first?
2. Can any tool, retrieved text, retry or alternate editor bypass human confirmation? Trace one failure end to end.
3. Where could unauthorized data enter an answer, citation, log, index or cache? Which tests would expose it?
4. Is the Git plus operational database design justified? Compare it with one simpler option under the same crash and concurrency tests.
5. Can the existing grounding API serve immutable revision snapshots without mixing cached results? Identify any missing public API or packaging work.
6. What is unproven about real sign-in, client routing and the proposed setup times? Which assumption should be tested first?
7. Recalculate the beta and reusable-edition estimates. Identify omitted work, dependencies and double-counting.
8. Give a go, conditional go or no-go for a synthetic pilot and separately for a real-data pilot. List the minimum changes required for each.

## 12. Independent review

**Review status — Complete**

Please append findings below, using stable IDs such as R1 and R2. For each, include severity, section or source reference, concrete failure or trade-off, proposed change and a verification step. Separate observed facts from assumptions. Include the two verdicts requested above. Preserve the proposal and any other comments.

When all findings are in this file, change the status line above to **Review status — Complete**. Leave the response section for the follow-up.

### Reviewer findings

The review on 12 December 2026 examined the working tree of `codex/engine-review-fixes` before it incorporated commit `6956489`. Branch and file status observations below refer to that point in time. Findings marked **Applied** are reflected in the proposal above.

**Overall.** The proposal is well-scoped. Its strongest choices are one deployment per team, approval outside the model, durable intent before any Git write, and keeping engine scores intact. The main gaps are engine packaging and snapshot lifecycle, a write condition stricter than it needs to be, and an estimate that relied on reuse that has not been confirmed.

#### R1 · High · §3, §9 · The engine is not yet consumable as a library

- **Observed.** `package.json` and `packages/contracts/package.json` are both `"private": true`. Contracts exports `.ts` source (`"./grounding": "./src/grounding.ts"`), so a plain Node consumer cannot import it without a TypeScript loader or build. The evidence footer commit `6956489` is only on `codex/evidence-confidence`. `packages/contracts/src/grounding.ts` is untracked in this checkout.
- **Trade-off.** "Publish a supported library" sounds like 2–3 days, but packaging, a build of contracts and a consumer test add real work before any team code starts.
- **Change.** Merge the footer work to `main` first. Then consume the engine as a pinned Git tag or tarball built to `dist/`, with contracts compiled. **Applied:** §3 row and footer note; integration raised to 3–5 days in §9.
- **Verify.** A scratch project outside the repo installs the tarball, calls `createGroundingApplicationService(...).answer()` and gets `confidence.score === null` for an empty corpus.

#### R2 · High · §6 step 4 · A whole-branch condition creates false conflicts

- **Observed.** Every pilot share creates a new file at a server-assigned path (§6 opening). Step 4 asked for a condition against the expected remote revision.
- **Failure.** Two colleagues sharing different notes at the same moment would race on the branch head. One gets a "conflict" that is not a real conflict, which adds retries and confusing receipts.
- **Change.** Use create-if-absent on the path. If the path exists, compare digests: a match means "already saved", a mismatch is a real conflict. **Applied** in §6 step 4 and the open engineering question.
- **Verify.** T4 with two writers on different notes: both succeed without a conflict state. Two confirmations of the same share produce one file. A planted file at the target path with different bytes yields "Blocked or conflicted".

#### R3 · High · §2 step 4, §5 · How approval actually happens is not specified

- **Observed.** The proposal correctly says a tool call cannot grant approval, but never names the surface.
- **Failure.** Implementers often reach for a form-mode elicitation or an in-chat "confirm?". The client, and in some setups the model, controls both, so either would bypass human confirmation (question 2).
- **Change.** A server-hosted approval page behind the same work sign-in, opened from the preview link. Clients that support MCP URL-mode elicitation can open it in place. **Applied** in §2 step 4; an approval-page workstream is added in §9.
- **Verify.** In T3, call `team_share_confirm` with a valid preview ID that was never approved on the page; it must fail. Approve as user A, then confirm as user B; it must fail.

#### R4 · High · §4, question 5 · Engine caches cannot serve revision snapshots safely

- **Observed.** `tools/grounding/sqlite-index.ts:150` and `tools/grounding/retriever.ts:150` each hold one module-global `runtimeCache`. A new revision replaces it (`sqlite-index.ts:270`) without closing the previous `DatabaseSync`. `KbRetriever` (`tools/grounding/types.ts:207`) has no `close()`. The `snapshot` option is marked internal (`types.ts:28`). The working-tree change gives each repository, scan-root set and domain its own SQLite file, and checks a `build_id` on every read. That helps, but each revision directory still gets a new cache file that is never deleted.
- **Failure.** If the reconciler checks out revisions into new directories, connections and cache files pile up. Two revisions active during a switch fight over one cache slot, which risks mixing note bytes and line numbers from different revisions (the §6 step 6 invariant).
- **Change.** Add an engine API that returns an explicit retriever handle for one immutable snapshot, with `close()` and no global caching. The team adapter pins each request to one handle and closes the old handle once requests drain. **Applied** in §3 and §4.
- **Verify.** Run 1,000 queries during 20 revision switches. Every citation's `path:line` text matches the revision named in the answer. Open file descriptors and cache files return to baseline.

#### R5 · Medium · §5 `team_read`, §7 Withdrawal · Historical reads widen the withdrawal surface

- **Observed.** `team_read` accepts an optional cited revision. Serving it means reading Git history, which is outside the index, and withdrawal must also block "old citations".
- **Trade-off.** Every historical read path is another place a withdrawn note can resurface (T7).
- **Change.** In the pilot, serve only the active snapshot. An old citation returns the current note and says it changed. **Applied** in §5.
- **Verify.** Withdraw a note, then request it by note ID with its original revision. The response reveals neither content nor title.

#### R6 · Medium · §9 · The estimate omits work and depended on unconfirmed reuse

- **Observed.** No workstream covers withdrawal and takedown, the approval page, or the audit store and data-boundary record, yet T3, T7 and §7 require them. Team Cockpit (3–5 days) is in the reusable edition even though §8 makes the UI "assistant plus a small approval page". Storage adapters were costed for several providers while the pilot has one. Stage B's 8–12 days assumed reuse of a prior pilot whose rights §3 says are unconfirmed.
- **Change.** Add the three missing workstreams, cost one provider, and move the Cockpit to Stage C as optional. Reusable edition: **22–37** days. Stage B without reuse: **15–25** days. **Applied** in §9.
- **Verify.** A second estimator re-derives the table from the exit conditions. Any row they cannot tie to a test in §10 is cut or given an exit test.

#### R7 · Medium · §10 T1, §2 routing · The server cannot enforce routing

- **Observed.** Whether a personal miss triggers a team call is decided by the client and model. This repo's own local tool steers models with descriptions and instructions (`tools/kb-mcp-server/catalog.ts`, server `instructions`), not enforcement.
- **Change.** Treat T1 as a measurement: a scripted question set per target client, counted from team-server request logs. Keep team tool descriptions narrow ("only when the user names the team"). **Applied** in §10.
- **Verify.** Across 20 personal-only questions per client, the team server logs zero requests. Across 20 team-named questions, at least 18 reach it on the first attempt.

#### R8 · Low · §7 Audit · Reuse the engine's existing telemetry privacy rule

- **Observed.** `tools/telemetry/otel.ts` already restricts spans and metrics to names, counts, enums and timings, never questions, snippets or paths.
- **Change.** State that the team service inherits that allow-list rule for telemetry, and keep audit records in their own access-controlled store.
- **Verify.** The existing telemetry test pattern runs against team operations and finds no note text or question text in exported attributes.

#### R9 · Low · Repository hygiene · This file ships publicly once committed

- **Observed.** It references a "prior private pilot". It names no customer, but it lives in a public repo.
- **Change.** Keep pilot details generic, as now. Stage the file and run `npm run scrub` and `npm run format` before committing.
- **Verify.** The scrub gate passes with the local overlay present.

#### Simpler alternative (question 4)

For the pilot, a single writer process with a SQLite operational store on a persistent volume, plus the Git commit carrying the share ID as a trailer, passes the same crash tests. Reconciliation searches history for the trailer. A separate database server is only justified at Stage C with several instances. Same tests: T4 and T5 with the process killed after the Git write.

#### Verdicts

- **Synthetic pilot: conditional go.** Conditions: R1 (merged footer and a consumable build), R3 (approval page design), R4 (per-snapshot handle, at least as an adapter-side workaround), and Stage A proving sign-in on two named clients plus create-if-absent on the chosen provider.
- **Real-data pilot: no-go for now.** It becomes a go once all of the following hold: the synthetic conditions; a written data boundary (approved clients, classifications, retention, regions); withdrawal implemented and T7 passing; T2, T3 and T4 passing on the deployed build; audit retention and access agreed.

**First assumption to test (question 6):** real sign-in from the two target clients against the actual identity tenant. If either client cannot hold a per-user token reliably, the shape of the whole product changes. The 30-minute and 5-minute setup times are unmeasured targets until someone new to GKE has been timed.

### Responses and decisions

<!-- After the review is complete, respond to each finding by ID. -->

#### Follow-up assessment · 12 December 2026

**Recommendation.** Start the synthetic sign-in and storage experiments now. Proceed to the two-user synthetic pilot only after the conditions below pass. Keep real data out until the deployed service passes the privacy and recovery tests. These are recommendations based on source inspection. No pilot test was run and no deployment is authorized by this review.

#### R1 — Agree on a supported build, with a narrower prerequisite

The root [package manifest](../../package.json) includes `dist/`, and [tsconfig.json](../../tsconfig.json) already compiles the contracts alongside the engine. [The grounding entry point](../../tools/grounding/index.ts) exports the service factory. What is missing is a supported package entry point for external consumers and a compatibility test. The private flag alone does not prevent installing a local tarball. The formatter is tracked in commit `6956489` even though it is untracked on this working branch.

Use a pinned artifact from that commit for synthetic experiments. Merging to the default branch need not block the sign-in or storage experiments. Require a supported build before distributing the connector. Extend the [packaged CLI test](../../scripts/package-install-test.mjs) with an isolated consumer that imports the documented entry point without a TypeScript loader, checks a real file and line citation, refreshes after a change, and verifies a null score and empty citations on an empty corpus.

#### R2 — Agree on the user-visible outcome, qualify the storage rule

Independent shares should both succeed. A provider may still require an atomic branch-head check to achieve that outcome. If the branch moves, re-read its head and retry an unrelated change internally with a bounded retry count. A separate existence check followed by an unconditional write is insufficient.

For an existing path, match the durable intent, authenticated contributor, team, share ID and digest before returning the original receipt. Identical bytes alone cannot establish who saved them. Extend T4 with a pre-existing identical file lacking a matching intent, a lost response after commit and a retry after withdrawal. The service must neither claim another person's save nor recreate withdrawn content.

#### R3 — Agree, and make the page the only approval authority

Resolve the ambiguity between sections 2 and 5 by making the authenticated page's explicit approval action record the approved intent and enqueue the write in one transaction. Opening a link is read-only. Recheck the actor, content digest, expiry, destination and policy at approval. Check authorization again before dispatch. The assistant may retrieve the receipt through a read-only status operation. I would replace `team_share_confirm` with `team_share_status` in the pilot so that closing the chat after approval cannot strand a share.

Extend T3 with a link preview fetch, an unapproved tool call, a second user opening the link, a policy change and two simultaneous approval clicks. Only one valid approval may result in a write. Closing the assistant must leave the receipt retrievable by the original contributor.

#### R4 — Agree on snapshot ownership, qualify the failure mode

The [answer service boundary](../../tools/grounding/grounding-application-service.ts#L77) already holds one retriever for search and document extraction within a request. Separate lookups and refreshes can acquire another instance. The global cache alone does not prove a mixed-revision answer. Also, [SQLite uses an in-memory database for read-only workspaces](../../tools/grounding/sqlite-index.ts#L358), so per-revision files are conditional. The [retriever interface](../../tools/grounding/types.ts#L207) still lacks explicit disposal.

Pin the answer, excerpt, metadata and revision label to one immutable snapshot. For the beta, an isolated worker per active revision is an acceptable fallback if it can be drained and terminated within the memory budget. Keep the prior healthy snapshot when a replacement fails. Recheck withdrawal before releasing results from an older request.

Extend T5 with 1,000 queries during 20 switches, a failed build and a late older refresh. Change the text at the same path and line on each revision. Assert the exact quoted bytes, revision and author together. Measure peak memory while two revisions coexist and check that retired workers, descriptors and temporary files return to baseline.

#### R5 — Agree on active-only reads, revise the stale citation behavior

A newer note may reverse the original decision. Returning it as if it supported an older answer would mislead the reader. Include the cited revision and note digest in the citation. If only unrelated files changed, the same authorized excerpt can still be shown. If the note changed, show “Source changed since this answer” and offer a separate action to open the current text. Do not silently substitute it. A withdrawn or unauthorized ID gets the same response as an unknown ID.

Extend T6 and T7 with an unrelated commit, a reversed decision, withdrawal during an in-flight answer and a replay of the original citation. Verify that neither the prior excerpt nor the title appears after withdrawal.

#### R6 — Agree on the reusable estimate, revise the beta estimate

The ten mandatory rows in section 9 sum to **22–37 developer days**. Adding the optional Cockpit yields **25–42 days**. For a manually provisioned beta on an existing test environment, I would budget **17–29 days** with no assumed code reuse. The first six rows total 13–22 days. Add 1–2 for audit and data boundaries and 3–5 for integration and recovery testing. This excludes the deployment package and guided onboarding. If manual deployment is unavailable, add 2–3 days. Stage A is included in authentication and storage. Count it once.

Keep the one-provider scope explicit. A second independent team on the same provider proves configuration portability. A second provider needs its own estimate. Defer the full Cockpit, alternate editors and a second provider first. The smallest useful demo still needs two identities, one approved write, a second person retrieving the right revision, and a negative access check.

Map integration to T5/T6, coordination and storage to T4/T5, approval to T3, identity to T2/T7, withdrawal to T7 and hardening to T1–T8. Add three measurable exits for the remaining rows.

| Proposed test | Pass condition |
| --- | --- |
| T10 · Audit and privacy | Reconcile an approved write and a denial against the audit store. Verify separation of access, expiry under the agreed retention policy and the telemetry checks in R8. |
| T11 · Deployment and recovery | A second operator provisions T9 from the package, upgrades, restores operational records and rebuilds the index without a duplicate save. Time setup separately from prerequisites. |
| T12 · Onboarding | An unfamiliar member signs in, queries and opens a citation unaided on each supported client. Report elapsed time and any administrator intervention against the five-minute target. |

#### R7 — Agree on measurement, retain a privacy requirement

The [tool descriptions](../../tools/kb-mcp-server/catalog.ts#L471) and [server instructions](../../tools/kb-mcp-server/server.ts#L466) guide client behavior. Once a personal question arrives at the team endpoint, the disclosure has already occurred. If the client cannot reliably isolate tools, require a dedicated team profile or an explicit connector selection for the real-data pilot.

Run T1 on each client with 20 synthetic personal questions and 20 team questions. Require zero personal queries sent and at least 18 first-attempt team queries routed correctly. Count calls using synthetic case IDs and a client-side test record. Exclude discovery traffic. Zero observed mistakes in 20 cases is a smoke test, not a privacy guarantee. Repeat after client or model changes.

#### R8 — Agree, separate operational evidence from telemetry

Reuse [safeAttributes](../../tools/telemetry/attributes.ts#L10) with a fixed set of field names. It accepts finite numbers and booleans, so a numeric user ID could still pass. Keep identities, note IDs, revisions and outcomes in restricted audit storage. To measure colleague reuse, record the minimum authorized association between the asker and cited contributor, with synthetic and owner activity excluded. Avoid retaining questions.

For T10, extend the [telemetry test](../../tools/telemetry/telemetry-test.ts) with synthetic markers in titles, paths, drafts, approval URLs, identities and errors. Inspect success and failure exports, including span names and logs. Verify that no marker escapes and that the audit record can still explain a receipt.

#### R9 — Agree on repository hygiene

Keep the example synthetic and exclude private configurations, customer identifiers, source extracts and implementation details from any public change. Check the final diff, references and repository authorship rules before publication. If publication is separately requested, stage only reviewed material, apply the repository formatting rules and run the full local scrub and verification gates. This follow-up changes only this document.

#### Single-writer alternative and pilot decisions

**Prefer the simpler pilot deployment conditionally.** Use a single writer and a separate durable SQLite operational store only where persistent storage, exclusive writer ownership and recovery across restarts are demonstrated. Keep the disposable retrieval index independent. A Git trailer helps locate a commit, but it cannot prove an approved intent or reconstruct pending work by itself. Verify the receipt against the path, digest and durable intent. If the host cannot preserve the operational store or exclude overlapping writers, use external durable storage before enabling writes.

**First experiment.** With synthetic notes and two separate users, test work sign-in, renewal, revocation and callback behavior in Claude Code and Codex. Then test the chosen provider with concurrent creates and a lost acknowledgment. Record the observed results before refining the estimate.

**Synthetic pilot — conditional go.** Require the pinned consumer test, two working sign-ins, the approval page, single-revision reads and demonstrated create/retry behavior. Run T1–T8 and T10 with synthetic data before considering a real-data rollout.

**Real-data pilot — no-go pending evidence.** Require those tests on the deployed build, an approved data boundary, named owners for audit and takedown, measured revocation and freshness limits, and a successful recovery rehearsal. Treat T9, full T11 and T12 as exit criteria for the repeatable edition. No pilot result is implied by these recommendations.
