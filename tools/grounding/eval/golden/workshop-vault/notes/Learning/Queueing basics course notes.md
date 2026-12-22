---
tags: [learning, queueing, course]
created: 2026-04-09
---
# Queueing basics

Short course notes, written so I can explain them to a volunteer.

## Little's law
Average number of items in a system = arrival rate x average time spent in it. If 6 bikes arrive per hour and each stays in the shop 3 hours on average, about 18 bikes are on the floor. It needs no assumption about the distribution, which is why it is so handy.

## Utilisation
When a single bench is busy 50% of the time, waiting is modest. At 90% the average wait is nine times the job length; at 95% it is nineteen times (for random arrivals and random job lengths, the simple M/M/1 case). Waiting grows sharply, not linearly, near full load.

## What to do about it
- Keep spare capacity: aim for 70-80% of the bench hours booked, not 100%.
- Reduce variability. Ten identical 30-minute jobs queue far better than a mix of 5-minute and 3-hour ones, which is part of why slots in [[Booking slot rules]] are a fixed length.
- Separate quick fixes from long jobs: a "while you wait" lane.

## Caveat
Bookings are not random arrivals, so the formulas overstate waiting for booked work but fit walk-ins well. See the walk-in flag in [[Feature flags]].
