import assert from "node:assert/strict";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { importNotes } from "./import.js";
import { teamStats } from "./operations.js";
import { runTeam } from "./cli.js";
import { markedForSharing, ObsidianSync } from "./obsidian.js";
import { teamServer } from "./server.js";
import { initTeam, Store } from "./store.js";

// End to end over real HTTP: an imported vault, two members each syncing their
// own Obsidian vault, browser approval of every vault edit, and answers that
// keep the original authors. Synthetic content only.
const tmp = mkdtempSync(path.join(tmpdir(), "gke-team-obsidian-"));
const dir = path.join(tmp, "team");
initTeam(dir, "Example Operations");
const store = new Store(dir);
const ben = store.member("Admin", "Ben", "contributor")!;
const anna = store.member("Admin", "Anna", "contributor")!;
const rae = store.member("Admin", "Rae", "reader")!;

const legacy = path.join(tmp, "legacy");
mkdirSync(path.join(legacy, "calls"), { recursive: true });
writeFileSync(
  path.join(legacy, "calls", "2026-11-20-quote-review.md"),
  "---\nupdated: 2026-11-20\nupdated_by: Ben Example\n---\n# Quote review call\n\nThe quote review needs a margin check before approval.\n",
);
writeFileSync(
  path.join(legacy, "calls", "carrier.md"),
  "---\nupdated: 2026-11-18\nupdated_by: Anna Example\n---\n# Carrier onboarding\n\nNew carriers send a label sample first.\n\n## Label sample\n\nThe carrier label sample shows the barcode, the address block and the carrier service code.\n\n## Onboarding steps\n\nCarrier onboarding checks the label sample, then books a test shipment with the new carrier.\n",
);
writeFileSync(
  path.join(legacy, "calls", "carrier-follow-up.md"),
  "---\nupdated: 2026-11-19\nupdated_by: Anna Example\n---\n# Carrier follow-up\n\nAfter the label sample, new carriers send a test shipment before going live.\n",
);
assert.equal(
  importNotes(store, "Admin", legacy, {
    as: "Ben",
    authors: { "Ben Example": "Ben", "Anna Example": "Anna" },
    apply: true,
  }).imported,
  3,
);

const server = teamServer(store);
server.listen(0, "127.0.0.1");
await once(server, "listening");
const address = server.address();
assert.ok(address && typeof address !== "string");
const origin = "http://127.0.0.1:" + address.port;

