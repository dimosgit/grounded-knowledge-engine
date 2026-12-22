---
tags: [pannier, privacy, decision-pending]
created: 2026-10-05
---
# Booking history retention

Bookings contain a name, a phone number and an email address. A member of the cooperative asked how long we keep them.

## Facts today
- Nothing is ever deleted automatically. Rows stay in `booking` forever.
- Cancelled bookings are kept with `state = 'cancelled'` and a [[Tombstones for deleted bookings]] marker only when a person asks for erasure.
- Exports for the accountant read the whole table.

## What a policy should cover
1. A period for completed bookings.
2. A shorter period for cancelled ones.
3. What to keep after personal fields are blanked: probably the bike type and job length, because they help plan the roster.

## Why it's pending
The period depends on advice about what the workshop must keep for its books, and the coordinator has not yet asked the cooperative's accountant. A first draft of wording for the privacy page exists but leaves the number empty.

Related but separate: backup copies also hold old data, see [[Database backup retention]] and [[Uploads backup retention]].
