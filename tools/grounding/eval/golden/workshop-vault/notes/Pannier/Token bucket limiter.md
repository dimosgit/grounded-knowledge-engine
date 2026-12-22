---
tags: [pannier, algorithms]
created: 2026-05-11
---
# Token bucket limiter

The implementation behind [[Rate limit booking API]].

## Model
A bucket holds up to `capacity` tokens. Tokens are added at `refill_rate` per second, never exceeding capacity. A request removes one token; if the bucket is empty the request is rejected with a `Retry-After` computed from the deficit.

Pannier values: `refill_rate = 1/s` (60 per minute), `capacity = 20` for the burst allowance.

## No timer needed
Nothing runs in the background. Store `(tokens, updated_at)` per key and refill lazily on access:

```ts
const elapsed = (now - b.updatedAt) / 1000;
b.tokens = Math.min(capacity, b.tokens + elapsed * refillRate);
b.updatedAt = now;
if (b.tokens >= 1) { b.tokens -= 1; return ok; }
return deny(Math.ceil((1 - b.tokens) / refillRate));
```

## Compared with a fixed window counter
A fixed window admits up to 2x the limit around a boundary: the full allowance at the end of one window and again at the start of the next. The bucket smooths that. A sliding log is exact but stores one timestamp per request, which is heavier than we want.

## Memory
A `Map` keyed by token id, entries evicted after 10 idle minutes. Elapsed time uses the monotonic source from [[Monotonic clocks]].
