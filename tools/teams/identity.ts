import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { digest } from "./git.js";
import { type Actor, check, Denied, secret, Store } from "./store.js";

export interface WorkConfig {
  origin: string;
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  introspectionEndpoint: string;
  clientId: string;
}

export function validateConfig(value: WorkConfig) {
  const keys = [
    "origin",
    "issuer",
    "authorizationEndpoint",
    "tokenEndpoint",
    "introspectionEndpoint",
    "clientId",
  ];
  check(
    value &&
      Object.keys(value).length === keys.length &&
      keys.every((k) => Object.hasOwn(value, k)),
  );
  for (const field of [
    value.origin,
    value.issuer,
    value.authorizationEndpoint,
    value.tokenEndpoint,
    value.introspectionEndpoint,
  ]) {
    check(typeof field === "string" && field.startsWith("https://"));
    let url: URL;
    try {
      url = new URL(field);
    } catch {
      throw new Denied();
    }
    check(!url.username && !url.password && !url.search && !url.hash && url.origin !== "null");
    if (field === value.origin) check(field === url.origin);
    else check(url.origin === new URL(value.issuer).origin);
  }
  check(
    value.origin !== new URL(value.issuer).origin && /^[a-zA-Z0-9._-]{1,128}$/.test(value.clientId),
  );
  return value;
}

export function installWork(store: Store, config: WorkConfig) {
  validateConfig(config);
  store.transaction(() => {
    check(
      !store.db.prepare("SELECT 1 FROM members").get() &&
        !store.db.prepare("SELECT 1 FROM shares").get(),
    );
    store.db.exec(
      "CREATE TABLE work(config TEXT NOT NULL); CREATE TABLE subjects(name TEXT PRIMARY KEY,hash TEXT UNIQUE NOT NULL)",
    );
    store.db.prepare("INSERT INTO work VALUES(?)").run(JSON.stringify(config));
  });
}

