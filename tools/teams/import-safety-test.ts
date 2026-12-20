import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { importNotes } from "./import.js";
import { Store, initTeam } from "./store.js";

// An imported folder is untrusted. Its own Git config must not make the import
// run a program, and a symlinked folder must not pull in files from outside it.
const tmp = mkdtempSync(path.join(tmpdir(), "gke-team-import-safety-"));
try {
  const source = path.join(tmp, "vault");
  const outside = path.join(tmp, "outside", "inner");
  mkdirSync(outside, { recursive: true });
  writeFileSync(
    path.join(outside, "private.md"),
    "# Private\n\nThis file lives outside the vault.\n",
  );
  mkdirSync(path.join(source, ".gke"), { recursive: true });
  mkdirSync(path.join(source, "notes"), { recursive: true });
  writeFileSync(
    path.join(source, "notes", "plain.md"),
    "# Plain note\n\nNo author in frontmatter.\n",
  );
  symlinkSync(path.join(tmp, "outside"), path.join(source, "linked"));
  writeFileSync(
    path.join(source, ".gke", "workspace.json"),
    JSON.stringify({ scanRoots: ["notes", "linked/inner"] }),
  );

  const env = {
    PATH: process.env.PATH,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "Chris Example",
    GIT_AUTHOR_EMAIL: "chris@example.invalid",
    GIT_COMMITTER_NAME: "Chris Example",
    GIT_COMMITTER_EMAIL: "chris@example.invalid",
  };
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", source, ...args], { stdio: "ignore", env });
  git("init", "-q", "-b", "main");
  git("add", "notes", ".gke");
  git("commit", "-q", "-m", "Seed");

  // Planted after the commit: any of these would run the script on git log.
  const marker = path.join(tmp, "ran");
  const script = path.join(tmp, "planted.sh");
  writeFileSync(script, `#!/bin/sh\ntouch "${marker}"\nexit 1\n`);
  chmodSync(script, 0o755);
  for (const [key, value] of [
    ["core.fsmonitor", script],
    ["log.showSignature", "true"],
    ["gpg.program", script],
    ["gpg.ssh.program", script],
    ["diff.external", script],
  ])
    git("config", key, value);

  const dir = path.join(tmp, "team");
  initTeam(dir, "Example Operations");
  const store = new Store(dir);
  store.member("Admin", "Operator", "contributor");
  const result = importNotes(store, "Admin", source, { as: "Operator" });

  const sources = result.notes.map((note) => note.source);
  assert.deepEqual(
    sources,
    ["notes/plain.md"],
    "a symlinked scan root must not reach outside the vault",
  );
  assert.equal(result.notes[0].author, "Chris Example", "Git history still supplies the author");
  assert.equal(existsSync(marker), false, "the vault's Git config must not run a program");
  store.db.close();
  console.log(
    "Team import safety checks passed: symlinked folders stay inside, the vault's Git config runs nothing.",
  );
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
