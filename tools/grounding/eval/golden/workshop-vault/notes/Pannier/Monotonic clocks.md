# Monotonic clocks vs wall-clock time

Two sources, two jobs.

- `Date.now()` is wall-clock: it follows NTP steps, manual changes and leap handling. Fine for stored instants (`starts_at`, `created_at`) and for anything shown to a person.
- `performance.now()` / `process.hrtime.bigint()` is monotonic: it never steps backward, but its zero is arbitrary, so values cannot be stored or compared across restarts.

## Rules in Pannier
1. Durations measured inside one process (limiter refill, timeouts, latency histograms) use the monotonic source.
2. Deadlines persisted to disk (`expires_at` in [[booking_slot_lock]], `next_try_at` in the outbox) are wall-clock Unix seconds.
3. When both are needed, capture an anchor pair once at startup: `anchor_wall = Date.now()`, `anchor_mono = performance.now()`, and derive `nowWall() = anchor_wall + (performance.now() - anchor_mono)`. This yields a wall-clock reading that does not jump during the process lifetime.

## Drift
The VPS runs chrony, step threshold 1 s. Observed correction at boot: up to 0.4 s. A step of that size during a 90 s hold is harmless; the anchor approach is there for the case where an operator sets the date by hand.

Used by [[Token bucket limiter]] and [[Singleflight on cold keys]].
