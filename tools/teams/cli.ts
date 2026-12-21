import { userInfo } from "node:os";
import { once } from "node:events";
import path from "node:path";
import { readFileSync } from "node:fs";
import { check, initTeam, Store, type Role, validUser } from "./store.js";
import { validateConfig, installWork, workConfig, WorkIdentity } from "./identity.js";
import { copyTeam, inspectTeam, teamStats } from "./operations.js";
import { privateDestination, replicate, watchReplica } from "./replica.js";
import { ImportError, importNotes } from "./import.js";
import { ObsidianSync, safeRelative, type SyncReport } from "./obsidian.js";
import { spawn } from "node:child_process";
import { teamServer } from "./server.js";

const help =
  "gke team init DIR NAME\n" +
  "gke team init-work DIR NAME < work-config.json\n" +
  "gke team link DIR USER reader|contributor < subject-file\n" +
  "gke team member DIR USER reader|contributor|revoked\n" +
  "gke team serve DIR [PORT]\n" +
  "gke team pause|resume|audit|doctor DIR\n" +
  "gke team stats DIR [--exclude USER ...]\n" +
  "gke team backup|restore DIR NEW_DIRECTORY\n" +
  "gke team replicate DIR --confirm-private [--watch SECONDS] < destination.json\n" +
  "gke team block DIR PHRASE\n" +
  "gke team withdraw DIR NOTE_ID\n" +
  "gke team import DIR SOURCE_DIR --as USER [--authors authors.json] [--apply]\n" +
  "gke team obsidian VAULT_DIR [--url URL] [--share-folder FOLDER] [--interval SECONDS] [--settle SECONDS] [--once] [--no-open]  (bearer in GKE_TEAM_BEARER)";

export async function runTeam(args: string[]) {
  try {
    return await execute(args);
  } catch (error) {
    if (error instanceof ImportError) throw error;
    throw new Error(
      "Team operation failed. Check the directory, permissions, configuration and writer lock. Use gke team --help for syntax.",
    );
  }
}
async function execute(args: string[]) {
  const [command, directory, value, role] = args;
  const option = (name: string) => {
    const at = args.indexOf(name);
    return at > 2 ? args[at + 1] : undefined;
  };
  if (!command || command === "--help") {
    console.log(help);
    return 0;
  }
  if (!directory) throw new Error(help);
  if (command === "obsidian") return obsidian(path.resolve(directory), args);
  const root = path.resolve(directory);
  const operator = userInfo().username;
  check(validUser(operator));
  if ((command === "init" || command === "init-work") && value) {
    const config =
      command === "init-work" ? validateConfig(JSON.parse(readFileSync(0, "utf8"))) : undefined;
    initTeam(root, value);
    if (config) {
      const db = new Store(root);
      try {
        installWork(db, config);
      } finally {
        db.db.close();
      }
    }
    console.log("Created isolated team storage. Add members before starting the server.");
    return 0;
  }
  const store = new Store(root);
  try {
    check(!store.offline() || command === "doctor" || command === "restore");
    if (command === "doctor") {
      console.log(JSON.stringify(inspectTeam(store)));
    } else if ((command === "restore" || command === "backup") && value) {
      check(store.offline() === (command === "restore"));
      console.log(
        JSON.stringify(copyTeam(store, path.resolve(value), operator, command === "restore")),
      );
    } else if (command === "replicate" && value === "--confirm-private") {
      const target = privateDestination(
        JSON.parse(readFileSync(0, "utf8")),
        process.env.GKE_TEAM_REPLICA_TOKEN ?? "",
      );
      const watch = option("--watch");
      if (!watch) {
        console.log(JSON.stringify(await replicate(store, operator, target)));
      } else {
        // Continuous copy, run as its own operator process so the token never
        // reaches the team server. The replica keeps its last verified commit
        // while a copy fails.
        const seconds = Number(watch);
        check(Number.isInteger(seconds) && seconds >= 5 && seconds <= 3600);
        let stopping = false;
        const stop = () => (stopping = true);
        process.once("SIGINT", stop);
        process.once("SIGTERM", stop);
        console.log("Copying approved notes every " + seconds + " s. Stop with Ctrl+C.");
        const code = await watchReplica({
          seconds,
          copy: () => replicate(store, operator, target),
          stopped: () => stopping,
          paused: () => !!store.settings().paused,
          log: (line) => console.log(line),
          warn: (line) => console.error(line),
        });
        if (code) return code;
      }
    } else if (command === "link" && value && role) {
      const subject = readFileSync(0, "utf8").trim();
      check(subject && subject.length <= 512 && !subject.includes("\n") && workConfig(store));
      store.member(operator, value, role as Role, subject);
    } else if (command === "member" && value && role) {
      const keys = store.member(operator, value, role as Role);
      if (keys)
        console.log(
          "Synthetic credentials expire in 24 hours. Keep the browser password out of assistant tools.\nMCP bearer " +
            keys.mcp +
            "\nBrowser user " +
            value +
            "\nBrowser password " +
            keys.browser,
        );
    } else if (command === "serve") {
      const port = Number(value ?? 8787);
      check(Number.isInteger(port) && port > 0 && port < 65536);
      const config = workConfig(store);
      const identity = config
        ? new WorkIdentity(store, process.env.GKE_TEAM_OAUTH_SECRET ?? "")
        : undefined;
      const server = teamServer(store, undefined, identity);
      server.listen(port, "127.0.0.1");
      await once(server, "listening");
      console.log(
        config
          ? "Team connector listening behind the configured HTTPS proxy."
          : "Team connector listening at http://127.0.0.1:" + port + "/mcp",
      );
      await once(server, "close");
    } else if (command === "import" && value) {
      const as = option("--as");
      if (!as) throw new ImportError("gke team import needs --as USER, an active contributor.");
      const authorsFile = option("--authors");
      const authors = authorsFile
        ? (JSON.parse(readFileSync(path.resolve(authorsFile), "utf8")) as Record<string, string>)
        : undefined;
      if (authors) check(Object.values(authors).every((name) => typeof name === "string"));
      const result = importNotes(store, operator, value, {
        as,
        authors,
        apply: args.includes("--apply"),
      });
      console.log(JSON.stringify(result, null, 2));
      if (result.mode === "preview")
        console.log("Preview only. Nothing was written. Re-run with --apply to import.");
    } else if (command === "withdraw" && value) store.withdraw(operator, value);
    else if (command === "block" && value !== undefined) store.policy(operator, value);
    else if (command === "pause" || command === "resume")
      store.pause(operator, command === "pause");
    else if (command === "stats") {
      const exclude = args.flatMap((arg, at) =>
        arg === "--exclude" && at > 1 ? [args[at + 1]] : [],
      );
      check(exclude.every((name) => name && validUser(name)));
      console.log(JSON.stringify(teamStats(store, exclude)));
    } else if (command === "audit") {
      store.maintain();
      console.log(
        JSON.stringify(store.db.prepare("SELECT * FROM audit ORDER BY at DESC LIMIT 100").all()),
      );
    } else throw new Error(help);
    return 0;
  } finally {
    store.db.close();
  }
}

