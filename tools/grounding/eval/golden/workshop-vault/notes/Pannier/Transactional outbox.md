# Transactional outbox

The booking insert and the intent to emit `remind_48h` / `remind_3h` messages are written in **one transaction**. A separate poller drains the `outbound_message` table.

```ts
db.transaction(() => {
  const id = bookings.insert(input);
  outbox.enqueue(id, "remind_48h", startsAt - 48 * 3600);
  outbox.enqueue(id, "remind_3h",  startsAt - 3 * 3600);
})();
```

## Properties
- Atomicity: either the entity and its messages exist, or neither does. No window in which the process stops between "saved" and "published".
- Delivery is at-least-once. The consumer (SMTP send) is not transactional with the table, so a stop after sending but before marking `sent` replays the row. The mail body is therefore built to be harmless on replay, and the row carries a `dedupe_token` the relay receives as a header.
- Ordering is per booking only; we never rely on global order.

## Poller
`SELECT ... WHERE state='queued' AND next_try_at <= :now ORDER BY next_try_at LIMIT 10`, then `UPDATE ... SET state='sending'` for exactly the selected ids in the same statement batch. Failure scheduling: [[Backoff with jitter]].

Design context: [[Reminder messages design]], [[Idempotency keys]] for the inbound counterpart.
