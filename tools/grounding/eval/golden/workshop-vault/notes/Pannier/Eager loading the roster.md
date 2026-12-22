---
tags: [pannier, sql, performance]
created: 2026-04-27
---
# Eager loading the roster (N+1 fix)

The staff day view showed 12 slots with their assigned mechanics. First version: one query for the slots, then one query per slot for its mechanic: **1 + N** statements, 13 per page view.

## Fix
```sql
SELECT s.id, s.starts_at, m.id AS mechanic_id, m.display_name
  FROM slot s
  LEFT JOIN mechanic m ON m.id = s.mechanic_id
 WHERE s.day = :day
 ORDER BY s.starts_at;
```
One statement, one pass over `idx_slot_day`. The service folds the flat rows into nested objects.

## Numbers
- Before: 13 statements, p95 41 ms (embedded database, so the cost is mostly JS marshalling).
- After: 1 statement, p95 6 ms.

## Guard
A development-only wrapper counts statements per request and logs a warning above 8. It caught a second offender in the reminder preview.

## When not to join
A skills list per mechanic is many-valued; joining it multiplies rows. Load it with a second batched query `WHERE mechanic_id IN (...)` — a fixed 2 statements, not N+1. The roster itself is memoised: [[Cache TTL mechanics roster]].

See also [[Keyset pagination]].