function openInBrowser(url: string) {
  const [cmd, cmdArgs] =
    process.platform === "darwin"
      ? ["open", [url]]
      : process.platform === "win32"
        ? ["rundll32", ["url.dll,FileProtocolHandler", url]]
        : ["xdg-open", [url]];
  spawn(cmd, cmdArgs, { stdio: "ignore", detached: true })
    .on("error", () => {})
    .unref();
}

function describe(report: SyncReport) {
  const at = new Date().toISOString();
  // A replaced note is removed and rewritten at the same path in one pass.
  const replaced = new Set(report.written.filter((file) => report.removed.includes(file)));
  for (const file of report.removed)
    if (!replaced.has(file)) console.log(at + " removed " + file + " (no longer active)");
  for (const file of report.written)
    console.log(at + (replaced.has(file) ? " replaced " : " updated ") + file);
  for (const item of report.proposed)
    console.log(at + " approve to share " + item.file + ": " + item.reviewUrl);
  for (const file of report.shared) console.log(at + " shared " + file);
  for (const item of report.declined)
    console.log(at + " not shared " + item.file + " (" + item.state + "); edit it to try again");
  for (const file of report.conflicts)
    console.log(at + " kept your edit; the team's newer text is in " + file);
}

// Runs on a member's own computer. Uses only that member's MCP bearer.
async function obsidian(vault: string, args: string[]) {
  const option = (name: string) => {
    const at = args.indexOf(name);
    return at > 1 ? args[at + 1] : undefined;
  };
  const url = (option("--url") ?? "http://127.0.0.1:8787").replace(/\/+$/, "");
  const parsed = new URL(url);
  if (
    !(
      parsed.protocol === "https:" ||
      (parsed.protocol === "http:" && parsed.hostname === "127.0.0.1")
    ) ||
    parsed.pathname !== "/" ||
    parsed.search
  )
    throw new ImportError("--url must be https://HOST or http://127.0.0.1:PORT, without a path.");
  const bearer = process.env.GKE_TEAM_BEARER ?? "";
  if (!bearer || /\s/.test(bearer))
    throw new ImportError("Set GKE_TEAM_BEARER to your own team MCP bearer.");
  const seconds = Number(option("--interval") ?? 20);
  check(Number.isInteger(seconds) && seconds >= 5 && seconds <= 3600);
  const settle = Number(option("--settle") ?? 60);
  check(Number.isInteger(settle) && settle >= 0 && settle <= 3600);
  const shareFolder = option("--share-folder")?.replace(/\/+$/, "");
  if (
    args.includes("--share-folder") &&
    (!shareFolder || shareFolder.startsWith("-") || !safeRelative(shareFolder))
  )
    throw new ImportError("--share-folder must be a plain folder inside the vault, such as team.");
  const sync = new ObsidianSync({
    vault,
    url,
    bearer,
    shareFolder,
    settleMs: settle * 1000,
    open: args.includes("--no-open") ? undefined : openInBrowser,
  });
  if (args.includes("--once")) {
    describe(await sync.tick());
    return 0;
  }
  let stopping = false;
  process.once("SIGINT", () => (stopping = true));
  process.once("SIGTERM", () => (stopping = true));
  console.log("Syncing " + vault + " with " + url + " every " + seconds + " s. Stop with Ctrl+C.");
  console.log(
    "New notes are proposed only " +
      (shareFolder ? "from " + shareFolder + "/ or " : "") +
      "with share: true in their frontmatter; other notes stay on this computer.",
  );
  while (!stopping) {
    try {
      describe(await sync.tick());
    } catch (error) {
      console.error(new Date().toISOString() + " sync paused: " + (error as Error).message);
    }
    for (let waited = 0; waited < seconds && !stopping; waited++)
      await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  return 0;
}
