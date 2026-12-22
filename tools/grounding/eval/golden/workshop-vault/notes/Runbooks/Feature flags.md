# Feature flags (`flags.json`)

Toggles live in a JSON file at the repo root and are loaded at startup. Changing one needs a restart.

```json
{
  "useNewReminderQueue": true,
  "enable_walkin_queue": false,
  "showRepairEta": true,
  "maxBikesPerBooking": 2
}
```

## Conventions
- Keys here are camelCase because they are read as TypeScript properties; one legacy key, `enable_walkin_queue`, is still snake_case and is on the clean-up list ([[Naming conventions]]).
- The typed accessor is `Flags` (PascalCase), with `Flags.get("showRepairEta")`. An unknown key throws `UnknownFlagError` at startup, not later.
- `maxBikesPerBooking` mirrors the rule in [[Booking slot rules]]; changing it without changing the rule text is a bug.

## Life cycle
A flag is deleted within one release after it has been `true` everywhere for 2 weeks. `useNewReminderQueue` was deleted on 2026-07-01 ([[Reminder messages design]]), and the example above keeps it only as an illustration.

Environment keys are a separate mechanism: [[Config keys reference]].
