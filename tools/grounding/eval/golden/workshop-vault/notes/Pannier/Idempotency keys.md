---
tags: [pannier, api, patterns]
created: 2026-06-30
aliases: [Idempotency-Key header]
---
# Idempotency keys on POST /api/bookings

Every mutating request from the booking page carries an `Idempotency-Key` header: a UUIDv4 generated when the form is first rendered, kept in the page's memory and reused for every transmission of that form.

## Server side
- Table `idem_key(key TEXT PRIMARY KEY, request_hash TEXT, response_json TEXT, created_at INTEGER)`.
- On arrival: look up `key`. If present and `request_hash` matches, return the stored `response_json` with the original status and header `Idempotent-Replay: true`. If present but the hash differs, answer 422.
- If absent: run the handler inside a transaction, insert the key row in that same transaction, commit.
- Keys expire after 24 hours; a nightly job deletes older rows.

## Why the key is bound to the form render
A retry from the network layer, a repeated tap on the submit control, and a client resend after a timeout all arrive carrying the same key, so the handler body executes exactly once and every arrival observes the same outcome. Making the operation naturally convergent would be nicer, but inserting a booking is not.

## Scope
Only POST and PATCH use keys. GET and DELETE are already safe to repeat by construction. Storage of the response means PII sits in `idem_key` for 24 hours, accounted for in [[Booking history retention]] thinking.

Pairs with [[Transactional outbox]] and [[Version column writes]].
