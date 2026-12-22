# Tombstones for erased bookings

When a person asks for erasure, we do not `DELETE` the `booking` row. Foreign keys from `outbound_message`, `attachment` and the accountant export would dangle.

## Tombstone shape
```sql
UPDATE booking
   SET name = NULL, phone = NULL, email = NULL, notes = NULL,
       erased_at = :now, version = version + 1
 WHERE id = :id;
```
The row keeps `id`, `starts_at`, `bike_kind`, `job_minutes`, `state`.

## Reasoning
- Referential integrity stays valid with no cascade.
- Aggregates (jobs per month, average minutes) stay stable.
- Replicas and backups that already contain the old row converge to the marker once the next full copy is taken; the markers also let a restore script re-apply erasures. The restore step "reapply erasures" lives in [[Restore database from backup]] as step 5.

## Constraints
- `erased_at IS NOT NULL` rows are excluded from search and from every list by a view `v_booking_live`.
- Once marked, an `UPDATE` through the API returns PN-4104 regardless of version.
- A physical purge of tombstones older than the retention period is not defined: see [[Booking history retention]].
