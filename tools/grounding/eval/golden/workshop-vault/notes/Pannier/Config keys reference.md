---
tags: [pannier, config]
created: 2026-05-02
aliases: [env vars, settings]
---
# Config keys reference

All settings come from environment variables read once in `src/config.ts`. Missing required keys stop startup with exit code 78.

| Key | Default | Meaning |
|---|---|---|
| `PANNIER_PORT` | 4310 | listen port |
| `PANNIER_DB_PATH` | /var/lib/pannier/pannier.db | SQLite file |
| `PANNIER_UPLOAD_DIR` | /var/lib/pannier/uploads | photo store |
| `PANNIER_SLOT_LOCK_TTL_S` | 90 | hold on a slot ([[booking_slot_lock]]) |
| `PANNIER_SALT_CURRENT` | required | cookie signing |
| `PANNIER_SALT_PREVIOUS` | empty | accepted during rotation |
| `PANNIER_OUTBOX_POLL_MS` | 15000 | worker poll |
| `PANNIER_OUTBOX_MAX_ATTEMPTS` | 6 | then state `failed` |
| `PANNIER_LOG_LEVEL` | info | pino level |
| `PANNIER_BASE_URL` | none | used in email links |

## Notes
- Values in the systemd unit file override the `.env` file, because the unit uses `EnvironmentFile=` first and `Environment=` after.
- Booleans are the literal `1` or `0`. `true` is rejected on purpose.
- Feature toggles are not environment keys; they live in `flags.json` ([[Feature flags]]).
- The naming style (screaming snake for env) is in [[Naming conventions]].
