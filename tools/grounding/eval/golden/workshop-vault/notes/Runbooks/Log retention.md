# Log retention

Application logs are JSON lines written by pino to the journal.

- `journald` keeps **14 days** (`MaxRetentionSec=14d`, `SystemMaxUse=500M`).
- Caddy access logs: rotated daily, **14 days**, compressed after 1 day. IP addresses are truncated to /24 before writing.
- Nothing is shipped off the server.
- Request bodies are never logged. Only `request_id`, route, status and duration.

## Why short
Logs contain IP addresses and error text that can include a phone number when validation fails (a bug fixed once in `ValidationError`). Fourteen days covers a holiday weekend plus the time it takes someone to notice a problem.

If you need an older event, the database tables (`outbound_message`, `login_attempt`) hold the durable facts.

Siblings with different numbers: [[Database backup retention]] (30 days) and [[Uploads backup retention]] (90 days). Error codes to grep for: [[Error codes PN-4xxx]].
