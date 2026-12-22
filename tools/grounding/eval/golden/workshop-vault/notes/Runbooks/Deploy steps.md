---
tags: [runbook, deploy]
created: 2026-06-09
aliases: [how to deploy, release steps]
---
# Deploy steps

Replaces [[Deploy steps old]]. Release directories with a symlink swap, run by systemd.

## Before
- Working tree clean, tests green: `npm test` (about 25 s).
- Tag the commit: `git tag rel-2026-12-21-1`.

## Steps
1. `scripts/deploy.sh rel-2026-12-21-1` does the following on the server:
   1. unpack into `/opt/pannier/releases/2026-12-21-1/`;
   2. `npm ci --omit=dev` inside it;
   3. run pending SQL migrations (`npm run migrate`), which take a backup copy first;
   4. repoint the symlink `/opt/pannier/current` atomically (`ln -sfn` then `mv -T`);
   5. `systemctl restart pannier`.
2. Wait for `GET /healthz` to return 200 with the new `build` string; the script polls for 30 s.
3. Smoke test: open the slot list for tomorrow and create then cancel a test booking.

## Rollback
Repoint `current` to the previous release directory and restart. Migrations are forward-only, so a release that changed the schema needs [[Restore database from backup]] instead.

## Housekeeping
The last **5** release directories are kept; the script deletes older ones.

Cache header check after deploy: [[Cache TTL static assets]]. Config: [[Config keys reference]].
