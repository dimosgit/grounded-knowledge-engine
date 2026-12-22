# Rate limit: booking API

The public booking endpoints (`POST /api/bookings`, `GET /api/slots`) are limited per **API token**, not per address, because several households share the library wifi that the shop's kiosk uses.

- Limit: **60 requests per minute** per token.
- Burst allowance: 20 extra requests.
- Over the limit: HTTP 429 with `Retry-After` and error PN-4290.
- The counters live in memory, so a restart resets them. That is acceptable at our size.

The mechanism is a token bucket ([[Token bucket limiter]]). Login has a much stricter rule: [[Rate limit login endpoint]].

## Why 60
The booking page makes at most 3 requests per user action, and a person cannot click more than about once per second. 60 leaves headroom for the kiosk, which polls the slot list every 20 seconds ([[Cache TTL slot list]]).
