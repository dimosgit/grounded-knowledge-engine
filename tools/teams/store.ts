import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, realpathSync, lstatSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { digest, NoteRepository, type Intent } from "./git.js";

export class Denied extends Error {}
export function check(value: unknown): asserts value {
  if (!value) throw new Denied("Unavailable");
}
export type Role = "reader" | "contributor";
export interface Actor {
  name: string;
  role: Role;
  key: string;
  expires?: number;
  canShare?: boolean;
  channel: "browser" | "mcp";
}
export interface Share extends Intent {
  grantKey: string;
  withdrawnBy?: string;
  created: number;
  expires: number;
  state: string;
  policy: number;
  seal: string;
  revision: string | null;
  title: string;
  replaces: string | null;
}
interface Settings {
  id: string;
  name: string;
  policy: number;
  paused: number;
  epoch: number;
  blocked: string;
}
const day = 86400000;
export const secret = () => randomBytes(32).toString("base64url");
export const validUser = (name: string) => /^[a-zA-Z][a-zA-Z0-9._-]{0,47}$/.test(name);
export function outsideCheckout(root: string) {
  const parent = realpathSync(path.dirname(path.resolve(root)));
  for (let dir = parent; ; dir = path.dirname(dir)) {
    check(!existsSync(path.join(dir, ".git")));
    if (dir === path.dirname(dir)) break;
  }
}
export function initTeam(root: string, name: string) {
  outsideCheckout(root);
  check(/^[\p{L}\d][\p{L}\d ._-]{0,63}$/u.test(name));
  mkdirSync(root, { mode: 0o700 });
  const id = randomUUID();
  new NoteRepository(root, id, true);
  const db = new DatabaseSync(path.join(root, "operations.sqlite"));
  try {
    db.exec(
      "BEGIN IMMEDIATE;" +
        "CREATE TABLE settings(id TEXT PRIMARY KEY,name TEXT,policy INTEGER,paused INTEGER,epoch INTEGER,blocked TEXT);" +
        "CREATE TABLE members(name TEXT PRIMARY KEY,role TEXT,mcp TEXT UNIQUE,browser TEXT UNIQUE,expires INTEGER);" +
        "CREATE TABLE shares(id TEXT PRIMARY KEY,actor TEXT,title TEXT,markdown TEXT,digest TEXT,nonce TEXT,created INTEGER,expires INTEGER,policy INTEGER,seal TEXT,state TEXT,revision TEXT,replaces TEXT,grantKey TEXT,withdrawnBy TEXT);" +
        "CREATE TABLE audit(at INTEGER,actor TEXT,action TEXT,id TEXT,outcome TEXT,revision TEXT);",
    );
    db.prepare("INSERT INTO settings VALUES(?,?,1,0,0,'')").run(id, name);
    db.exec("COMMIT");
  } finally {
    db.close();
  }
}

