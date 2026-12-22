---
tags: [runbook, backup]
created: 2026-06-12
aliases: [restore, disaster recovery]
---
# Restore database from backup

Current procedure. The older [[Restore database from backup v1]] is wrong in several places.

Run `scripts/restore.sh <timestamp>` or follow the steps by hand:

1. `systemctl stop pannier`.
2. Download `db/pannier-<timestamp>.db.gz` from the bucket `tern-backups` and check its SHA-256 against the `.sha256` file next to it.
3. `gunzip`, then run `sqlite3 restored.db "PRAGMA integrity_check;"` — must print `ok`.
4. Move the current `pannier.db`, `pannier.db-wal` and `pannier.db-shm` into `/var/lib/pannier/broken-<date>/`, then copy `restored.db` to `pannier.db`.
5. **Reapply erasures**: run `npm run reapply-erasures`, which reads `erasure_log.csv` (kept outside the database) and blanks those people again.
6. `systemctl start pannier`, wait for `/healthz`, compare `SELECT count(*) FROM booking` to the expected number.

Time needed: about 12 minutes for a 38 MB database. The test drill is described in [[Probar la copia de seguridad]].

## Notes
- Which backups exist for how long: [[Database backup retention]].
- The outbox may resend a reminder for bookings in the hour before the failure; that is expected ([[Transactional outbox]]).
