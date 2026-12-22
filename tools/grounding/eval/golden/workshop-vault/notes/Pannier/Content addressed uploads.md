---
tags: [pannier, storage]
created: 2026-05-28
---
# Content-addressed upload store

Photo attachments are stored under a name derived from their bytes.

```
uploads/ab/cd/abcd1234…ef.jpg      # first 2 + next 2 hex chars as fan-out dirs
```

Name = SHA-256 of the stored file, hex, lower case, plus extension from the sniffed media type (never from the submitted filename).

## Flow
1. Stream the body to `uploads/tmp/<random>` while hashing.
2. Reject above 6 MB or if the sniffed type is not jpeg, png or webp.
3. `rename()` into the final path if absent; otherwise unlink the temp file. `rename` is atomic on the same filesystem, so a reader never sees a partial file.
4. Insert `(booking_id, hash, bytes)` into `attachment`.

## Consequences
- Identical bytes map to one stored object regardless of how many rows reference it. Referenced-by counting is therefore needed before deleting anything; a sweeper removes files with zero rows after 7 days.
- Names are immutable, so the `immutable` cache header is correct ([[Cache TTL static assets]]).
- Integrity can be re-verified offline by re-hashing.
- Strip EXIF before hashing, or two uploads of one photo differ.

Backup policy for this tree: [[Uploads backup retention]].
