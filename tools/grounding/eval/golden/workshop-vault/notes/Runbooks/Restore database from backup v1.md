# Restore database from backup (v1)

**Superseded by [[Restore database from backup]].** Kept to explain old habits; the steps here skip checks.

1. `systemctl stop pannier` (the old pm2 name was `pm2 stop pannier`).
2. Find the file in the bucket `tern-backups` under `db/`.
3. Download it and `gunzip`.
4. `cp restored.db /var/lib/pannier/pannier.db`.
5. Start the service and look at the booking list.

## What was wrong with it
- Left the old `pannier.db-wal` and `pannier.db-shm` files in place, so SQLite could replay frames from the broken database on top of the restored one.
- No integrity check; a truncated download was once restored and nobody noticed until the next morning.
- Erasure requests made after the backup were silently brought back ([[Tombstones for deleted bookings]]).

Use [[Restore database from backup]]. Retention figures: [[Database backup retention]].
