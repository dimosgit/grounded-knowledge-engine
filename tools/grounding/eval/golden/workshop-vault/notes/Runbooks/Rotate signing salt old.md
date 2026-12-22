# Rotate signing salt (old)

**Superseded by [[Rotate signing salt]].** The single-value method below signs everybody out.

## Steps then
1. Generate a new random value of 32 bytes, base64 encoded.
2. Edit the env file and replace `PANNIER_SALT`.
3. `systemctl restart pannier`.

## Effect
Every cookie signed with the old salt fails verification. Staff must sign in again (PN-4301), and every visitor in the middle of a booking form loses it. We did this once on a Saturday at 10:20 and had three phone calls within ten minutes.

## Why replaced
Rotation was being put off for exactly that reason. The two-key overlap in [[Rotate signing salt]] removes the interruption. The old config key `PANNIER_SALT` no longer exists; see [[Config keys reference]] for the two new ones.
