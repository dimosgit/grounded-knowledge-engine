# Cache TTL: slot list

`GET /api/slots?day=YYYY-MM-DD` is the busiest read in Pannier. The answer is kept in an in-process Map for **30 seconds**.

- Key: `slots:<day>:<mechanic_filter>`
- TTL: 30 s, fixed; no sliding window.
- Invalidation: any successful write to `booking` for that day deletes the key immediately, so the 30 s is only the worst case when something bypasses the app (e.g. a manual SQL fix).
- Cold keys are filled once even if many requests arrive together: [[Singleflight on cold keys]].

The kiosk polls every 20 seconds, so about one poll in three is served from memory. Why not longer? A mechanic marking a slot as "blocked for lunch" must show up on the booking page within half a minute, and the coordinator would rather have 30 s of staleness than a manual flush button.

Compare the other two cache rules: [[Cache TTL static assets]] (very long) and [[Cache TTL mechanics roster]] (minutes).
