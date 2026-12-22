---
tags: [pannier, database, locking]
created: 2026-04-08
aliases: [slot lock, PN-4102]
---
# booking_slot_lock

Table that holds a visitor's claim on a slot while they fill in the form.

```sql
CREATE TABLE booking_slot_lock (
  slot_id      INTEGER NOT NULL,
  visit_id     TEXT    NOT NULL,   -- value of the pn_visit cookie
  locked_at    INTEGER NOT NULL,   -- unix seconds
  expires_at   INTEGER NOT NULL,
  PRIMARY KEY (slot_id)
);
CREATE INDEX idx_bsl_expires ON booking_slot_lock (expires_at);
```

## Behaviour
- Acquire: `INSERT ... ON CONFLICT DO NOTHING`, then check `changes()`. If 0, throw `SlotConflictError`, which the API maps to **PN-4102**.
- Lifetime comes from `PANNIER_SLOT_LOCK_TTL_S` (default 90).
- Release on successful booking, on cancel, or by the sweeper that runs `DELETE ... WHERE expires_at < ?` every 30 seconds.
- A visitor whose lock expired and who submits gets `LockExpiredError` = PN-4103.

## Gotcha
Compare `expires_at` against a monotonic-derived now, not the raw wall clock ([[Monotonic clocks]]).

Rules about the slot itself: [[Booking slot rules]]. Config list: [[Config keys reference]].
