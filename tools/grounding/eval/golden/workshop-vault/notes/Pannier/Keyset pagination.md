---
tags: [pannier, sql, api]
created: 2026-07-12
---
# Keyset pagination for the staff booking list

Instead of `LIMIT 50 OFFSET 5000` the list endpoint takes an opaque `cursor` encoding the last row's sort key.

```sql
SELECT id, starts_at, state
  FROM booking
 WHERE (starts_at, id) < (:cursor_starts_at, :cursor_id)
 ORDER BY starts_at DESC, id DESC
 LIMIT 51;
```

Fetch 51, return 50, and if a 51st exists emit a `next_cursor`.

## Why
- Cost is O(page) because the composite index `idx_booking_starts_id (starts_at, id)` seeks directly to the boundary. An offset scan walks and discards every skipped row.
- Stable under insertion: rows added at the head between requests do not shift the window, so no row is skipped or shown twice.
- `id` is the tiebreaker; `starts_at` alone is not unique (two bikes share a time).

## Costs
- No random access to "page 7".
- Sort order is fixed to the index. Sorting by customer surname needs a second index and a second cursor shape.
- The cursor is base64url of `starts_at:id`, validated with a strict regex; it is not signed because it carries nothing sensitive.

Tuple comparison requires SQLite 3.15 or newer; we ship 3.45. Related: [[Eager loading the roster]].
