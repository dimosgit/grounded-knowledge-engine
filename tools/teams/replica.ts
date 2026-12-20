import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { digest, NoteRepository } from "./git.js";
import { check, Denied, Store, validUser } from "./store.js";

interface Destination {
  readonly id: string;
  readonly url: string;
  /** Origin that receives the credential header, e.g. https://github.com/. */
  readonly origin?: string;
  readonly author: string;
  readonly auth?: string;
  verify(): Promise<void>;
}

// Only these constructors are reachable from the operator CLI. Never accept a URL,
// Git config, remote name, branch, credential or local path from a model.
export function privateDestination(
  config: { id: string; repository: string; author: string; provider?: string },
  token: string,
  request: typeof fetch = fetch,
): Destination {
  if (config.provider === "bitbucket") return bitbucketDestination(config, token, request);
  check(config.provider === undefined || config.provider === "github");
  const { id, repository, author } = config;
  check(
    typeof id === "string" &&
      /^[1-9]\d{0,18}$/.test(id) &&
      typeof repository === "string" &&
      /^[a-zA-Z0-9][a-zA-Z0-9-]*\/[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(repository) &&
      typeof author === "string" &&
      validUser(author) &&
      token &&
      !/[\r\n]/.test(token),
  );
  return {
    id,
    author,
    url: "https://github.com/" + repository + ".git",
    origin: "https://github.com/",
    auth: "Authorization: Basic " + Buffer.from("x-access-token:" + token).toString("base64"),
    async verify() {
      const response = await request("https://api.github.com/repositories/" + id, {
        headers: { authorization: "Bearer " + token, accept: "application/vnd.github+json" },
        redirect: "error",
        signal: AbortSignal.timeout(5000),
      });
      check(response.ok);
      const data = (await response.json()) as Record<string, unknown>;
      check(
        String(data.id) === id &&
          data.full_name === repository &&
          data.private === true &&
          data.visibility === "private" &&
          data.fork === false &&
          data.archived === false &&
          data.disabled === false,
      );
    },
  };
}

// Bitbucket Cloud with a repository access token (contents read and write).
// The id is the repository UUID, braces included, so a renamed or recreated
// repository is refused rather than silently receiving the notes.
function bitbucketDestination(
  config: { id: string; repository: string; author: string },
  token: string,
  request: typeof fetch,
): Destination {
  const { id, repository, author } = config;
  check(
    typeof id === "string" &&
      /^\{[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\}$/i.test(id) &&
      typeof repository === "string" &&
      /^[a-z0-9][a-z0-9_-]*\/[a-z0-9][a-z0-9._-]*$/.test(repository) &&
      typeof author === "string" &&
      validUser(author) &&
      token &&
      !/[\r\n]/.test(token),
  );
  return {
    id,
    author,
    url: "https://bitbucket.org/" + repository + ".git",
    origin: "https://bitbucket.org/",
    auth: "Authorization: Basic " + Buffer.from("x-token-auth:" + token).toString("base64"),
    async verify() {
      const response = await request("https://api.bitbucket.org/2.0/repositories/" + repository, {
        headers: { authorization: "Bearer " + token, accept: "application/json" },
        redirect: "error",
        signal: AbortSignal.timeout(5000),
      });
      check(response.ok);
      const data = (await response.json()) as Record<string, unknown>;
      check(
        String(data.uuid).toLowerCase() === id.toLowerCase() &&
          data.full_name === repository &&
          data.is_private === true &&
          !data.parent &&
          data.scm === "git",
      );
    },
  };
}

/** Git config key that carries the credential, scoped to the destination's origin. */
export function credentialKey(destination: Pick<Destination, "origin">) {
  return "http." + (destination.origin ?? "https://github.com/") + ".extraHeader";
}

export interface WatchOptions {
  seconds: number;
  copy: () => Promise<{ changed: boolean; activeNotes: number }>;
  stopped: () => boolean;
  paused: () => boolean;
  log: (line: string) => void;
  warn: (line: string) => void;
  sleep?: (ms: number) => Promise<void>;
  /** Consecutive real failures before the loop gives up. */
  maxFailures?: number;
}

// Continuous copy. A paused team waits without counting as a failure. A refused
// copy (bad token, destination changed) or an unreachable destination is
// reported with its kind, and repeated failures stop the loop with exit code 1
// instead of retrying forever. Error text is never printed: it may carry URLs.
export async function watchReplica(options: WatchOptions): Promise<number> {
  const sleep = options.sleep ?? ((ms: number) => new Promise((done) => setTimeout(done, ms)));
  const limit = options.maxFailures ?? 12;
  let failures = 0;
  let waiting = false;
  while (!options.stopped()) {
    try {
      const result = await options.copy();
      failures = 0;
      waiting = false;
      if (result.changed)
        options.log(new Date().toISOString() + " copied " + result.activeNotes + " notes");
    } catch (error) {
      if (options.paused()) {
        if (!waiting) options.warn(new Date().toISOString() + " team paused; waiting");
        waiting = true;
      } else {
        failures++;
        const kind =
          error instanceof Denied
            ? "refused: check the token and that the destination is unchanged and private"
            : "destination unreachable";
        options.warn(
          new Date().toISOString() + " copy failed (" + failures + "/" + limit + "): " + kind,
        );
        if (failures >= limit) {
          options.warn("Stopped after " + limit + " failed copies in a row.");
          return 1;
        }
      }
    }
    for (let waited = 0; waited < options.seconds && !options.stopped(); waited++)
      await sleep(1000);
  }
  return 0;
}

// A second bare database contains ONLY the approved projection. Never send
// objects from the service's Git history or the application checkout.
export async function replicate(store: Store, operator: string, destination: Destination) {
  check(!store.offline() && !store.settings().paused);
  const dir = path.join(store.root, "replica.git");
  const source = new NoteRepository(store.root, store.settings().id);
  await destination.verify();
  const git = (args: string[], input = "", remote = false) => {
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_NO_REPLACE_OBJECTS: "1",
      GIT_TERMINAL_PROMPT: "0",
      GIT_AUTHOR_NAME: destination.author,
      GIT_COMMITTER_NAME: destination.author,
      GIT_AUTHOR_EMAIL: destination.author + "@members.invalid",
      GIT_COMMITTER_EMAIL: destination.author + "@members.invalid",
    };
    if (remote && destination.auth) {
      env.GIT_ALLOW_PROTOCOL = "https";
      env.GIT_CONFIG_COUNT = "1";
      env.GIT_CONFIG_KEY_0 = credentialKey(destination);
      env.GIT_CONFIG_VALUE_0 = destination.auth;
    }
    return execFileSync(
      "git",
      [
        "--git-dir=" + dir,
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "http.followRedirects=false",
        "-c",
        "credential.helper=",
        ...args,
      ],
      { cwd: store.root, env, encoding: "utf8", stdio: "pipe", input, timeout: 15000 },
    ).trim();
  };
  if (!existsSync(dir)) git(["init", "--bare", "--initial-branch=main", dir]);
  function head() {
    const refs = git(["ls-remote", "--refs", destination.url], "", true);
    if (!refs) return "";
    const match = /^([0-9a-f]{40})\s+refs\/heads\/main$/.exec(refs);
    check(match);
    return match[1];
  }
  // Serialize preparation and persist the intended SHA before any transfer.
  const plan = store.transaction(() => {
    store.db.exec(
      "CREATE TABLE IF NOT EXISTS replica(singleton INTEGER PRIMARY KEY CHECK(singleton=1), target TEXT,head TEXT,pending TEXT)",
    );
    const previous = store.db.prepare("SELECT * FROM replica").get();
    const target = digest(destination.id + " " + destination.url);
    check(!previous || previous.target === target);
    const before = head();
    if (!previous) check(!before);
    else check(before === previous.head || (!!previous.pending && before === previous.pending));
    const revision = source.head();
    const files = source.read(revision);
    const entries = store.all("saved").map((row) => {
      const text = files.get(row.id);
      check(text && digest(text) === row.digest && source.receipt(row, revision) === row.revision);
      return "100644 blob " + git(["hash-object", "-w", "--stdin"], text) + "\t" + row.id + ".md\n";
    });
    const tree = git(["mktree"], entries.join(""));
    const changed = before ? git(["rev-parse", before + "^{tree}"]) !== tree : entries.length > 0;
    const next = changed
      ? git(["commit-tree", tree, ...(before ? ["-p", before] : [])], "Approved team notes\n")
      : before;
    store.db.prepare("INSERT OR REPLACE INTO replica VALUES (1,?,?,?)").run(target, before, next);
    return {
      next,
      before,
      revision,
      epoch: store.settings().epoch,
      changed,
      count: entries.length,
    };
  });
  if (plan.changed) {
    await destination.verify();
    store.transaction(() => {
      check(
        !store.settings().paused &&
          store.settings().epoch === plan.epoch &&
          source.head() === plan.revision &&
          store.db.prepare("SELECT pending FROM replica").get()?.pending === plan.next,
      );
      check(head() === plan.before);
      git(["push", "--no-follow-tags", destination.url, plan.next + ":refs/heads/main"], "", true);
      check(head() === plan.next);
      store.db.prepare("UPDATE replica SET head=?,pending=''").run(plan.next);
      store.audit(operator, "replicate", "", "verified", plan.next);
    });
  }
  return { changed: plan.changed, activeNotes: plan.count };
}
