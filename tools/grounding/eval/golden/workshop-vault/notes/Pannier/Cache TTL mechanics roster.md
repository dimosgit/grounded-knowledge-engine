# Cache TTL: mechanics roster

The roster (who works which day, which skills they have) changes rarely, so `RosterService.list()` caches its result for **10 minutes**.

- Storage: in-process, one entry, key `roster:v2`.
- Invalidation: saving a shift in the staff screen clears it.
- Not shared between processes. We only run one process.

The 10 minutes were picked because shift swaps are normally agreed a day ahead. The coordinator said a swap made at the bench "can take until the next coffee" to appear and that is fine.

Beware the slot list: it reads the roster on every cache miss, so a stale roster could show a free slot for someone who is off. The booking transaction re-checks the roster rows directly, so the worst outcome is a refusal at submit time ([[booking_slot_lock]]).

Siblings: [[Cache TTL slot list]], [[Cache TTL static assets]]. Query shape for the roster: [[Eager loading the roster]].
