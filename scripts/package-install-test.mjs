#!/usr/bin/env node

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  symlinkSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sandbox = mkdtempSync(path.join(tmpdir(), "gke-package-install-"));
const packOutput = path.join(sandbox, "pack");
const installPrefix = path.join(sandbox, "install");
const demoParent = path.join(sandbox, "workspace");
const npmCache = path.join(sandbox, "npm-cache");
const npmBin = process.platform === "win32" ? "npm.cmd" : "npm";

function run(executable, args, options = {}) {
  const { env, ...rest } = options;
  return execFileSync(executable, args, {
    encoding: "utf8",
    stdio: "pipe",
    ...rest,
    env: { ...process.env, npm_config_cache: npmCache, ...env },
  });
}

try {
  mkdirSync(packOutput, { recursive: true });
  mkdirSync(demoParent, { recursive: true });
  const tarballName = run(npmBin, ["pack", "--pack-destination", packOutput, "--json"], {
    cwd: repoRoot,
  });
  const packResult = JSON.parse(tarballName);
  assert.equal(packResult.length, 1);
  const tarball = path.join(packOutput, packResult[0].filename);
  assert.ok(existsSync(tarball), "npm pack must create the release artifact");
  const packedPaths = new Set(packResult[0].files.map((file) => file.path));
  for (const entry of packedPaths) {
    assert.ok(
      !/(^|\/)(?:operations\.sqlite.*|writer\.sqlite.*|notes\.git|replica\.git|work-config\.json|team-destination\.json|team-subject\.txt|team-routing-results\.json|\.env(?:\..*)?)(?:\/|$)/i.test(
        entry,
      ),
      "Operator data must stay out of the artifact",
    );
    if (entry.startsWith("dist/tools/teams/")) {
      assert.match(
        entry,
        /^dist\/tools\/teams\/(cli|main|git|identity|import|index|obsidian|operations|replica|routing|routing-cli|server|sharing|store)\.js$/,
      );
    }
  }
  for (const requiredPath of [
    "dist/tools/teams/cli.js",
    "dist/tools/teams/identity.js",
    "docs/team-operations.md",
    ".github/copilot-instructions.md",
    "AGENTS.md",
    "CLAUDE.md",
    "GEMINI.md",
    "skills/grounded-knowledge-workflow/SKILL.md",
    "skills/grounded-knowledge-workflow/agents/openai.yaml",
  ]) {
    assert.ok(packedPaths.has(requiredPath), `release artifact must include ${requiredPath}`);
  }

  run(npmBin, ["install", "--global", "--prefix", installPrefix, tarball]);
  const gkeBin =
    process.platform === "win32"
      ? path.join(installPrefix, "gke.cmd")
      : path.join(installPrefix, "bin", "gke");
  assert.ok(existsSync(gkeBin), "the installed package must expose the gke executable");
  const installedRoot = path.join(
    installPrefix,
    process.platform === "win32" ? "" : "lib",
    "node_modules",
    packResult[0].name,
  );
  const { version } = JSON.parse(readFileSync(path.join(installedRoot, "package.json"), "utf8"));
  assert.equal(run(gkeBin, ["--version"]).trim(), version);

  // Exercise the tarball from an independent ESM consumer with no TypeScript loader.
  const consumer = path.join(sandbox, "consumer");
  mkdirSync(path.join(consumer, "node_modules"), { recursive: true });
  symlinkSync(installedRoot, path.join(consumer, "node_modules", packResult[0].name), "junction");
  run(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      String.raw`
    import assert from "node:assert/strict";
    import {mkdirSync,writeFileSync} from "node:fs";
    import {createGroundingApplicationService} from "grounded-knowledge-engine/grounding";
    mkdirSync("kb/topics",{recursive:true});
    const service=createGroundingApplicationService({repoRoot:process.cwd(),scanRoots:["kb"],backend:"sqlite"});
    const ask=()=>service.answer({question:"Release checklist",responseMode:"curate"});
    const empty=await ask();
    assert.equal(empty.confidence.score,null);
    assert.deepEqual(empty.citations,[]);
    const file="kb/topics/release.md";
    for(const word of ["amber","indigo"]){
      writeFileSync(file,["# Release checklist","","The release checklist requires "+word+" approval.",""].join("\n"));
      await service.refresh();
      const result=await ask();
      assert.equal(result.citations[0].path,file);
      assert.equal(result.citations[0].line,3);
      assert.ok(result.answer.includes(word));
    }
  `,
    ],
    { cwd: consumer },
  );
  run(gkeBin, ["team", "init", "pilot", "Pilot"], { cwd: consumer });
  assert.ok(existsSync(path.join(consumer, "pilot", "operations.sqlite")));

  const doctor = JSON.parse(run(gkeBin, ["team", "doctor", "pilot"], { cwd: consumer }));
  assert.equal(doctor.mode, "synthetic");
  assert.equal(doctor.storage, "ok");
  run(gkeBin, ["team", "pause", "pilot"], { cwd: consumer });
  run(gkeBin, ["team", "backup", "pilot", "snapshot"], { cwd: consumer });
  run(gkeBin, ["team", "restore", "snapshot", "recovered"], { cwd: consumer });
  assert.equal(
    JSON.parse(run(gkeBin, ["team", "doctor", "recovered"], { cwd: consumer })).paused,
    true,
  );

  run(gkeBin, ["demo", "golden-path"], { cwd: demoParent });
  const demoRoot = path.join(demoParent, "golden-path");
  assert.ok(existsSync(path.join(demoRoot, "kb", "projects", "router-rollout", "project.md")));

  run(gkeBin, ["setup", "--client=codex"], { cwd: demoRoot });
  const codexConfig = readFileSync(path.join(demoRoot, ".codex", "config.toml"), "utf8");
  assert.match(codexConfig, /^\[mcp_servers\.kb\]$/m);
  assert.match(codexConfig, /dist\/tools\/kb-mcp-server\/server\.js/);
  assert.doesNotMatch(codexConfig, /tsx/);
  assert.match(
    codexConfig,
    new RegExp(`KB_MCP_REPO_ROOT = ${JSON.stringify(realpathSync(demoRoot))}`),
  );

  // A packaged install must be able to register itself for every folder, with
  // the KB pinned to the user's workspace rather than the install directory.
  const fakeHome = path.join(sandbox, "home");
  mkdirSync(fakeHome, { recursive: true });
  run(gkeBin, ["setup", "--scope=user", "--client=all", "--skip-smoke"], {
    cwd: demoRoot,
    env: { GKE_MCP_HOME: fakeHome },
  });
  const userClaude = JSON.parse(readFileSync(path.join(fakeHome, ".claude.json"), "utf8"));
  assert.equal(userClaude.mcpServers.kb.env.KB_MCP_REPO_ROOT, realpathSync(demoRoot));
  assert.match(userClaude.mcpServers.kb.args.join(" "), /dist\/tools\/kb-mcp-server\/server\.js/);
  assert.ok(
    userClaude.mcpServers.kb.args.every((arg) => !arg.startsWith(demoRoot)),
    "the server must launch from the installed package, not the workspace",
  );
  const server = userClaude.mcpServers.kb;
  const handshake = run(server.command, server.args, {
    cwd: demoRoot,
    env: { ...server.env, GKE_OTEL: "0" },
    input:
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2024-11-05" },
      }) + "\n",
    timeout: 15000,
  });
  assert.equal(JSON.parse(handshake).result.serverInfo.version, version);
  const userGemini = JSON.parse(
    readFileSync(path.join(fakeHome, ".gemini", "settings.json"), "utf8"),
  );
  assert.equal(userGemini.mcpServers.kb.env.KB_MCP_REPO_ROOT, realpathSync(demoRoot));

  // Re-running is idempotent; pointing the same global name at a second
  // workspace must fail loudly instead of silently shadowing the first.
  run(gkeBin, ["setup", "--scope=user", "--client=all", "--skip-smoke"], {
    cwd: demoRoot,
    env: { GKE_MCP_HOME: fakeHome },
  });
  run(gkeBin, ["demo", "second-vault"], { cwd: demoParent });
  const secondRoot = path.join(demoParent, "second-vault");
  assert.throws(
    () =>
      run(gkeBin, ["setup", "--scope=user", "--client=claude", "--skip-smoke"], {
        cwd: secondRoot,
        env: { GKE_MCP_HOME: fakeHome },
      }),
    /already registered at user scope/i,
  );
  run(gkeBin, ["setup", "--scope=user", "--client=claude", "--skip-smoke", "--force"], {
    cwd: secondRoot,
    env: { GKE_MCP_HOME: fakeHome },
  });
  const repointed = JSON.parse(readFileSync(path.join(fakeHome, ".claude.json"), "utf8"));
  assert.equal(repointed.mcpServers.kb.env.KB_MCP_REPO_ROOT, realpathSync(secondRoot));

  const resume = run(gkeBin, ["project", "resume", "router-rollout", "--repo-root", demoRoot], {
    cwd: demoRoot,
  });
  assert.match(resume, /## Do next/);
  assert.match(resume, /Router Rollout/);

  console.log("Packaged CLI install, setup, smoke, demo, and resume test passed.");
} finally {
  rmSync(sandbox, { recursive: true, force: true });
}
