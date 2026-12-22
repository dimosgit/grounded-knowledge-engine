---
tags: [pannier, concurrency, sql]
created: 2026-07-02
---
# Version column writes (optimistic concurrency)

Rows that several actors may update carry an integer `version`, starting at 1.

```sql
UPDATE booking
   SET state = :state, notes = :notes, version = version + 1
 WHERE id = :id AND version = :expected;
```

The statement's `changes()` is the verdict. One affected row means our read was still current. Zero means another writer committed between our read and our write, so the service throws `StaleVersionError` (PN-4104) and the caller must re-read, reapply its intent on the fresh row and submit again.

## Why not locks
Pessimistic row locks do not exist in SQLite; a write transaction takes the whole database. Holding it across a human think-time is out of the question. A compare-and-swap on a counter has a short critical section and no waiting.

## Details
- `version` is part of every DTO the staff screen receives and is echoed in `If-Match`.
- The roster rows and `booking` use it; `outbound_message` does not, since a single worker owns those rows.
- The merge policy is deliberately dumb: fields from the loser are never merged automatically. A banner shows the fresh values and the user chooses.
- Retry budget: 3 automatic re-reads for background jobs; none for humans.

Read with [[Idempotency keys]] and [[Error codes PN-4xxx]].
