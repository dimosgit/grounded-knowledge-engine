---
tags: [runbook, dev]
created: 2026-06-20
aliases: [dev environment, getting started]
---
# Local dev setup

Replaces [[Local dev setup old]].

1. Node **22.11** or newer (`.nvmrc` pins 22.11.0). Check with `node -v`.
2. `git clone` and `npm ci`.
3. `cp .env.example .env`; the example has harmless values and `PANNIER_PORT=4310`.
4. `npm run seed` creates `./dev.db` with 300 invented bookings across 40 days and 4 invented mechanics. Real data never goes on laptops.
5. `npm run dev` starts the API with a file watcher on **4310**. The outbox worker runs in the same process with `PANNIER_OUTBOX_POLL_MS=2000`.
6. `npm test` runs unit tests and the integration suite against an in-memory database; about 25 seconds.

## Tips
- The SlotWindow tests fail in odd ways if the TypeScript target is lowered; see [[SlotWindow constructor bug]].
- Feature flags are in `flags.json` at the repo root ([[Feature flags]]).
- Deploying is separate: [[Deploy steps]].
