---
tags: [pannier, payments, decision-pending]
created: 2026-09-01
---
# Payment provider shortlist

The workshop wants to take small deposits online for big jobs (full overhauls, wheel builds). Today a deposit is taken at the counter. Pannier needs a hosted checkout so card data never touches our server.

## What matters to us
- Hosted payment page, redirect flow; no card fields in our HTML.
- Webhook for "payment succeeded" that we can verify ([[WebhookSigner and signature headers]]).
- Refunds possible from a dashboard, not only the API.
- Works for a tiny business with a few thousand euros a month.

## Candidates
Three hosted providers are on the list. Notes so far are only about integration shape: all three send signed webhooks, all three support a test mode, and two of them make us build a small return page.

## Status
Nobody has compared the fee schedules properly yet, and the cooperative's members have not voted on whether to accept card payments at all. Until that vote, no integration work starts. Design implications for retries are in [[Idempotency keys]].

Deposit amounts themselves are held in `Money` ([[Money toString and prototype]]).