export function workConfig(store: Store) {
  if (!store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='work'").get())
    return;
  const value = store.db.prepare("SELECT config FROM work").get();
  check(value);
  return validateConfig(JSON.parse(String(value.config)));
}

function cookie(req: IncomingMessage, name: string) {
  return req.headers.cookie
    ?.split(/;\s*/)
    .find((v) => v.startsWith(name + "="))
    ?.slice(name.length + 1);
}
function redirect(res: ServerResponse, url: string, cookies: string[]) {
  res.writeHead(303, { Location: url, "Set-Cookie": cookies });
  res.end();
}
const attributes = "; Secure; HttpOnly; SameSite=Lax; Path=/; Max-Age=";
const flowCookie = "__Host-gke-flow";
const sessionCookie = "__Host-gke-review";
interface Pending {
  key: string;
  verifier: string;
  path: string;
  expires: number;
}
interface Session {
  token: string;
  expires: number;
}

// Resource server for a pre-registered OAuth tenant. Only opaque, random handles
// reach the browser. Flow and review tokens die with the process.
export class WorkIdentity {
  private readonly flows = new Map<string, Pending>();
  private readonly sessions = new Map<string, Session>();
  readonly config: WorkConfig;
  constructor(
    private store: Store,
    private clientSecret: string,
    private request: typeof fetch = fetch,
  ) {
    const config = workConfig(store);
    check(config && clientSecret);
    this.config = config;
  }
  metadata() {
    return {
      resource: this.config.origin + "/mcp",
      authorization_servers: [this.config.issuer],
      scopes_supported: ["team.read", "team.share"],
      bearer_methods_supported: ["header"],
    };
  }
  private async post(url: string, fields: Record<string, string>) {
    const basic = Buffer.from(
      encodeURIComponent(this.config.clientId) + ":" + encodeURIComponent(this.clientSecret),
    ).toString("base64");
    const response = await this.request(url, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(5000),
      headers: { authorization: "Basic " + basic, accept: "application/json" },
      body: new URLSearchParams(fields),
    });
    if (!response.ok) throw new Denied();
    return (await response.json()) as Record<string, unknown>;
  }
  private async identify(token: string, channel: Actor["channel"]) {
    check(token && token.length <= 8192);
    const claims = await this.post(this.config.introspectionEndpoint, {
      token,
      token_type_hint: "access_token",
    });
    const browser = channel === "browser";
    const expected = this.config.origin + (browser ? "/review" : "/mcp");
    const scopes = typeof claims.scope === "string" ? claims.scope.split(" ") : [];
    const now = this.store.now() / 1000;
    check(
      claims.active === true &&
        claims.iss === this.config.issuer &&
        (claims.aud === expected ||
          (Array.isArray(claims.aud) && claims.aud.length === 1 && claims.aud[0] === expected)) &&
        typeof claims.sub === "string" &&
        claims.sub &&
        typeof claims.exp === "number" &&
        claims.exp > now &&
        (claims.nbf === undefined || (typeof claims.nbf === "number" && claims.nbf <= now)),
    );
    if (browser)
      check(claims.client_id === this.config.clientId && scopes.includes("team.approve"));
    else check(scopes.includes("team.read") && claims.client_id !== this.config.clientId);
    const row = this.store.db
      .prepare(
        "SELECT m.* FROM members m JOIN subjects s ON m.name=s.name WHERE s.hash=? AND m.role IN ('reader','contributor') AND m.expires>?",
      )
      .get(digest(claims.sub), this.store.now());
    check(row);
    const actor: Actor = {
      name: String(row.name),
      role: row.role as Actor["role"],
      key: String(row[channel]),
      channel,
      expires: Number(claims.exp) * 1000,
      canShare: browser || scopes.includes("team.share"),
    };
    this.store.active(actor, browser);
    return actor;
  }
  async mcp(token: string) {
    return this.identify(token, "mcp");
  }
  private prune() {
    const now = this.store.now();
    for (const [key, value] of this.flows) if (value.expires <= now) this.flows.delete(key);
    for (const [key, value] of this.sessions) if (value.expires <= now) this.sessions.delete(key);
  }
  private get callbackUrl() {
    return this.config.origin + "/oauth/callback";
  }
  async review(req: IncomingMessage, res: ServerResponse) {
    this.prune();
    const id = cookie(req, sessionCookie);
    const session = id ? this.sessions.get(id) : undefined;
    if (session) {
      try {
        return await this.identify(session.token, "browser");
      } catch (error) {
        this.sessions.delete(id!);
        if (!(error instanceof Denied)) throw error;
      }
    }
    check(req.method === "GET" && /^\/review\/[a-f0-9-]{36}$/.test(req.url ?? ""));
    // Only an existing share starts a sign-in, so made-up ids hold no slots.
    // One review link holds at most 16 flows, so a flood through it only
    // displaces sign-ins for that same share; when the whole table is full,
    // the oldest flow gives way instead of refusing every new sign-in.
    check(this.store.share(req.url!.slice("/review/".length)) !== undefined);
    const sameLink = [...this.flows].filter(([, flow]) => flow.path === req.url);
    if (sameLink.length >= 16) this.flows.delete(sameLink[0][0]);
    else if (this.flows.size >= 256) this.flows.delete(this.flows.keys().next().value!);
    const state = secret(),
      verifier = secret(),
      key = secret();
    this.flows.set(state, { key, verifier, path: req.url!, expires: this.store.now() + 300000 });
    const url = new URL(this.config.authorizationEndpoint);
    url.search = new URLSearchParams({
      response_type: "code",
      client_id: this.config.clientId,
      redirect_uri: this.callbackUrl,
      resource: this.config.origin + "/review",
      scope: "team.approve",
      state,
      code_challenge_method: "S256",
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    }).toString();
    redirect(res, url.href, [flowCookie + "=" + key + attributes + "300"]);
  }
  async callback(req: IncomingMessage, res: ServerResponse) {
    this.prune();
    check(req.method === "GET" && this.sessions.size < 256);
    const query = new URL(req.url!, this.config.origin).searchParams;
    const state = query.get("state"),
      code = query.get("code");
    check(
      state &&
        code &&
        !query.has("error") &&
        query.getAll("state").length === 1 &&
        query.getAll("code").length === 1 &&
        (!query.has("iss") || query.get("iss") === this.config.issuer),
    );
    const flow = this.flows.get(state);
    check(flow && cookie(req, flowCookie) === flow.key);
    this.flows.delete(state);
    const response = await this.post(this.config.tokenEndpoint, {
      grant_type: "authorization_code",
      code,
      redirect_uri: this.callbackUrl,
      code_verifier: flow.verifier,
      resource: this.config.origin + "/review",
    });
    const token = response.access_token;
    check(typeof token === "string" && String(response.token_type).toLowerCase() === "bearer");
    const actor = await this.identify(token, "browser");
    const id = secret();
    this.sessions.set(id, { token, expires: Math.min(actor.expires!, this.store.now() + 600000) });
    redirect(res, flow.path, [
      flowCookie + "=" + attributes + "0",
      sessionCookie + "=" + id + attributes + "600",
    ]);
  }
}
