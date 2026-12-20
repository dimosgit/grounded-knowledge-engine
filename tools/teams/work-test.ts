import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, mkdirSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { once } from "node:events";
import { request, type IncomingHttpHeaders } from "node:http";
import path from "node:path";
import { Store, initTeam, secret, Denied } from "./store.js";
import { installWork, validateConfig, WorkIdentity } from "./identity.js";
import { teamServer } from "./server.js";

const tmp = mkdtempSync(path.join(tmpdir(), "gke-work-"));
const issuer = "https://login.example.invalid";
const origin = "https://team.example.invalid";
const config = {
  origin,
  issuer,
  clientId: "review-client",
  authorizationEndpoint: issuer + "/authorize",
  tokenEndpoint: issuer + "/token",
  introspectionEndpoint: issuer + "/introspect",
};
const dir = path.join(tmp, "state");
const subject = secret(),
  browser = secret(),
  bearer = secret(),
  second = secret(),
  password = secret();
let now = Date.now();
initTeam(dir, "Work pilot");
const store = new Store(dir, () => now);
installWork(store, config);
const claims = {
  iss: issuer,
  sub: subject,
  active: true,
  scope: "team.read team.share",
  aud: origin + "/mcp",
  client_id: "assistant",
  exp: Math.floor(now / 1000) + 3600,
};
const tokens = new Map<string, Record<string, unknown>>([
  [bearer, claims],
  [second, { ...claims, scope: "team.read" }],
  [
    browser,
    { ...claims, aud: origin + "/review", client_id: config.clientId, scope: "team.approve" },
  ],
]);
let challenge = "";
const provider: typeof fetch = async (url, init) => {
  assert.equal(init?.redirect, "error");
  assert.equal(
    new Headers(init?.headers).get("authorization"),
    "Basic " + Buffer.from(config.clientId + ":" + password).toString("base64"),
  );
  const body = init?.body as URLSearchParams;
  if (url === config.introspectionEndpoint)
    return Response.json(tokens.get(body.get("token")!) ?? { active: false });
  assert.equal(url, config.tokenEndpoint);
  assert.equal(body.get("redirect_uri"), origin + "/oauth/callback");
  assert.equal(body.get("resource"), origin + "/review");
  assert.equal(body.get("code"), "test-code");
  assert.equal(
    createHash("sha256").update(body.get("code_verifier")!).digest("base64url"),
    challenge,
  );
  return Response.json({ token_type: "Bearer", access_token: browser });
};
const work = new WorkIdentity(store, password, provider);
const server = teamServer(store, undefined, work);
server.listen(0, "127.0.0.1");
await once(server, "listening");
const addr = server.address();
assert.ok(addr && typeof addr !== "string");
const port = addr.port;
function send(url: string, headers: Record<string, string> = {}, body?: string) {
  return new Promise<{ status: number; headers: IncomingHttpHeaders; body: string }>(
    (resolve, reject) => {
      const req = request(
        {
          hostname: "127.0.0.1",
          port,
          path: url,
          method: body ? "POST" : "GET",
          headers: { host: new URL(origin).host, ...headers },
        },
        (res) => {
          let text = "";
          res.setEncoding("utf8");
          res.on("data", (chunk) => (text += chunk));
          res.on("end", () =>
            resolve({ status: res.statusCode!, headers: res.headers, body: text }),
          );
        },
      );
      req.on("error", reject);
      req.end(body);
    },
  );
}
async function rpc(name: string, args: object, token = bearer) {
  const res = await send(
    "/mcp",
    { authorization: "Bearer " + token, "content-type": "application/json" },
    JSON.stringify({
      jsonrpc: "2.0",
      method: "tools/call",
      id: 2,
      params: { name, arguments: args },
    }),
  );
  assert.equal(res.status, 200);
  return JSON.parse(res.body).result;
}
try {
  const checkout = path.join(tmp, "checkout");
  mkdirSync(path.join(checkout, ".git"), { recursive: true });
  symlinkSync(checkout, path.join(tmp, "link"));
  assert.throws(() => initTeam(path.join(tmp, "link", "team"), "Example"), Denied);
  assert.throws(
    () => validateConfig({ ...config, tokenEndpoint: "https://other.invalid/token" }),
    Denied,
  );
  assert.throws(() => validateConfig({ ...config, origin: "http://example.invalid" }), Denied);
  assert.throws(() => teamServer(store), Denied);
  assert.throws(() => store.member("Admin", "Alice", "reader"), Denied);
  assert.throws(() => store.authenticate("mcp", bearer), Denied);
  assert.equal((await send("/mcp")).status, 401);
  const connect = await send("/connect");
  assert.ok(connect.body.includes("codex mcp login") && connect.body.includes("claude mcp add"));
  assert.ok(!connect.body.includes(subject) && !connect.body.includes("Work pilot"));
  const meta = await send("/.well-known/oauth-protected-resource/mcp");
  assert.equal(JSON.parse(meta.body).resource, origin + "/mcp");
  assert.equal((await send("/health", { authorization: "Bearer " + bearer })).status, 401);
  store.member("Admin", "Alice", "contributor", subject);
  assert.throws(() => store.member("Admin", "Alice", "contributor", "another"), Denied);
  assert.equal((await send("/health", { authorization: "Bearer " + browser })).status, 401);
  for (const override of [
    { active: false },
    { iss: "other" },
    { aud: "other" },
    { exp: 1 },
    { nbf: now },
    { scope: "team.share" },
    { client_id: config.clientId },
  ]) {
    const value = secret();
    tokens.set(value, { ...claims, ...override });
    await assert.rejects(work.mcp(value), Denied);
  }
  const args = { title: "Launch date", draft: "The launch date is the first Tuesday." };
  assert.ok((await rpc("team_share_preview", args, second)).isError);
  const preview = (await rpc("team_share_preview", args)).structuredContent;
  assert.equal(preview.reviewUrl, origin + "/review/" + preview.id);
  const review = new URL(preview.reviewUrl).pathname;
  // Made-up review ids start no sign-in, and a flood of real ones evicts the
  // oldest flows instead of locking out the next person.
  assert.equal((await send("/review/00000000-0000-4000-8000-000000000000")).status, 403);
  for (let i = 0; i < 300; i++) assert.equal((await send(review)).status, 303);
  const start = await send(review);
  const auth = new URL(start.headers.location!);
  assert.equal(auth.origin, issuer);
  challenge = auth.searchParams.get("code_challenge")!;
  assert.equal(auth.searchParams.get("code_challenge_method"), "S256");
  const callback = "/oauth/callback?code=test-code&state=" + auth.searchParams.get("state");
  const cookie = start.headers["set-cookie"]![0].split(";")[0];
  assert.equal((await send(callback)).status, 403);
  const signed = await send(callback, { cookie });
  assert.equal(signed.headers.location, review);
  assert.equal((await send(callback, { cookie })).status, 403);
  assert.ok(signed.headers["set-cookie"]![1].includes("Secure; HttpOnly"));
  const session = signed.headers["set-cookie"]![1].split(";")[0];
  const page = await send(review, { cookie: session });
  assert.ok(page.body.includes(args.draft));
  assert.ok(!page.body.includes(browser));
  const csrf = page.body.match(/name="token" value="(\w+)"/)?.[1];
  assert.ok(csrf);
  const headers = { cookie: session, origin, "content-type": "application/x-www-form-urlencoded" };
  assert.equal((await send(review, headers, "action=approve&token=" + csrf)).status, 200);
  const received = (await rpc("team_share_status", { id: preview.id })).structuredContent;
  assert.equal(received.state, "searchable");
  tokens.delete(bearer);
  assert.equal((await send("/health", { authorization: "Bearer " + bearer })).status, 401);
  assert.equal((await send("/health", { authorization: "Bearer " + second })).status, 200);
  tokens.delete(browser);
  assert.equal((await send(review, { cookie: session })).status, 303);
  store.member("Admin", "Alice", "revoked");
  await assert.rejects(work.mcp(second), Denied);
  now += 310000;
  assert.equal((await send(callback, { cookie })).status, 403);
  const audit = JSON.stringify(store.db.prepare("SELECT * FROM audit").all());
  for (const v of [session, subject, password, browser, bearer, csrf, args.title])
    assert.ok(!audit.includes(v));
  console.log(
    "Team OAuth simulation passed. Discovery, scopes, PKCE, approval, token replacement, revocation and storage boundaries verified.",
  );
} finally {
  server.close();
  await once(server, "close");
  store.db.close();
  rmSync(tmp, { recursive: true, force: true });
}
