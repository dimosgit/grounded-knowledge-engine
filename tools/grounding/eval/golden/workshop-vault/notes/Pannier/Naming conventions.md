# Naming conventions

Three casing styles, each with a job.

- **snake_case**: database tables and columns (`booking_slot_lock`, `outbound_message`, `reminded_at`), also JSON field names on the wire.
- **camelCase**: variables, functions, flags in code (`useNewReminderQueue`, `releaseLock`, `nextTryAt`).
- **PascalCase**: classes, types, error classes (`SlotService`, `SlotWindow`, `SlotConflictError`).
- **SCREAMING_SNAKE**: environment keys (`PANNIER_SLOT_LOCK_TTL_S`). See [[Config keys reference]].
- **kebab-case**: file names under `src/` (`slot-service.ts`) and URLs.
- Error codes: `PN-` plus four digits ([[Error codes PN-4xxx]]).

## Mapping rule
The row mapper converts `snake_case` columns to `camelCase` properties at the edge of the repository layer, once. Nothing inside services should see a snake_case name. Lint rule `no-snake-property` enforces it, with an exception list for the webhook payload types.

## Examples that tripped us
- `slot_id` from SQL became `slotId`; a hand-written query returned `slotid` (SQLite lower-cases unquoted aliases only in some drivers) and one test compared the wrong key.
- A class named `iCalExporter` was renamed to `ICalExporter` after the linter flagged the lower-case start.
