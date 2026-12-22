# When does SQLite stop being enough?

Pannier runs on SQLite in WAL mode ([[WAL mode notes]]). Someone from the wider cooperative network asked whether we should move to Postgres "before it hurts".

## Where we are now
- Database file about 38 MB after 18 months of bookings.
- Writes: roughly 40 booking inserts a day plus outbox updates.
- One process, so no write contention to speak of.

## Arguments for staying
- Backup is a file copy plus `sqlite3 .backup` ([[Database backup retention]]).
- No second service to patch.
- The restore runbook is five steps ([[Restore database from backup]]).

## Arguments for moving
- If a second shop or a second app instance appears, a shared database becomes necessary.
- Network replication would give a standby host.

## Open
We agreed to revisit when something concrete changes. We have not written down what that trigger would be, and nobody has measured query times on a bigger copy of the data. Until then the question stays open.

The data volume discussion also feeds into [[Booking history retention]].