export class Store {
  readonly db: DatabaseSync;
  constructor(
    readonly root: string,
    readonly now: () => number = Date.now,
  ) {
    const file = path.join(root, "operations.sqlite");
    check(
      existsSync(file) &&
        lstatSync(root).isDirectory() &&
        lstatSync(file).isFile() &&
        !existsSync(path.join(root, ".git")),
    );
    outsideCheckout(root);
    this.db = new DatabaseSync(file);
    this.db.exec("PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL; PRAGMA secure_delete=ON");
  }
  offline() {
    return !!this.db
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='offline'")
      .get();
  }
  settings() {
    const settings = this.db.prepare("SELECT * FROM settings").get() as unknown as Settings;
    check(settings?.id);
    return settings;
  }
  transaction<T>(run: () => T) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = run();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  audit(actor: string, action: string, id = "", outcome = "ok", revision = "") {
    this.db
      .prepare("INSERT INTO audit VALUES(?,?,?,?,?,?)")
      .run(this.now(), actor, action, id, outcome, revision);
  }
  member(operator: string, name: string, role: Role | "revoked", subject?: string) {
    const work = !!this.db
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='work'")
      .get();
    check(work ? role === "revoked" || !!subject : !subject);
    check(
      validUser(name) && validUser(operator) && ["reader", "contributor", "revoked"].includes(role),
    );
    const mcp = secret(),
      browser = secret();
    return this.transaction(() => {
      if (work && subject) {
        const hash = digest(subject);
        const prior = this.db.prepare("SELECT hash FROM subjects WHERE name=?").get(name);
        check(!prior || prior.hash === hash);
        if (!prior) this.db.prepare("INSERT INTO subjects(name,hash) VALUES(?,?)").run(name, hash);
      }
      this.db
        .prepare("INSERT OR REPLACE INTO members VALUES(?,?,?,?,?)")
        .run(name, role, digest(mcp), digest(browser), this.now() + (work ? 30 : 1) * day);
      this.db
        .prepare(
          "UPDATE shares SET state='cancelled',markdown='',title='' WHERE actor=? AND state='awaiting_approval'",
        )
        .run(name);
      this.audit(operator, "membership", name, role);
      return role === "revoked" || work ? undefined : { mcp, browser };
    });
  }
  authenticate(channel: Actor["channel"], token: string): Actor {
    check(!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='work'").get());
    const key = digest(token);
    const row = this.db
      .prepare(
        "SELECT name,role FROM members WHERE " +
          (channel === "browser" ? "browser" : "mcp") +
          "=? AND expires>? AND role IN ('reader','contributor')",
      )
      .get(key, this.now());
    if (!row) {
      this.audit("anonymous", channel, "", "denied");
      throw new Denied();
    }
    return { name: String(row.name), role: row.role as Role, key, channel };
  }
  active(actor: Actor, write = false) {
    const field = actor.channel === "browser" ? "browser" : "mcp";
    check(
      this.db
        .prepare("SELECT 1 FROM members WHERE name=? AND " + field + "=? AND role=? AND expires>?")
        .get(actor.name, actor.key, actor.role, this.now()),
    );
    check(actor.expires === undefined || actor.expires > this.now());
    if (write) check(actor.role === "contributor" && actor.canShare !== false);
  }
  share(id: string) {
    return this.db.prepare("SELECT * FROM shares WHERE id=?").get(id) as unknown as
      Share | undefined;
  }
  all(state: string) {
    return this.db
      .prepare("SELECT * FROM shares WHERE state=? ORDER BY created DESC,id DESC")
      .all(state) as unknown as Share[];
  }
  state(row: Share, state: string, revision = row.revision) {
    this.db
      .prepare("UPDATE shares SET state=?,revision=?,markdown='',title='' WHERE id=?")
      .run(state, revision, row.id);
    this.audit(row.actor, "share", row.id, state, revision ?? "");
  }
  maintain() {
    this.db
      .prepare(
        "UPDATE shares SET state='expired',markdown='',title='' WHERE state='awaiting_approval' AND expires<=?",
      )
      .run(this.now());
    this.db.prepare("DELETE FROM audit WHERE at<?").run(this.now() - 30 * day);
  }
  policy(operator: string, blocked: string) {
    this.transaction(() => {
      this.db.prepare("UPDATE settings SET policy=policy+1,blocked=?").run(blocked);
      this.audit(operator, "policy");
    });
  }
  pause(operator: string, on: boolean) {
    this.transaction(() => {
      this.db.prepare("UPDATE settings SET paused=?").run(Number(on));
      this.audit(operator, on ? "pause" : "resume");
    });
  }
  withdraw(operator: string, id: string) {
    check(validUser(operator));
    this.transaction(() => {
      const row = this.share(id);
      check(row && ["saved", "pending", "superseded"].includes(row.state));
      this.state(row, "withdrawn");
      this.db.prepare("UPDATE shares SET withdrawnBy=? WHERE id=?").run(operator, id);
      this.db.exec("UPDATE settings SET epoch=epoch+1");
      this.audit(operator, "withdraw", id);
    });
  }
}
