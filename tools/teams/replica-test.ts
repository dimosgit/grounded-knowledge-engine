import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { NoteRepository } from "./git.js";
import { credentialKey, privateDestination, replicate, watchReplica } from "./replica.js";
import { Sharing } from "./sharing.js";
import { initTeam, Store, secret, Denied } from "./store.js";

const tmp = mkdtempSync(path.join(tmpdir(), "gke-projection-"));
const dir = path.join(tmp, "state");
const remote = path.join(tmp, "synthetic.git");
initTeam(dir, "Replica test");
const store = new Store(dir);
const repo = new NoteRepository(dir, store.settings().id);
const sharing = new Sharing(store, repo);
const keys = store.member("Admin", "Avery", "contributor")!;
const owner = store.authenticate("mcp", keys.mcp);
const human = store.authenticate("browser", keys.browser);
const config = { repository: "example/notes", author: "Avery", id: "42" };
const fixture = {
  id: 42,
  full_name: config.repository,
  private: true,
  visibility: "private",
  archived: false,
  disabled: false,
  fork: false,
};
const simulated = (data: object) =>
  privateDestination(config, secret(), async () => Response.json(data));
const git = (...args: string[]) =>
  execFileSync("git", ["--git-dir=" + remote, ...args], {
    env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    encoding: "utf8",
  }).trim();
const target = { id: "42", author: "Avery", url: remote, verify: async () => {} };
function save(draft: string) {
  const row = sharing.preview(owner, "Schedule change", draft);
  sharing.decide(human, row.id, store.share(row.id)!.seal, "approve");
  sharing.reconcile();
  return row.id;
}
try {
  // Metadata tests use no Git transport. Transport tests use only the local fixture.
  await simulated(fixture).verify();
  for (const diff of [
    { private: false },
    { visibility: "public" },
    { id: 43 },
    { fork: true },
    { archived: true },
    { full_name: "other/notes" },
  ]) {
    await assert.rejects(simulated({ ...fixture, ...diff }).verify(), Denied);
  }
  // Bitbucket: repository UUID, private, not a fork; token sent only to bitbucket.org.
  const bitbucket = {
    provider: "bitbucket",
    id: "{0f8e7d6c-5b4a-4392-8170-6f5e4d3c2b1a}",
    repository: "example-team/notes",
    author: "Avery",
  };
  const bbFixture = {
    uuid: bitbucket.id,
    full_name: bitbucket.repository,
    is_private: true,
    scm: "git",
  };
  const seen: string[] = [];
  const bb = (data: object) =>
    privateDestination(bitbucket, secret(), async (url) => {
      seen.push(String(url));
      return Response.json(data);
    });
  const bbTarget = bb(bbFixture);
  await bbTarget.verify();
  assert.equal(bbTarget.url, "https://bitbucket.org/example-team/notes.git");
  assert.equal(bbTarget.origin, "https://bitbucket.org/");
  assert.equal(credentialKey(bbTarget), "http.https://bitbucket.org/.extraHeader");
  assert.match(bbTarget.auth ?? "", /^Authorization: Basic /);
  assert.deepEqual(seen, ["https://api.bitbucket.org/2.0/repositories/example-team/notes"]);
  for (const diff of [
    { is_private: false },
    { uuid: "{00000000-0000-4000-8000-000000000000}" },
    { full_name: "other/notes" },
    { parent: { full_name: "upstream/notes" } },
    { scm: "hg" },
  ]) {
    await assert.rejects(bb({ ...bbFixture, ...diff }).verify(), Denied);
  }
  for (const bad of [{ id: "42" }, { repository: "../notes" }, { author: "two words" }]) {
    assert.throws(() => privateDestination({ ...bitbucket, ...bad }, secret()), Denied);
  }
  assert.throws(() => privateDestination({ ...bitbucket, provider: "gitlab" }, secret()), Denied);

  git("init", "--bare", "--initial-branch=main", remote);
  const old = save("Retired evidence");
  const current = save("Only this current decision may be exported.");
  sharing.preview(owner, "Unapproved", "Do not transfer this draft.");
  store.withdraw("Admin", old);
  sharing.reconcile();
  const first = await replicate(store, "Admin", target);
  assert.deepEqual(first, { changed: true, activeNotes: 1 });
  assert.equal(git("ls-tree", "--name-only", "main"), current + ".md");
  assert.doesNotMatch(git("log", "-p", "main"), /Retired evidence|Unapproved|Do not transfer/);
  const sha = git("rev-parse", "main");
  store.db.prepare("UPDATE replica SET head='',pending=?").run(sha);
  assert.equal((await replicate(store, "Admin", target)).changed, false);
  assert.equal(git("rev-parse", "main"), sha);
  await assert.rejects(replicate(store, "Admin", { ...target, id: "41" }), Denied);
  store.withdraw("Admin", current);
  sharing.reconcile();
  assert.equal((await replicate(store, "Admin", target)).activeNotes, 0);
  assert.equal(git("ls-tree", "--name-only", "main"), "");
  git("update-ref", "refs/heads/another", sha);
  await assert.rejects(replicate(store, "Admin", target), Denied);
  // --watch: success resets the failure count, a paused team waits without
  // counting, refusals and unreachable destinations are told apart, and repeated
  // failures stop with exit code 1. Error text never reaches the output.
  {
    const run = async (steps: Array<"ok" | "denied" | "down" | "paused">, maxFailures = 3) => {
      const lines: string[] = [];
      let at = 0;
      let paused = false;
      let slept = 0;
      const code = await watchReplica({
        seconds: 5,
        maxFailures,
        stopped: () => at >= steps.length,
        paused: () => paused,
        copy: async () => {
          const step = steps[at++];
          paused = step === "paused";
          if (step === "ok") return { changed: true, activeNotes: at };
          if (step === "down") throw new Error("connect https://secret-host/ failed");
          throw new Denied("Unavailable");
        },
        log: (line) => lines.push("log " + line.replace(/^\d{4}-\S+ /, "")),
        warn: (line) => lines.push("warn " + line.replace(/^\d{4}-\S+ /, "")),
        sleep: async () => void slept++,
      });
      return { code, lines, slept };
    };
    const mixed = await run(["denied", "down", "ok", "paused", "paused", "denied", "ok"]);
    assert.equal(mixed.code, 0);
    assert.deepEqual(mixed.lines, [
      "warn copy failed (1/3): refused: check the token and that the destination is unchanged and private",
      "warn copy failed (2/3): destination unreachable",
      "log copied 3 notes",
      "warn team paused; waiting",
      "warn copy failed (1/3): refused: check the token and that the destination is unchanged and private",
      "log copied 7 notes",
    ]);
    assert.equal(mixed.slept, 5 * 6, "waits the interval between copies, not after stopping");
    assert.ok(!mixed.lines.some((line) => line.includes("secret-host")));
    const failing = await run(["down", "denied", "down", "ok"]);
    assert.equal(failing.code, 1);
    assert.equal(failing.lines.at(-1), "warn Stopped after 3 failed copies in a row.");
    assert.ok(!failing.lines.some((line) => line.startsWith("log")), "stops before the next copy");
  }
  console.log(
    "Private replica checks passed with local Git and simulated GitHub and Bitbucket responses.",
  );
} finally {
  store.db.close();
  rmSync(tmp, { recursive: true, force: true });
}
