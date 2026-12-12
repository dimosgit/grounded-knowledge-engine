import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

export const digest = (value: string) => createHash("sha256").update(value).digest("hex");
export const notePath = (id: string) => "kb/topics/" + id + ".md";
export interface Intent {
  id: string;
  actor: string;
  digest: string;
  nonce: string;
  markdown: string;
}

export class Conflict extends Error {}

// Private, service-owned bare repository. Do not inherit a caller's index, hooks,
// worktree, signing configuration, credentials or object store.
export class NoteRepository {
  private readonly dir: string;
  constructor(
    root: string,
    private team: string,
    init = false,
  ) {
    this.dir = path.join(root, "notes.git");
    if (init) {
      this.git(["init", "--bare", "--initial-branch=main", this.dir]);
      writeFileSync(path.join(this.dir, "team-id"), team, { flag: "wx" });
    }
    if (readFileSync(path.join(this.dir, "team-id"), "utf8") !== team)
      throw new Error("Wrong repository");
  }
  private git(args: string[], input = "", actor?: string) {
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_NO_REPLACE_OBJECTS: "1",
      GIT_TERMINAL_PROMPT: "0",
    };
    if (actor) {
      env.GIT_AUTHOR_NAME = env.GIT_COMMITTER_NAME = actor;
      env.GIT_AUTHOR_EMAIL = env.GIT_COMMITTER_EMAIL = actor + "@members.invalid";
    }
    return execFileSync(
      "git",
      ["--git-dir=" + this.dir, "-c", "core.hooksPath=/dev/null", ...args],
      { env, input, stdio: "pipe", encoding: "utf8", timeout: 10000, maxBuffer: 32 * 1024 * 1024 },
    );
  }
  head() {
    return this.git(["for-each-ref", "--format=%(objectname)", "refs/heads/main"]).trim();
  }
  private entries(revision: string) {
    const entries = new Map<string, string>();
    if (!revision) return entries;
    for (const line of this.git(["ls-tree", "-r", revision])
      .trimEnd()
      .split("\n")
      .filter(Boolean)) {
      const match = /^100644 blob ([a-f0-9]+)\tkb\/topics\/([a-f0-9-]{36})\.md$/.exec(line);
      if (!match) throw new Conflict();
      entries.set(match[2], match[1]);
    }
    return entries;
  }
  has(id: string) {
    return this.entries(this.head()).has(id);
  }
  read(revision: string) {
    const entries = this.entries(revision);
    const notes = new Map<string, string>();
    if (!entries.size) return notes;
    const batch = Buffer.from(
      this.git(["cat-file", "--batch"], [...entries.values()].join("\n") + "\n"),
    );
    let pos = 0;
    for (const [id, hash] of entries) {
      const end = batch.indexOf(10, pos);
      const [oid, type, len] = batch.toString("utf8", pos, end).split(" ");
      if (oid !== hash || type !== "blob" || end < 0 || Number(len) > 16384) throw new Conflict();
      notes.set(id, batch.toString("utf8", end + 1, end + 1 + Number(len)));
      pos = end + 2 + Number(len);
    }
    return notes;
  }
  private marker(op: Intent) {
    return "Share " + [this.team, op.actor, op.id, op.digest, op.nonce].join(" ");
  }
  // An existing blob proves nothing without the original create commit and private intent.
  receipt(op: Intent, head = this.head()) {
    if (!head) return null;
    const file = notePath(op.id);
    const history = this.git(["log", "--format=%H", head, "--", file]).trim();
    if (!history) return null;
    if (
      history.includes("\n") ||
      this.git(["show", "-s", "--format=%an%n%B", history]).trim() !==
        op.actor + "\n" + this.marker(op) ||
      digest(this.git(["show", head + ":" + file])) !== op.digest
    )
      throw new Conflict();
    return history;
  }
  create(op: Intent) {
    return this.change(op.id, op.actor, op);
  }
  remove(id: string, operator: string) {
    return this.change(id, operator);
  }
  private change(id: string, actor: string, op?: Intent) {
    for (let i = 0; i < 4; i++) {
      const before = this.head();
      const entries = this.entries(before);
      if (op) {
        const prior = this.receipt(op, before);
        if (prior) return prior;
        if (entries.has(id) || digest(op.markdown) !== op.digest) throw new Conflict();
        entries.set(id, this.git(["hash-object", "-w", "--stdin"], op.markdown).trim());
      } else if (!entries.delete(id)) return before;
      const tree = (lines: string[]) => this.git(["mktree"], lines.join("")).trim();
      const topics = tree(
        [...entries].map(([key, hash]) => "100644 blob " + hash + "\t" + key + ".md\n"),
      );
      const kb = tree(["040000 tree " + topics + "\ttopics\n"]);
      const root = tree(["040000 tree " + kb + "\tkb\n"]);
      const revision = this.git(
        ["commit-tree", root, ...(before ? ["-p", before] : [])],
        (op ? this.marker(op) : "Withdraw " + id) + "\n",
        actor,
      ).trim();
      try {
        this.git([
          "update-ref",
          "refs/heads/main",
          revision,
          before || "0".repeat(revision.length),
        ]);
        return revision;
      } catch (error) {
        if (this.head() === before) throw error;
      }
    }
    throw new Error("Branch busy");
  }
}
