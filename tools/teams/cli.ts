import { userInfo } from "node:os";
import { once } from "node:events";
import path from "node:path";
import { readFileSync } from "node:fs";
import { check, initTeam, Store, type Role, validUser } from "./store.js";
import { validateConfig, installWork, workConfig, WorkIdentity } from "./identity.js";
import { copyTeam, inspectTeam } from "./operations.js";
import { privateDestination, replicate } from "./replica.js";
import { teamServer } from "./server.js";

const help =
  "gke team init DIR NAME\n" +
  "gke team init-work DIR NAME < work-config.json\n" +
  "gke team link DIR USER reader|contributor < subject-file\n" +
  "gke team member DIR USER reader|contributor|revoked\n" +
  "gke team serve DIR [PORT]\n" +
  "gke team pause|resume|audit|stats|doctor DIR\n" +
  "gke team backup|restore DIR NEW_DIRECTORY\n" +
  "gke team replicate DIR --confirm-private [--watch SECONDS] < destination.json\n" +
  "gke team block DIR PHRASE\n" +
  "gke team withdraw DIR NOTE_ID";

export async function runTeam(args: string[]) {
  try {
    return await execute(args);
  } catch {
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
        // reaches the team server. Failures are reported and retried; the
        // replica keeps its last verified commit meanwhile.
        const seconds = Number(watch);
        check(Number.isInteger(seconds) && seconds >= 5 && seconds <= 3600);
        let stopping = false;
        const stop = () => (stopping = true);
        process.once("SIGINT", stop);
        process.once("SIGTERM", stop);
        console.log("Copying approved notes every " + seconds + " s. Stop with Ctrl+C.");
        while (!stopping) {
          try {
            const result = await replicate(store, operator, target);
            if (result.changed)
              console.log(new Date().toISOString() + " copied " + result.activeNotes + " notes");
          } catch {
            console.error(
              new Date().toISOString() +
                " copy skipped: team paused, destination changed or unreachable; retrying",
            );
          }
          for (let waited = 0; waited < seconds && !stopping; waited++)
            await new Promise((resolve) => setTimeout(resolve, 1000));
        }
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
    } else if (command === "withdraw" && value) store.withdraw(operator, value);
    else if (command === "block" && value !== undefined) store.policy(operator, value);
    else if (command === "pause" || command === "resume")
      store.pause(operator, command === "pause");
    else if (command === "audit" || command === "stats") {
      store.maintain();
      const query =
        command === "audit"
          ? "SELECT * FROM audit ORDER BY at DESC LIMIT 100"
          : "SELECT COUNT(*) AS colleague_citations, COUNT(DISTINCT a.actor) AS readers FROM audit a JOIN shares s ON s.id=a.id WHERE a.action='cite' AND a.actor<>s.actor AND a.at>=?";
      console.log(
        JSON.stringify(
          store.db.prepare(query).all(...(command === "audit" ? [] : [store.now() - 7 * 86400000])),
        ),
      );
    } else throw new Error(help);
    return 0;
  } finally {
    store.db.close();
  }
}
