---
tags: [runbook, backup, retention]
created: 2026-05-30
---
# Uploads backup retention

What is kept of `/var/lib/pannier/uploads` (bike photos).

- Taken: weekly on Sunday at **03:15**, as an incremental sync (`rclone sync --immutable`) to bucket `tern-backups` under `uploads/`.
- Kept: deleted-from-source files stay in the bucket for **90 days** (bucket versioning with a lifecycle rule), because a photo removed by mistake is noticed late.
- No monthly extra copy.
- Size: about 1.4 GB now, growing ~60 MB a month.

Files are named by hash ([[Content addressed uploads]]), so an incremental sync only moves new files and is quick, about 40 seconds.

## Not to be confused with
- Database copies: [[Database backup retention]] (30 days, nightly).
- Logs: [[Log retention]].

Restoring photos needs only the sync in reverse; there is no ordering problem with the database because rows reference files by hash.
