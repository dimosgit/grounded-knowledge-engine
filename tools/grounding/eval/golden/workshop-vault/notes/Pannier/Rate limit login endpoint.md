---
tags: [pannier, limits, auth]
created: 2026-05-12
---
# Rate limit: login endpoint

The staff login (`POST /api/staff/login`) is limited per **source address**, since no token exists before sign-in.

- Limit: **5 requests per minute** per address.
- After **10 failed attempts** in an hour the address is blocked for **15 minutes**.
- Over the limit: HTTP 429 and error PN-4290, same as [[Rate limit booking API]], but the body gives no hint about which rule fired.
- Counters are stored in the `login_attempt` table, not in memory, so a restart does not forget a block.

## Reasoning
Only four people have staff accounts. Five tries a minute is more than any of them needs. The block length is short on purpose: the coordinator once locked herself out on a Monday morning and the shop could not see the day's list for a while.

Session lengths after a successful login are in [[Session timeout staff]].
