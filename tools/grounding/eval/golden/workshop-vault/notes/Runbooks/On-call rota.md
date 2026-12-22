---
tags: [runbook, on-call, rota]
created: 2026-10-20
---
# On-call rota for Pannier

Pannier has no pager. "On call" means one person is the first to look if the health probe emails an alert (PN-5002, failing `/healthz`, or a full disk).

## How it works
- Alerts go to a shared mailbox that the coordinator and one volunteer read.
- Two volunteers rotate weekly, Monday to Monday.
- Expected response: acknowledge within 4 hours between 08:00 and 20:00, next morning otherwise. Nobody is promised nights.
- First steps: [[Restore database from backup]] if the database is damaged, else [[Deploy steps]] rollback.

## Current gaps
- The rota for the summer holiday weeks has not been agreed; both volunteers are away at different times and nobody has said what happens then.
- Whether to give the volunteers a way to be phoned out of hours is not settled.
- A written handover for newcomers is still to do. For now they start from [[Local dev setup]].

Links to tooling: [[Log retention]] for what can be looked up.
