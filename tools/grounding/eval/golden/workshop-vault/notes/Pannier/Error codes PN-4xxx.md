---
tags: [pannier, errors, reference]
created: 2026-05-03
aliases: [error codes, PN codes]
---
# Error codes PN-4xxx and PN-5xxx

Every API error body looks like `{ "code": "PN-4102", "message": "...", "request_id": "..." }`. 4xxx means the caller can fix it, 5xxx means we have to.

| Code | Class | HTTP | When |
|---|---|---|---|
| PN-4001 | `ValidationError` | 400 | a field fails the schema |
| PN-4102 | `SlotConflictError` | 409 | slot already held ([[booking_slot_lock]]) |
| PN-4103 | `LockExpiredError` | 409 | hold ran out before submit |
| PN-4104 | `StaleVersionError` | 409 | `version` mismatch ([[Version column writes]]) |
| PN-4290 | `RateLimitedError` | 429 | see [[Rate limit booking API]] |
| PN-4301 | `SessionExpiredError` | 401 | cookie missing or expired |
| PN-4310 | `InvalidSignatureError` | 401 | webhook signature fails ([[WebhookSigner and signature headers]]) |
| PN-5001 | `ReminderDeliveryError` | 500 | outbox row hit max attempts |
| PN-5002 | `BackupStaleError` | 500 | health probe sees backup older than 26 h |

## Rules
- Codes are never reused. A retired code stays in this table with the word "retired".
- The text of `message` may change; clients must match on `code` only.
- PN-4105 was planned for "booking outside window" but we fold it into PN-4001.

Backup health relates to [[Database backup retention]].
