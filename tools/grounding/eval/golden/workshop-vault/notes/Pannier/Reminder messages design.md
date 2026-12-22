---
tags: [pannier, reminders]
created: 2026-06-05
aliases: [reminders, outbound messages]
---
# Reminder messages design

Current design. The older cron job is described in [[Reminder emails old design]] and is gone.

## Timing
- First reminder **48 hours** before the slot, second one **3 hours** before.
- Bookings made inside the window skip whichever reminder is already in the past.
- Email only. SMS was tried for one month and removed because the gateway cost more than the no-show rate it saved.

## Mechanics
- Table `outbound_message` with columns `id`, `booking_id`, `kind` (`remind_48h`, `remind_3h`), `state` (`queued`, `sending`, `sent`, `failed`), `attempts`, `next_try_at`.
- A worker polls every **15 seconds**, claims at most 10 rows by moving them to `sending`, then sends.
- A failure schedules the next attempt with the policy in [[Backoff with jitter]]; after 6 attempts the row becomes `failed` and raises PN-5001 ([[Error codes PN-4xxx]]).
- Rows are inserted in the same transaction as the booking ([[Transactional outbox]]).

## Switch
The flag `useNewReminderQueue` (see [[Feature flags]]) was removed on 2026-07-01 once the old cron was deleted.
