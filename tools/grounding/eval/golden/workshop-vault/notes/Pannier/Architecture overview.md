---
tags: [pannier, architecture]
created: 2026-03-02
aliases: [Pannier overview, system map]
---
# Pannier architecture overview

Pannier is the small booking app for Tern Street Cycles. It lets people reserve a repair slot and lets the mechanics see the day's list on a tablet by the bench.

## Moving parts
- **API**: Fastify 4 on Node 22, TypeScript strict mode, listening on port 4310.
- **Database**: one SQLite file, `/var/lib/pannier/pannier.db`, opened in WAL mode (see [[WAL mode notes]]).
- **Uploads**: photos of bikes live under `/var/lib/pannier/uploads`, named by content hash ([[Content addressed uploads]]).
- **Front end**: a plain server-rendered page plus about 40 KB of script. No framework on purpose.
- **Reverse proxy**: Caddy handles TLS and gzip; the app never sees port 443.
- **Host**: one VPS, 2 vCPU, 2 GB RAM, Debian 12.

## Request path
Browser -> Caddy -> Fastify -> `SlotService` -> SQLite. Reminders leave through the outbox ([[Transactional outbox]]).

## Things we decided
- One process, no cluster. The shop gets roughly 40 bookings a day, peaking at 9 per hour on Saturday mornings.
- Nightly backups, see [[Database backup retention]].
- Deploys are release-directory swaps ([[Deploy steps]]).

## Things we have not done
No staging server. Local dev plus a smoke test after deploy is the compromise ([[Local dev setup]]).
