# Booking slot rules (draft)

> **Superseded** by [[Booking slot rules]]. Kept only so old links keep working. Do not use these numbers.

First draft of what a booking slot is in Pannier.

- A slot is **45 minutes** long.
- The shop opens at 09:00 and the last slot starts at 16:30.
- A booking may include up to **3 bikes**.
- Customers can book up to 14 days ahead.
- Cancellation is allowed until 2 hours before the slot.
- One mechanic is assigned per slot, chosen from the roster ([[Eager loading the roster]]).

## Why 45 minutes
We guessed that a tyre swap plus a brake check fits in 45 minutes. After two weeks of watching real jobs the mechanics said most visits are either a 10-minute fix or a half-day job, so the length was cut. Three bikes per booking also overloaded the bench on Saturdays.

## Open items at the time
- Whether a slot lock should hold the slot while the visitor types their details. Answer is in [[booking_slot_lock]].
