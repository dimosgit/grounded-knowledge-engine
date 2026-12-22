# Backoff with jitter for outbox attempts

Policy for `next_try_at` on a failed `outbound_message` row:

```
delay = min(cap, base * 2^attempt) 
next_try_at = now + random(0, delay)      // full jitter
```

with `base = 30 s`, `cap = 30 min`, `attempt` counting from 0. Attempt budget is `PANNIER_OUTBOX_MAX_ATTEMPTS` = 6.

| attempt | upper bound of delay |
|---|---|
| 0 | 30 s |
| 1 | 60 s |
| 2 | 2 min |
| 3 | 4 min |
| 4 | 8 min |
| 5 | 16 min |

## Rationale
Pure exponential schedules make every row that failed during the same upstream outage come due at the same instants, which produces synchronized bursts against the SMTP relay as it recovers. Drawing uniformly from `[0, delay]` decorrelates the arrivals. The expected delay halves, which is acceptable here because the deadline (a few hours before the slot) is soft.

"Equal jitter" (half fixed, half random) was considered; it keeps a minimum spacing, but our relay has a rate allowance of 2 messages per second, so spreading is the priority.

The worker that consumes this is in [[Reminder messages design]]; the pattern behind it is [[Transactional outbox]]. A similar shape of limiter, but for incoming traffic, is [[Token bucket limiter]].
