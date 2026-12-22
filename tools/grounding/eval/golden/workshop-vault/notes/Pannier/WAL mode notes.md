---
tags: [pannier, sqlite]
created: 2026-04-20
aliases: [journal_mode, write-ahead log]
---
# SQLite write-ahead log notes

Opened with these pragmas in `src/db.ts`:

```sql
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA busy_timeout = 5000;
PRAGMA foreign_keys = ON;
PRAGMA wal_autocheckpoint = 1000;
```

## What WAL changes
Writers append frames to `pannier.db-wal` instead of rewriting pages in place; readers consult the WAL index (`-shm`) and see a consistent snapshot while a writer proceeds. Readers never block the single writer and vice versa. Only one writer at a time remains.

## synchronous = NORMAL
In WAL mode the fsync happens at checkpoint, not per commit. A power cut can roll back the last few commits but cannot corrupt the file. For our traffic that trade is fine; `FULL` costs about 2 ms more per commit.

## Checkpointing
Autocheckpoint runs at 1000 pages (about 4 MB). A long-running reader pins the WAL and prevents it from being truncated. The nightly job calls `PRAGMA wal_checkpoint(TRUNCATE)` at 02:20, ten minutes before the file backup ([[Database backup retention]]).

## Files to copy
Copying only `pannier.db` while the `-wal` file holds frames omits recent commits. Use `sqlite3 .backup` ([[Restore database from backup]]).

Context: [[Architecture overview]].
