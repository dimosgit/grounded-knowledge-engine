# Singleflight on cold keys

When the entry for `slots:<day>:*` expires ([[Cache TTL slot list]]), several in-flight requests may all observe a miss within the same few milliseconds and all execute the expensive query, then all write the entry. This is a thundering herd, or cache stampede.

## Mechanism
A second Map, `inflight`, holds a Promise per key:

```ts
async function getOrLoad(key, loader) {
  const hit = cache.get(key);
  if (hit && hit.exp > now()) return hit.value;
  let p = inflight.get(key);
  if (!p) {
    p = loader().finally(() => inflight.delete(key));
    inflight.set(key, p);
  }
  return p;
}
```

The first caller starts the loader; later callers await the same promise. One query, N consumers.

## Edge cases
- A rejected promise is delivered to all waiters. We do **not** cache failures; the key is deleted in `finally`.
- Cancellation: a waiter that aborts only stops waiting; the loader continues for the others.
- Single process only. Across processes you would need a lock in a shared store, which we do not have.

Measured on the Saturday load script: peak queries per second for the slot list fell from 14 to 3 with 25 concurrent clients.

Sibling idea: [[Token bucket limiter]] guards the inbound side.
