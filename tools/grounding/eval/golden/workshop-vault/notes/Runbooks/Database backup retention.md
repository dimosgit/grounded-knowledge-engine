# Database backup retention

What is kept of `pannier.db`, and for how long.

- Taken: every night at **02:30** with `sqlite3 pannier.db ".backup"`, gzipped, uploaded to bucket `tern-backups` under `db/`.
- Kept: **30 days** of nightly copies. A lifecycle rule in the bucket deletes older objects.
- Extra: the first copy of each month is tagged `keep` and held for **12 months**.
- Health: a probe fails with PN-5002 if the newest copy is older than 26 hours.
- Size: about 9 MB per gzipped copy, so roughly 300 MB in total.

## Not the same as
- Photos: [[Uploads backup retention]] (different tree, different period).
- Log files: [[Log retention]].

Checks for correctness: [[Probar la copia de seguridad]]. Use: [[Restore database from backup]]. Checkpoint timing before the copy: [[WAL mode notes]].
