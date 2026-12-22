# Deploy steps (old)

**Superseded by [[Deploy steps]].** This was the procedure until the 2026-06-09 change to release directories. Do not follow it: it overwrites the live files in place.

## Procedure used before
1. On the laptop: `npm run build` and `tar czf pannier.tgz dist package.json package-lock.json`.
2. `scp pannier.tgz tern-vps:/opt/pannier/`.
3. SSH in, `cd /opt/pannier`, unpack over the existing `dist/`.
4. `npm ci --omit=dev`.
5. `pm2 restart pannier`.
6. Open the booking page in a browser and click around.

## Why it was replaced
- Step 3 left old files from deleted modules behind, and once a stale `dist/jobs/remind.js` kept running ([[Reminder emails old design]]).
- Between steps 3 and 5 the files and the running process disagreed.
- No way back except rebuilding the previous commit.
- pm2 was dropped in favour of a systemd unit, `pannier.service`.

Current procedure: [[Deploy steps]]. Related setup: [[Local dev setup]].
