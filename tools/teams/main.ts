import { runTeam } from "./cli.js";
process.exitCode = await runTeam(process.argv.slice(2));
