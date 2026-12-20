# Operating the colleague-sharing pilot

**Synthetic data only.** The [local walkthrough](team-sharing.md) needs no network service. This guide covers an optional work identity provider, an HTTPS reverse proxy and a separate private Git replica. The automated tests use simulated provider responses and temporary Git repositories. No live tenant, host or client has been certified.

## Prepare a work instance

Use a dedicated unprivileged service account, one team per instance, a persistent local filesystem and a fresh directory outside Git. Keep the directory, OAuth credentials, subject files, test observations and backups off the application host's public web root and out of every source checkout. Give the service account exclusive filesystem access. Do not mount the team data into an assistant workspace.

Install the reviewed tarball in a private prefix or use `node scripts/gke.mjs` after building. Record the artifact checksum and Node version. Use the same artifact for recovery. The examples below use the installed `gke` command.

### OAuth contract

The work instance is an [MCP protected resource](https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization). Configure a single HTTPS issuer with [token introspection](https://www.rfc-editor.org/rfc/rfc7662), an authorization endpoint and a token endpoint on the issuer origin. Configure a separate HTTPS origin for each team. Provide the following JSON to the operator command over standard input. The addresses below are fictional.

```json
{
  "origin": "https://team.example.invalid",
  "issuer": "https://identity.example.invalid",
  "authorizationEndpoint": "https://identity.example.invalid/authorize",
  "tokenEndpoint": "https://identity.example.invalid/token",
  "introspectionEndpoint": "https://identity.example.invalid/introspect",
  "clientId": "team-review"
}
```

- Register a dedicated server-side review client. Permit HTTP Basic client authentication for token exchange and introspection, an exact redirect to `https://team.example.invalid/oauth/callback`, authorization code with S256 PKCE, resource `https://team.example.invalid/review` and scope `team.approve`. Supply `GKE_TEAM_OAUTH_SECRET` to the server through the service manager. Keep secrets out of JSON, shell history, browser links and client configuration.
- Register or allow each MCP client separately with the issuer. The issuer must support that client's registration and callback behavior, authorization code with PKCE and the resource parameter. Grant `team.read` for `https://team.example.invalid/mcp`. Contributors also need `team.share`. Only the browser client may receive approval grants.
- Introspection must return `active`, `iss`, a single matching `aud`, stable human `sub`, `exp`, space-delimited `scope` and a matching `client_id` for the review client. The same person must have the same subject across clients. Disallow application-only grants. Do not substitute emails or token claims supplied by the caller.
- The service introspects each token on use. Browser sessions last at most ten minutes in memory. The issuer and MCP client own token renewal. A member can have one local alias per subject. Link it using the exact issuer subject on stdin. The database stores a hash of the subject. Aliases appear in citations and Git. Never reuse them for another person. Renew mappings after 30 days. Remapping rotates the local grant and cancels open previews.

```sh
gke team init-work "$TEAM" "Example Operations" < "$INPUTS/work-config.json"
gke team link "$TEAM" Jordan contributor < "$INPUTS/team-subject.txt"
gke team doctor "$TEAM"
gke team serve "$TEAM" 8787
```

Work mode rejects pilot credentials. `gke team member "$TEAM" Jordan revoked` removes local access. Revocation at the issuer stops future authenticated requests. An approved outbox item remains authorized by the local grant until it expires, is rotated or is revoked. For urgent removal, pause writes and revoke the local member as well. A commit already accepted by Git may need withdrawal.

### Hosting and connection

Bind the team's HTTPS virtual host to a private network. Use a same-host reverse proxy with TLS and an allowlist of routes. Preserve the canonical Host, Origin and Authorization headers. Reject unknown hosts. Disable caching, request-body logging, credential logging and URL logging, especially for review paths and callback queries. Never trust a forwarded identity header. Keep the backend on IPv4 loopback. Restrict other users and processes on that host.

Example Caddy site for an isolated test environment with private DNS and managed certificates. Adapt the origin to the registration before use.

```caddyfile
team.example.invalid {
    @team path /mcp /health /connect /review/* /oauth/callback /.well-known/oauth-protected-resource /.well-known/oauth-protected-resource/mcp
    reverse_proxy @team 127.0.0.1:8787
    respond 404
}
```

An example service manager unit follows. Provision the runtime directory, executable and credential source first. The service must be able to run Git. Install the package outside user home directories for this example.

```ini
[Unit]
Description=Team knowledge service
After=network-online.target

[Service]
User=gke
Group=gke
UMask=0077
EnvironmentFile=/etc/gke/team.env
ExecStart=/opt/gke/bin/gke team serve /var/lib/gke/team 8787
Restart=on-failure
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=/var/lib/gke/team

[Install]
WantedBy=multi-user.target
```

Check `/.well-known/oauth-protected-resource/mcp` and confirm the exact origin and issuer. Visit `/connect` for [Codex](https://learn.chatgpt.com/docs/extend/mcp?surface=cli) and [Claude Code](https://code.claude.com/docs/en/mcp) commands in an isolated profile. No command automatically edits client settings. Check authenticated `/health` for role, empty corpus, pause state, revision and verification time. An absent credential or rejected token requires a fresh login or a check of the subject mapping. A service error requires checking issuer reachability, storage and writer ownership.

## Private replica

The service-owned bare Git repository remains authoritative. **Replication is an explicit, one-way operator action.** The server never schedules or triggers it. A replica has its own history and is unsuitable for restoring receipts. It is also a separate access boundary. Everyone with repository access can read the entire export and its history, regardless of subsequent team membership.

Provision a dedicated empty private GitHub repository without a README, other branches or tags. Prevent visibility changes, forks, independent writers, automatic publishing and unapproved integrations. Verify access before each export. A visibility check cannot prevent concurrent or subsequent administrative changes. Supply a short-lived repository-scoped token with metadata read and contents write access only to the operator process via `GKE_TEAM_REPLICA_TOKEN`. Use a separate input file containing the numeric repository ID as a string, exact full name and the human operator's Git alias.

```json
{ "id": "42", "repository": "example/notes", "author": "Jordan" }
```

**Bitbucket Cloud** works the same way. Create an empty private repository and a repository access token with contents read and write. Use `"provider": "bitbucket"`, the workspace and repository slug, and the repository UUID with braces as `id`, for example `{ "provider": "bitbucket", "id": "{0f8e7d6c-5b4a-4392-8170-6f5e4d3c2b1a}", "repository": "example-team/notes", "author": "Jordan" }`. The command checks that the repository is private, not a fork and still has that UUID. The token goes only to `bitbucket.org` as a Git header, never into a URL.

Only after explicit approval to transmit the active notes, the operator can run `gke team replicate "$TEAM" --confirm-private < "$INPUTS/team-destination.json"`. The command checks [repository metadata](https://docs.github.com/en/rest/repos/repos#get-a-repository), binds the destination to the team store, verifies the active file digests and receipts, and builds an independent tree. It refuses unexpected refs or divergence. Keep the token out of the server environment. A lost acknowledgment can be retried against the recorded commit. No automatic force-push or history repair is provided.

Add `--watch SECONDS` (5–3600) to keep copying: the command stays running, checks every interval and pushes only when approved notes changed. Run it as its own operator process, so the token never reaches the team server. If the team is paused or the destination is unreachable or changed, it reports that and retries, and the destination keeps its last verified commit.

A withdrawal takes effect locally first. Restrict replica access immediately during an incident. The next approved export drops withdrawn and superseded files from the active tree. Previous commits, clones, backups and previously delivered answers remain. Escalate any required history removal to the named repository and privacy owners.

## Backup and recovery

1. Run `gke team pause "$TEAM"`, stop the service and stop replication jobs. Check `gke team doctor "$TEAM"`. Resolve conflicts and account for pending actions. Do not change membership or settings while copying.
2. Run `gke team backup "$TEAM" "$NEW_BACKUP"` into a fresh private directory. Protect and encrypt this directory as sensitive data. It includes operational records, possible pending content and Git history. An offline backup cannot be served directly.
3. Rehearse `gke team restore "$NEW_BACKUP" "$NEW_TEAM"` into a new private location. Check `gke team doctor "$NEW_TEAM"`. The restored store starts paused, invalidates existing credentials and cancels unapproved drafts. Restore uses the configured mode and preserves subject bindings.
4. Reconcile all withdrawals, membership changes and approvals since the backup against independent operator records. Revoke any compromised grants at the issuer. Never expose a stale backup. Reprovision members, check an approved citation and a denied ID, then resume only the intended instance with `gke team resume "$NEW_TEAM"`. Reconcile pending receipts before initiating new shares. Never serve two copies concurrently.

Before upgrading, run the same recovery rehearsal with the candidate artifact in isolation. There is no automated schema migration or downgrade policy. Keep the previous artifact and complete backup. Run `npm run test:teams`, `npm run eval:teams`, the [client routing exercise](team-sharing.md#verification-and-release-gates) and a second-operator rehearsal before considering real data.
