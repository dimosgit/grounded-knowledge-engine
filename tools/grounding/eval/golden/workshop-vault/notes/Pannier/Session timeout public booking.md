# Session timeout: public booking

Visitors have no account. A booking attempt gets an anonymous cookie `pn_visit` that holds only an opaque id.

- Lifetime: **20 minutes** from the first page of the form, **sliding** (each step resets it).
- Hard cap: 60 minutes.
- On expiry the form data is discarded and the slot hold is released ([[booking_slot_lock]] uses a shorter 90 seconds for the hold itself).
- Error shown: PN-4301, with a friendly "start again" link.

Reason for 20 minutes: the kiosk in the shop is shared. One person walking away from a half-filled form should not leave their phone number on screen for the next person. The staff rule is a very different 8 hours — see [[Session timeout staff]].

Related limits: [[Rate limit booking API]].
