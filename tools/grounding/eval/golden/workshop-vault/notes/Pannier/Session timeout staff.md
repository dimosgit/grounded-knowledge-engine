---
tags: [pannier, auth, sessions]
created: 2026-05-14
---
# Session timeout: staff

Staff sessions use a signed cookie `pn_staff`.

- Absolute lifetime: **8 hours** from sign-in (one shift).
- No idle timeout on the tablet in the workshop, because it sits on the bench and is touched every few minutes anyway.
- Cookie flags: `HttpOnly`, `Secure`, `SameSite=Lax`.
- Signing uses the salt described in [[Rotate signing salt]].
- After expiry the user lands on the login page and the next request returns PN-4301 ([[Error codes PN-4xxx]]).

Login attempts are limited by [[Rate limit login endpoint]].

The visitor-facing booking page is different and much shorter: [[Session timeout public booking]]. Don't copy the 8 hours there; a kiosk left open in the shop must not keep a half-filled form for a whole day.
