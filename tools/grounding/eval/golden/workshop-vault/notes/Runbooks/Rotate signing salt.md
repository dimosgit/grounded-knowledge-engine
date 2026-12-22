---
tags: [runbook, auth]
created: 2026-06-18
---
# Rotate signing salt

Replaces [[Rotate signing salt old]]. Uses an overlap so nobody is signed out.

Cadence: every **90 days**, and at once if anyone with server access leaves.

## Steps
1. Generate 32 random bytes, base64: `openssl rand -base64 32`.
2. In the unit's environment file, move the current value of `PANNIER_SALT_CURRENT` into `PANNIER_SALT_PREVIOUS` and put the new value into `PANNIER_SALT_CURRENT`.
3. `systemctl restart pannier`.
4. New cookies are signed with the current value. Cookies are verified against current first, then previous.
5. After **24 hours** (longer than any session: staff 8 h, visitors 20 min — see [[Session timeout staff]]) empty `PANNIER_SALT_PREVIOUS` and restart once more.
6. Record the date in the ops log.

## Checks
- `journalctl -u pannier | grep PN-4301` for the next hour: a few lines are normal, a flood is not.
- Never paste the values into chat or tickets.

Config reference: [[Config keys reference]].
