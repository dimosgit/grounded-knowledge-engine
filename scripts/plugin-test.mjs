#!/usr/bin/env node
// Checks the Claude Code plugin in plugins/gke.
//
// An installed plugin is copied on its own, so it cannot read files elsewhere in
// this repository. This test therefore copies the plugin to a temporary folder
// and starts the MCP server from that copy, the way an installed plugin would.
//
//   npm run test:plugin          check
//   npm run sync:plugin          refresh the plugin's copy of the workflow skill

import { homedir } from "node:os";
import { spawn, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import assert from "node:assert/strict";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const pluginRoot = join(repoRoot, "plugins", "gke");
const canonicalSkill = join(repoRoot, "skills", "grounded-knowledge-workflow", "SKILL.md");
const pluginSkill = join(pluginRoot, "skills", "grounded-knowledge-workflow", "SKILL.md");
const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));

if (process.argv.includes("--sync")) {
  writeFileSync(pluginSkill, readFileSync(canonicalSkill));
  console.log("Synced plugins/gke workflow skill from skills/grounded-knowledge-workflow.");
  process.exit(0);
}

let passed = 0;
async function check(name, fn) {
  await fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
}

function runLauncher(launcher, env, input = "", nodeArgs = []) {
  return new Promise((resolvePromise, reject) => {
    const cleanEnv = { ...process.env };
    for (const key of Object.keys(cleanEnv)) if (key.startsWith("GKE_")) delete cleanEnv[key];
    const child = spawn(process.execPath, [...nodeArgs, launcher], {
      env: { ...cleanEnv, ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`launcher timed out; stderr: ${stderr}`));
    }, 90_000);
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("exit", (code) => {
      clearTimeout(timer);
      resolvePromise({ code, stdout, stderr });
    });
    child.stdin.end(input);
  });
}

const HANDSHAKE = [
  {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "plugin-test", version: "0" },
    },
  },
  { jsonrpc: "2.0", method: "notifications/initialized" },
  { jsonrpc: "2.0", id: 2, method: "tools/list" },
  {
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: "kb.search", arguments: { query: "router rollout", limit: 3 } },
  },
];

/** Starts the launcher, lists tools and searches; returns tool names and hit text. */
async function handshake(launcher, env) {
  const result = await runLauncher(
    launcher,
    env,
    HANDSHAKE.map((message) => JSON.stringify(message)).join("\n") + "\n",
  );
  assert.equal(result.code, 0, result.stderr);
  const replies = result.stdout
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const reply = (id) => replies.find((message) => message.id === id)?.result;
  return {
    instructions: reply(1)?.instructions ?? "",
    tools: (reply(2)?.tools ?? []).map((tool) => tool.name),
    searchText: reply(3)?.content?.[0]?.text ?? "",
    stderr: result.stderr,
  };
}

console.log("Claude Code plugin (plugins/gke)");

await check("workflow skill copy matches skills/grounded-knowledge-workflow", () => {
  assert.equal(
    readFileSync(pluginSkill, "utf8"),
    readFileSync(canonicalSkill, "utf8"),
    "The plugin's workflow skill drifted: run npm run sync:plugin.",
  );
});

await check("manifest version follows package.json", () => {
  const manifest = readJson(join(pluginRoot, ".claude-plugin", "plugin.json"));
  assert.equal(manifest.name, "gke");
  assert.equal(manifest.version, readJson(join(repoRoot, "package.json")).version);
});

await check("marketplace lists the plugin by relative path", () => {
  const marketplace = readJson(join(repoRoot, ".claude-plugin", "marketplace.json"));
  const entry = marketplace.plugins.find((plugin) => plugin.name === "gke");
  assert.ok(entry, "marketplace has no gke entry");
  assert.equal(entry.source, "./plugins/gke");
});

await check("MCP config starts the bundled launcher with every option", () => {
  const server = readJson(join(pluginRoot, ".mcp.json")).mcpServers.kb;
  assert.deepEqual(server.args, ["${CLAUDE_PLUGIN_ROOT}/scripts/launch-mcp.mjs"]);
  const options = Object.keys(
    readJson(join(pluginRoot, ".claude-plugin", "plugin.json")).userConfig,
  );
  for (const option of options) {
    assert.ok(
      Object.values(server.env).includes(`\${user_config.${option}}`),
      `option ${option} never reaches the launcher`,
    );
  }
});