// What a member does in the browser: sign in, check the text, approve.
async function decide(url: string, user: string, password: string, action = "approve") {
  const auth = "Basic " + Buffer.from(user + ":" + password).toString("base64");
  const shown = await fetch(url, { headers: { authorization: auth } });
  // A browser submits the form with its real Origin only under same-origin;
  // no-referrer makes it send `Origin: null`, which the server refuses.
  assert.equal(shown.headers.get("referrer-policy"), "same-origin");
  const page = await shown.text();
  const token = /name="token" value="([0-9a-f]+)"/.exec(page)?.[1];
  assert.ok(token, "the review page shows a form");
  const response = await fetch(url, {
    method: "POST",
    headers: {
      authorization: auth,
      origin,
      "content-type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({ token, action }).toString(),
  });
  assert.equal(response.status, 200);
  return page;
}
const wait = () => new Promise((resolve) => setTimeout(resolve, 6000));

try {
  const benVault = path.join(tmp, "ben-vault");
  const raeVault = path.join(tmp, "rae-vault");
  const opened: string[] = [];
  const previewsSent: string[] = [];
  const benSync = new ObsidianSync({
    vault: benVault,
    url: origin,
    bearer: ben.mcp,
    open: (url) => opened.push(url),
    settleMs: 0,
    shareFolder: "topics",
    request: (input, init) => {
      const body = typeof init?.body === "string" ? init.body : "";
      if (body.includes('"team_share_preview"')) previewsSent.push(body);
      return fetch(input, init);
    },
  });
  const raeSync = new ObsidianSync({ vault: raeVault, url: origin, bearer: rae.mcp, settleMs: 0 });

  // 1. Pull: imported notes land in their original folders, with authors.
  let report = await benSync.tick();
  assert.deepEqual(report.written.sort(), [
    "calls/2026-11-20-quote-review.md",
    "calls/carrier-follow-up.md",
    "calls/carrier.md",
  ]);
  const quote = readFileSync(path.join(benVault, "calls/2026-11-20-quote-review.md"), "utf8");
  assert.match(
    quote,
    /^---\nteam_note: [0-9a-f-]{36}\ncontributor: Ben\ndate: 2026-11-20\n---\n# Quote review call\n/,
  );
  assert.equal((await benSync.tick()).written.length, 0, "an unchanged team writes nothing");

  // 1b. Only notes marked for sharing are ever sent: a private note outside the
  // share folder, without share: true, never reaches the server.
  assert.equal(markedForSharing("topics/A.md", "# A\n", "topics"), true);
  assert.equal(markedForSharing("topicsX/A.md", "# A\n", "topics"), false);
  assert.equal(markedForSharing("diary/A.md", "---\nshare: true\n---\n# A\n"), true);
  assert.equal(markedForSharing("diary/A.md", "---\r\nshare: TRUE\r\n---\r\n# A\r\n"), true);
  assert.equal(markedForSharing("diary/A.md", "---\nshare: false\n---\n# A\n"), false);
  assert.equal(
    markedForSharing("diary/A.md", "# A\n\nshare: true\n"),
    false,
    "body text is not frontmatter",
  );
  assert.throws(
    () => new ObsidianSync({ vault: benVault, url: origin, bearer: ben.mcp, shareFolder: "../up" }),
    /plain folder/,
  );
  mkdirSync(path.join(benVault, "diary"), { recursive: true });
  writeFileSync(path.join(benVault, "diary", "Salary talk.md"), "# Salary talk\n\nPrivate.\n");
  writeFileSync(path.join(benVault, "Loose idea.md"), "# Loose idea\n\nshare: true\n");
  report = await benSync.tick();
  assert.equal(report.proposed.length, 0, "private notes are not proposed");
  assert.deepEqual(previewsSent, [], "private notes are never sent to the server");

  // 2. Push a new vault note: it waits for browser approval, then everyone has it.
  mkdirSync(path.join(benVault, "topics"), { recursive: true });
  writeFileSync(
    path.join(benVault, "topics", "Rollback.md"),
    "# Rollback rule\n\nEvery release needs a rollback rehearsal.\n",
  );
  report = await benSync.tick();
  assert.equal(report.proposed.length, 1);
  assert.deepEqual(opened, [report.proposed[0].reviewUrl], "the review page opens for Ben");
  await raeSync.tick();
  assert.ok(!existsSync(path.join(raeVault, "notes", "Rollback rule.md")), "nothing shared yet");
  const page = await decide(report.proposed[0].reviewUrl, "Ben", ben.browser);
  assert.match(page, /Every release needs a rollback rehearsal/, "Ben sees the exact text");
  await wait();
  report = await benSync.tick();
  assert.deepEqual(report.shared, ["topics/Rollback.md"]);
  assert.match(
    readFileSync(path.join(benVault, "topics", "Rollback.md"), "utf8"),
    /contributor: Ben\n/,
    "the approved note keeps Ben's file",
  );
  await raeSync.tick();
  assert.match(
    readFileSync(path.join(raeVault, "notes", "Rollback rule.md"), "utf8"),
    /Every release needs a rollback rehearsal/,
  );

  // 3. Edit your own note: the approval replaces it; colleagues get the new text.
  const own = path.join(benVault, "calls/2026-11-20-quote-review.md");
  writeFileSync(own, readFileSync(own, "utf8").replace("a margin check", "a margin and VAT check"));
  report = await benSync.tick();
  assert.equal(report.proposed.length, 1);
  await decide(report.proposed[0].reviewUrl, "Ben", ben.browser);
  await wait();
  await benSync.tick();
  await raeSync.tick();
  assert.match(
    readFileSync(path.join(raeVault, "calls/2026-11-20-quote-review.md"), "utf8"),
    /margin and VAT check/,
  );

  // 3b. A file still being typed is not proposed until it settles.
  let clock = Date.now();
  const typing = new ObsidianSync({
    vault: benVault,
    url: origin,
    bearer: ben.mcp,
    settleMs: 60000,
    shareFolder: "topics",
    now: () => clock,
  });
  writeFileSync(path.join(benVault, "topics", "Typing.md"), "# Typing\n\nHalf a sent");
  assert.equal((await typing.tick()).proposed.length, 0, "mid-typing: no review page");
  clock += 61000;
  report = await typing.tick();
  assert.equal(report.proposed.length, 1, "settled: proposed once");

  // 3c. Text typed after the preview survives its approval and is proposed next.
  writeFileSync(
    path.join(benVault, "topics", "Typing.md"),
    "# Typing\n\nHalf a sentence, now finished.\n",
  );
  await decide(report.proposed[0].reviewUrl, "Ben", ben.browser);
  await wait();
  report = await benSync.tick();
  assert.match(
    readFileSync(path.join(benVault, "topics", "Typing.md"), "utf8"),
    /now finished/,
    "the approval did not overwrite the newer text",
  );
  assert.equal(report.proposed.length, 1, "the newer text is proposed as a replacement");
  await decide(report.proposed[0].reviewUrl, "Ben", ben.browser, "cancel");
  await benSync.tick();

  // 3d. A note claiming a hostile original path still lands inside the vault.
  for (const [n, claim] of [
    [1, "../../outside.md"],
    [2, "..\\..\\outside.md"],
    [3, "C:/outside.md"],
  ] as const) {
    writeFileSync(
      path.join(benVault, "topics", "Hostile " + n + ".md"),
      "# Hostile " +
        n +
        "\n\n_Imported from `" +
        claim +
        "`, by Nobody, 2026-01-01._\n\nPath claim test.\n",
    );
    report = await benSync.tick();
    await decide(report.proposed[0].reviewUrl, "Ben", ben.browser);
  }
  await wait();
  await benSync.tick();
  report = await raeSync.tick();
  assert.deepEqual(report.written.filter((file) => file.includes("Hostile")).sort(), [
    "notes/Hostile 1.md",
    "notes/Hostile 2.md",
    "notes/Hostile 3.md",
  ]);
  assert.ok(
    !existsSync(path.join(tmp, "outside.md")) &&
      !existsSync(path.join(raeVault, "..", "outside.md")),
  );

  // 3e. A local edit is never overwritten by a newer team version, and a
  // member's own file is never taken for the team's copy.
  const raeQuote = path.join(raeVault, "calls/2026-11-20-quote-review.md");
  const mine = "# Mine\n\nRae wrote this file herself.\n";
  writeFileSync(raeQuote, readFileSync(raeQuote, "utf8") + "\nRae's own reminder.\n");
  writeFileSync(
    own,
    readFileSync(own, "utf8").replace("margin and VAT", "margin, VAT and currency"),
  );
  report = await benSync.tick();
  await decide(report.proposed[0].reviewUrl, "Ben", ben.browser);
  await wait();
  await benSync.tick();
  // An approved replacement is a new note: the edited file stays, the new text
  // arrives beside it.
  report = await raeSync.tick();
  assert.deepEqual(report.written, ["calls/2026-11-20-quote-review (2).md"]);
  assert.deepEqual(report.removed, [], "the locally edited file is not removed");
  assert.match(readFileSync(raeQuote, "utf8"), /Rae's own reminder/);
  assert.doesNotMatch(readFileSync(raeQuote, "utf8"), /currency/);
  const latest = "calls/2026-11-20-quote-review (2).md";
  assert.match(readFileSync(path.join(raeVault, latest), "utf8"), /currency/);
  // The same note arriving in a newer version over a local edit: the team text
  // goes into a "(team version)" copy, skipping a file of Rae's with that name.
  const stateFile = path.join(raeVault, ".gke-team-sync.json");
  const staleTeamVersion = () => {
    const saved = JSON.parse(readFileSync(stateFile, "utf8"));
    saved.files[latest].digest = "older";
    writeFileSync(stateFile, JSON.stringify(saved));
  };
  writeFileSync(path.join(raeVault, latest), "# Rae's rewrite\n\nNot shared.\n");
  const ownCopy = path.join(raeVault, "calls/2026-11-20-quote-review (2) (team version).md");
  writeFileSync(ownCopy, mine);
  staleTeamVersion();
  report = await raeSync.tick();
  const teamCopy = "calls/2026-11-20-quote-review (2) (team version 2).md";
  assert.deepEqual(report.conflicts, [teamCopy]);
  assert.equal(
    readFileSync(path.join(raeVault, latest), "utf8"),
    "# Rae's rewrite\n\nNot shared.\n",
  );
  assert.equal(readFileSync(ownCopy, "utf8"), mine, "Rae's own file is untouched");
  assert.match(readFileSync(path.join(raeVault, teamCopy), "utf8"), /currency/);
  // Next time the sync replaces its own copy instead of adding another.
  staleTeamVersion();
  report = await raeSync.tick();
  assert.deepEqual(report.conflicts, [teamCopy]);
  assert.equal(readFileSync(ownCopy, "utf8"), mine);
  assert.equal((await raeSync.tick()).conflicts.length, 0, "an unchanged team adds no copy");

  // 4. Cancelled edits stay local and are not proposed again until changed.
  writeFileSync(path.join(benVault, "topics", "Draft.md"), "# Draft idea\n\nNot ready.\n");
  report = await benSync.tick();
  await decide(report.proposed[0].reviewUrl, "Ben", ben.browser, "cancel");
  report = await benSync.tick();
  assert.deepEqual(report.declined, [{ file: "topics/Draft.md", state: "cancelled" }]);
  assert.equal((await benSync.tick()).proposed.length, 0);

  // 5. Editing a colleague's note proposes a separate revised note.
  const carrier = path.join(benVault, "calls/carrier.md");
  writeFileSync(carrier, readFileSync(carrier, "utf8") + "\nAlso check the pallet label.\n");
  report = await benSync.tick();
  assert.equal(report.proposed.length, 1);
  assert.match(
    await decide(report.proposed[0].reviewUrl, "Ben", ben.browser, "cancel"),
    /Carrier onboarding \(revised\)/,
  );

  // 6. Readers never propose; a secret-like value is refused before review.
  writeFileSync(path.join(raeVault, "Mine.md"), "# Reader note\n\nShould not be shared.\n");
  assert.equal((await raeSync.tick()).proposed.length, 0);
  writeFileSync(path.join(benVault, "topics", "Keys.md"), "# Keys\n\npassword: hunter22\n");
  report = await benSync.tick();
  assert.deepEqual(
    report.declined.sort((a, b) => a.file.localeCompare(b.file)),
    [
      { file: "calls/carrier.md", state: "cancelled" },
      { file: "topics/Keys.md", state: "refused by team policy" },
    ],
  );

  // 7. Withdrawn notes leave every vault.
  const rollbackId = /team_note: (\S+)/.exec(
    readFileSync(path.join(raeVault, "notes", "Rollback rule.md"), "utf8"),
  )![1];
  store.withdraw("Admin", rollbackId);
  await wait();
  report = await raeSync.tick();
  assert.deepEqual(report.removed, ["notes/Rollback rule.md"]);

  // 8. Answers keep imported authors and dates.
  const ask = await fetch(origin + "/mcp", {
    method: "POST",
    headers: { authorization: "Bearer " + rae.mcp, "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "team_ask", arguments: { question: "What do new carriers send first?" } },
    }),
  });
  const answer = (
    (await ask.json()) as {
      result: {
        structuredContent: {
          abstained: boolean;
          citations: { contributor: string; date: string; path: string }[];
        };
      };
    }
  ).result.structuredContent;
  assert.equal(answer.abstained, false, "a single strong note answers");
  assert.equal(answer.citations[0].contributor, "Anna");
  assert.equal(answer.citations[0].date.slice(0, 10), "2026-11-18");
  void anna;

  // 8b. A symlinked folder in the vault never lets a note be written outside it.
  const outside = path.join(tmp, "outside");
  const linkedVault = path.join(tmp, "linked-vault");
  mkdirSync(outside);
  mkdirSync(linkedVault);
  symlinkSync(outside, path.join(linkedVault, "notes"), "dir");
  const linked = new ObsidianSync({
    vault: linkedVault,
    url: origin,
    bearer: rae.mcp,
    settleMs: 0,
  });
  const write = (linked as unknown as { write(file: string, text: string): string }).write.bind(
    linked,
  );
  assert.throws(() => write("notes/escape.md", "x"), /symlink/);
  assert.deepEqual(readdirSync(outside), [], "nothing was written through the symlink");

  // 8c. The `gke team obsidian` command: one pass with --once, and every
  // setting checked before anything runs.
  const cliVault = path.join(tmp, "cli-vault");
  mkdirSync(cliVault);
  const run = async (bearer: string | undefined, ...extra: string[]) => {
    const saved = process.env.GKE_TEAM_BEARER;
    if (bearer === undefined) delete process.env.GKE_TEAM_BEARER;
    else process.env.GKE_TEAM_BEARER = bearer;
    const log = console.log;
    console.log = () => {};
    try {
      return await runTeam(["obsidian", cliVault, ...extra]);
    } finally {
      console.log = log;
      if (saved === undefined) delete process.env.GKE_TEAM_BEARER;
      else process.env.GKE_TEAM_BEARER = saved;
    }
  };
  const onePass = ["--once", "--no-open", "--settle", "0"];
  assert.equal(await run(rae.mcp, "--url", origin + "/", ...onePass), 0);
  assert.ok(existsSync(path.join(cliVault, "calls/carrier.md")), "one pass pulled the notes");
  assert.equal(await run(rae.mcp, "--url", origin, "--share-folder", "team/", ...onePass), 0);
  for (const bad of [
    "http://example.com",
    "ftp://127.0.0.1:1",
    origin + "/mcp",
    origin + "/?next=x",
  ])
    await assert.rejects(run(rae.mcp, "--url", bad, ...onePass), bad);
  await assert.rejects(run(undefined, "--url", origin, ...onePass), "no bearer");
  await assert.rejects(run("two words", "--url", origin, ...onePass), "bearer with a space");
  for (const [flag, value] of [
    ["--interval", "4"],
    ["--interval", "3601"],
    ["--interval", "1.5"],
    ["--settle", "-1"],
    ["--share-folder", "../team"],
    ["--share-folder", ".hidden"],
    ["--share-folder", "--once"],
  ])
    await assert.rejects(
      run(rae.mcp, "--url", origin, "--once", "--no-open", flag, value),
      flag + " " + value,
    );

  // 9. Weekly gate counts: approved shares only, imports and excluded owners left out.
  // Rae's answer above cited Anna's note; Anna citing herself must not count.
  const annaNote = store.all("saved").find((row) => row.actor === "Anna")!;
  store.audit("Anna", "cite", annaNote.id, "ok", annaNote.revision ?? "");
  const stats = teamStats(store);
  assert.deepEqual(
    { sharers: stats.sharers, shares: stats.shares, byMember: stats.byMember },
    { sharers: 1, shares: 7, byMember: [{ member: "Ben", shares: 7 }] },
    "Ben's approved shares count; the imported notes do not",
  );
  assert.equal(
    stats.colleague_citations,
    new Set(answer.citations.map((c) => c.path)).size,
    "each note Rae cited counts once; Anna citing herself does not",
  );
  assert.equal(stats.readers, 1);
  const withoutOwner = teamStats(store, ["Ben", "Rae"]);
  assert.equal(withoutOwner.sharers, 0);
  assert.equal(withoutOwner.colleague_citations, 0);
  console.log(
    "Team Obsidian sync checks passed: share scope, import, pull, approval per edit, replace, cancel, revision, reader, policy, withdrawal, settle time, edits after preview, vault confinement, symlinked folders, local-edit copies, the obsidian command, answers and weekly counts.",
  );
} finally {
  server.close();
  await once(server, "close");
  store.db.close();
  rmSync(tmp, { recursive: true, force: true });
}
