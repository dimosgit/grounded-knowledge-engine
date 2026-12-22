---
tags: [pannier, cache]
created: 2026-05-20
---
# Cache TTL: static assets

Scripts, stylesheets and icons are served by Caddy with
`Cache-Control: public, max-age=31536000, immutable` — **one year**.

This is safe only because file names carry a content hash (`app.3f9c1a.js`). A new build produces new names, so nothing needs purging. The HTML page itself is sent with `no-cache` so it always points at the current names.

## Checks
- After a deploy ([[Deploy steps]]) run `curl -I` on the script URL and confirm the `immutable` header is there.
- Photos in uploads use the same header, since their names are hashes too ([[Content addressed uploads]]).

Not to be confused with the API caches: [[Cache TTL slot list]] is 30 seconds and [[Cache TTL mechanics roster]] is 10 minutes. Mixing the numbers up once led to a build where the roster page was served with the one-year header; fixed by the Caddy `@api` matcher that excludes `/api/*`.
