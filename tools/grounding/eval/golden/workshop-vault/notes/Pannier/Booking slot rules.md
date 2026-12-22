---
tags: [pannier, rules]
created: 2026-04-02
aliases: [slot rules, slot length]
---
# Booking slot rules

Replaces [[Booking slot rules draft]]. These are the values in production since the 2026-04-14 release.

- A slot is **30 minutes** long.
- Opening hours: first slot 09:00, last slot starts 17:00 (the shop closes 17:30).
- A booking may include up to **2 bikes**; a second bike takes the next slot automatically.
- Booking window: up to **21 days ahead**.
- Cancellation allowed until **12 hours** before the slot; after that the booking page says to phone the shop.
- No double-assignment of a mechanic: the roster check runs inside the same transaction as the insert.

## Why these numbers
- 30 minutes matches the shortest real job (puncture repair). Longer jobs take several consecutive slots.
- Two bikes per booking is what a family realistically brings. Three overloaded the bench in the draft period.
- 21 days keeps the calendar from filling with bookings nobody remembers.

## Related
- Locking while someone types: [[booking_slot_lock]]
- Errors a visitor can see: [[Error codes PN-4xxx]]
- Reminder timing: [[Reminder messages design]]
