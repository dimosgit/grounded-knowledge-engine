import { existsSync, readFileSync } from "node:fs";

// Source lives in tools/ and the installed build lives in dist/tools/.
const manifest = new URL("../package.json", import.meta.url);
export const packageVersion: string = JSON.parse(
  readFileSync(
    existsSync(manifest) ? manifest : new URL("../../package.json", import.meta.url),
    "utf8",
  ),
).version;
