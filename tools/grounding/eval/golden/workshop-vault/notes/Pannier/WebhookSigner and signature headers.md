# WebhookSigner and signature headers

`WebhookSigner` (src/webhooks/WebhookSigner.ts) signs outgoing calls to the workshop's calendar bridge and verifies incoming ones.

## Header contract
- `X-Pannier-Timestamp`: Unix seconds.
- `X-Pannier-Signature`: `v1=` + hex HMAC-SHA256 of `"{timestamp}.{rawBody}"`.
- Receivers reject a timestamp more than **300 seconds** from their own clock.

```ts
const signer = new WebhookSigner({ keyId: cfg.webhookKeyId });
signer.sign(rawBody, nowSeconds);   // -> { timestamp, signature }
signer.verify(headers, rawBody);    // throws InvalidSignatureError
```

## Identifiers to know
- config key `PANNIER_WEBHOOK_KEY_ID` selects which stored key is used; the key material itself is read from the file the id points to, not from an env value.
- error class `InvalidSignatureError`, HTTP 401, code **PN-4310**.
- function `timingSafeCompare(a, b)` wraps `crypto.timingSafeEqual` and returns false for different lengths instead of throwing.
- the raw body must be captured before JSON parsing: Fastify's `addContentTypeParser` with `parseAs: 'buffer'` on `/webhooks/*`.

A re-serialised body gives a different byte string, so verification fails. This bit us in the first test run.

Payment webhooks would reuse this scheme: [[Payment provider shortlist]]. Codes: [[Error codes PN-4xxx]].