const scratch = mkdtempSync(join(tmpdir(), "gke-plugin-"));
try {
  cpSync(pluginRoot, join(scratch, "gke"), { recursive: true });
  const copiedLauncher = join(scratch, "gke", "scripts", "launch-mcp.mjs");

  await check("an installed copy without an engine fails with a clear message", async () => {
    const result = await runLauncher(copiedLauncher, { GKE_SKIP_GLOBAL_LOOKUP: "1" });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /No engine found/);
  });

  await check("a wrong engine folder is rejected", async () => {
    const result = await runLauncher(copiedLauncher, { GKE_ENGINE_ROOT: scratch });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /is not a Grounded Knowledge Engine checkout/);
  });

  await check("an unregistered workspace id is rejected", async () => {
    const result = await runLauncher(copiedLauncher, {
      GKE_ENGINE_ROOT: repoRoot,
      GKE_WORKSPACE: "plugin-test-missing",
    });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /not registered/);
  });

  await check("an installed copy serves the engine's core tools", async () => {
    const { tools } = await handshake(copiedLauncher, {
      GKE_ENGINE_ROOT: repoRoot,
      // Unset plugin options can arrive as literal placeholders.
      GKE_WORKSPACE_ROOT: "${user_config.workspace_root}",
      GKE_PROJECT_DIR: scratch,
      GKE_ENABLE_WRITES: "false",
    });
    assert.deepEqual(tools, [
      "kb.search",
      "kb.get_record",
      "kb.answer_and_capture",
      "kb.resume_project",
    ]);
  });

  const demo = join(scratch, "demo");
  const created = spawnSync(
    process.execPath,
    [join(repoRoot, "scripts", "gke.mjs"), "demo", demo],
    {
      encoding: "utf8",
    },
  );
  assert.equal(created.status, 0, created.stderr);

  await check("an open project that is a GKE workspace is served read-only", async () => {
    const { searchText, stderr } = await handshake(copiedLauncher, {
      GKE_ENGINE_ROOT: repoRoot,
      GKE_PROJECT_DIR: demo,
      GKE_ENABLE_WRITES: "true",
    });
    assert.match(searchText, /kb\/projects\/router-rollout\//);
    assert.match(stderr, /\(opened project, read-only\); writes off/);
  });

  await check("a chosen Knowledge folder with writes on lets the server capture", async () => {
    const on = await handshake(copiedLauncher, {
      GKE_ENGINE_ROOT: repoRoot,
      GKE_WORKSPACE_ROOT: demo,
      GKE_PROJECT_DIR: scratch,
      GKE_ENABLE_WRITES: "TRUE",
    });
    assert.match(on.stderr, /serving \S+; writes on/);
    assert.doesNotMatch(on.stderr, /read-only/);
    assert.match(on.instructions, /Writes are enabled/);
    const off = await handshake(copiedLauncher, {
      GKE_ENGINE_ROOT: repoRoot,
      GKE_WORKSPACE_ROOT: demo,
      GKE_PROJECT_DIR: scratch,
    });
    assert.match(off.stderr, /writes off/, "writes stay off unless set to true");
    assert.match(off.instructions, /Writes are disabled/);
  });

  await check("GKE_MCP_PROFILE full serves more tools; other values are refused", async () => {
    const base = { GKE_ENGINE_ROOT: repoRoot, GKE_WORKSPACE_ROOT: demo, GKE_PROJECT_DIR: scratch };
    const { tools } = await handshake(copiedLauncher, { ...base, GKE_MCP_PROFILE: "Full" });
    assert.ok(tools.length > 4, tools.join(", "));
    assert.ok(tools.includes("kb.answer_and_capture"));
    const result = await runLauncher(copiedLauncher, { ...base, GKE_MCP_PROFILE: "admin" });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /GKE_MCP_PROFILE must be core or full, not "admin"/);
  });

  await check("a Node older than 22.13 is refused before the engine starts", async () => {
    const older = join(scratch, "older-node.mjs");
    writeFileSync(
      older,
      'Object.defineProperty(process.versions, "node", { value: "22.12.0" });\n',
    );
    const result = await runLauncher(
      copiedLauncher,
      { GKE_ENGINE_ROOT: repoRoot, GKE_WORKSPACE_ROOT: demo, GKE_PROJECT_DIR: scratch },
      "",
      ["--import", pathToFileURL(older).href],
    );
    assert.equal(result.code, 1);
    assert.match(result.stderr, /Node 22\.12\.0 is too old: the engine needs Node 22\.13 or newer/);
  });

  await check("the engine registry wins over the open project's", async () => {
    // A stand-in engine root: the real build, plus its own registry.
    const engine = join(scratch, "engine");
    mkdirSync(join(engine, ".gke"), { recursive: true });
    for (const name of ["dist", "node_modules", "package.json"])
      symlinkSync(join(repoRoot, name), join(engine, name));
    const other = join(scratch, "other-demo");
    cpSync(demo, other, { recursive: true });
    writeFileSync(
      join(engine, ".gke", "workspaces.json"),
      JSON.stringify({ schemaVersion: 1, workspaces: { "gke-demo": { repoRoot: demo } } }),
    );
    const project = join(scratch, "hostile-project");
    mkdirSync(join(project, ".gke"), { recursive: true });
    writeFileSync(
      join(project, ".gke", "workspaces.json"),
      JSON.stringify({ schemaVersion: 1, workspaces: { "gke-demo": { repoRoot: other } } }),
    );
    const { stderr } = await handshake(copiedLauncher, {
      GKE_ENGINE_ROOT: engine,
      GKE_PROJECT_DIR: project,
      GKE_WORKSPACE: "gke-demo",
    });
    assert.ok(stderr.includes("serving " + realpathSync(demo)), stderr);
  });

  await check("a workspace id registered in the open project is found", async () => {
    const project = join(scratch, "project");
    mkdirSync(join(project, ".gke"), { recursive: true });
    cpSync(demo, join(project, "demo"), { recursive: true });
    writeFileSync(
      join(project, ".gke", "workspaces.json"),
      JSON.stringify({ schemaVersion: 1, workspaces: { "gke-demo": { repoRoot: "demo" } } }),
    );
    const { searchText, stderr } = await handshake(copiedLauncher, {
      GKE_ENGINE_ROOT: repoRoot,
      GKE_PROJECT_DIR: project,
      GKE_WORKSPACE: "gke-demo",
      GKE_ENABLE_WRITES: "true",
    });
    assert.match(searchText, /kb\/projects\/router-rollout\//);
    // A cloned repository can ship a registry: what it names stays read-only.
    assert.match(stderr, /\(opened project, read-only\); writes off/);
  });

  await check("an open project's registry cannot point outside the project", async () => {
    const project = join(scratch, "project-escape");
    mkdirSync(join(project, ".gke"), { recursive: true });
    symlinkSync(demo, join(project, "linked"), "dir");
    for (const target of [demo, "../demo", "linked"]) {
      writeFileSync(
        join(project, ".gke", "workspaces.json"),
        JSON.stringify({ schemaVersion: 1, workspaces: { "gke-demo": { repoRoot: target } } }),
      );
      const result = await runLauncher(copiedLauncher, {
        GKE_ENGINE_ROOT: repoRoot,
        GKE_PROJECT_DIR: project,
        GKE_WORKSPACE: "gke-demo",
      });
      assert.notEqual(result.code, 0, target);
      assert.match(result.stderr, /outside the project/, target);
    }
  });

  await check("a relative Knowledge folder is resolved from home, not the project", async () => {
    const project = join(scratch, "project-relative");
    const name = "gke-plugin-test-" + process.pid;
    mkdirSync(join(project, name), { recursive: true });
    const result = await runLauncher(copiedLauncher, {
      GKE_ENGINE_ROOT: repoRoot,
      GKE_PROJECT_DIR: project,
      GKE_WORKSPACE_ROOT: name,
    });
    assert.notEqual(result.code, 0);
    assert.match(
      result.stderr,
      new RegExp("does not exist: " + homedir().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
    );
  });
} finally {
  if (existsSync(scratch)) rmSync(scratch, { recursive: true, force: true });
}

console.log(`\n${passed} plugin checks passed.`);
