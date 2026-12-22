# Reminder emails (old design)

**Superseded by [[Reminder messages design]].** The cron approach below was removed in the 2026-06 release.

## How it worked
- A cron entry ran `node dist/jobs/remind.js` every **5 minutes**.
- The job selected bookings starting in the next 24 hours where `reminded_at IS NULL`.
- It sent one email per booking through the SMTP relay and then set `reminded_at`.
- A single reminder, **24 hours** before the slot.

## Problems
- If the SMTP relay answered slowly, the job overlapped with the next run and the same row could be selected twice, because setting `reminded_at` happened after sending.
- No record of why an email failed; the job only logged to stdout.
- Bookings made less than 24 hours ahead got a reminder immediately, which looked odd.

## What changed
The new design moves sending into a queue with a state per message. Read [[Reminder messages design]] and the pattern in [[Transactional outbox]].
