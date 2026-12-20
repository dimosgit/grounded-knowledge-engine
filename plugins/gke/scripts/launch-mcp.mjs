#!/usr/bin/env node
// Starts the Grounded Knowledge Engine MCP server for the Claude Code plugin.
//
// The plugin ships no engine code. It needs a local engine checkout and a
// knowledge workspace, both chosen per machine:
//
//   GKE_ENGINE_ROOT     engine checkout or install (found automatically from a
//                       global npm install, or when loaded from inside the
//                       checkout with --plugin-dir)
//   GKE_WORKSPACE_ROOT  knowledge folder to serve (a relative path is relative
//                       to the home folder); defaults to the open project when
//                       it is a GKE workspace (always read-only), else the
//                       engine root
//   GKE_WORKSPACE       workspace id registered with gke setup, used when
//                       GKE_WORKSPACE_ROOT is empty; the engine's registry is
//                       checked before the open project's, and a workspace
//                       found only in the open project's is read-only
//   GKE_PROJECT_DIR     the project Claude Code is open in
//   GKE_ENABLE_WRITES   "true" lets the server capture; named workspaces still
//                       honour their own read-only setting
//   GKE_MCP_PROFILE     core (default) or full
//
// Every failure exits non-zero with one plain sentence on stderr, so the MCP
// panel shows what to fix instead of a silent dead server.

import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";

const SERVER_SOURCE_REL = "tools/kb-mcp-server/server.ts";
const SERVER_COMPILED_REL = "dist/tools/kb-mcp-server/server.js";
const TSX_CLI_REL = "node_modules/tsx/dist/cli.mjs";
const REGISTRY_REL = ".gke/workspaces.json";

function fail(message) {
  process.stderr.write(`[gke plugin] ${message}\n`);
  process.exit(1);
}

function setting(name) {
  const value = String(process.env[name] ?? "").trim();
  // An unset plugin option can arrive as its own unexpanded placeholder.
  if (!value || /^\$\{.*\}$/.test(value)) return "";
  return value.startsWith("~/") ? join(homedir(), value.slice(2)) : value;
}

function isDirectory(path) {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function isEngineRoot(path) {
  return existsSync(join(path, SERVER_SOURCE_REL)) || existsSync(join(path, SERVER_COMPILED_REL));
}

function findEngineRoot() {
  const configured = setting("GKE_ENGINE_ROOT");
  if (configured) {
    const root = resolve(configured);
    if (!isEngineRoot(root)) {
      fail(
        `GKE_ENGINE_ROOT (${root}) is not a Grounded Knowledge Engine checkout. ` +
          "Point it at the folder that contains tools/kb-mcp-server.",
      );
    }
    return realpathSync(root);
  }
  // Loaded with --plugin-dir from inside the checkout: walk up to the engine.
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let depth = 0; depth < 6; depth += 1) {
    if (isEngineRoot(dir)) return realpathSync(dir);
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  // Installed with npm install --global (the README quick start).
  const globalRoot = npmGlobalRoot();
  if (globalRoot) {
    const installed = join(globalRoot, "grounded-knowledge-engine");
    if (isEngineRoot(installed)) {
      const root = realpathSync(installed);
      // An engine found automatically must not come from the opened project.
      if (!insideProject(root)) return root;
    }
  }
  fail(
    "No engine found. Install it with npm install --global (see the README quick start), " +
      "or set the plugin's Engine folder option (GKE_ENGINE_ROOT) to a built checkout.",
  );
}

function npmGlobalRoot() {
  if (setting("GKE_SKIP_GLOBAL_LOOKUP") === "1") return "";
  // Run npm from the home folder: Windows looks up npm.cmd in the current
  // folder first, so starting it inside an opened (possibly untrusted)
  // project could run a planted file.
  const result = spawnSync("npm", ["root", "--global"], {
    cwd: homedir(),
    encoding: "utf8",
    shell: process.platform === "win32",
    timeout: 10_000,
  });
  return result.status === 0 ? result.stdout.trim() : "";
}

function insideProject(path) {
  const project = projectDir();
  let real = project;
  try {
    real = realpathSync(project);
  } catch {
    // A missing project folder holds nothing to trust.
  }
  return path === real || path.startsWith(real + sep);
}

function projectDir() {
  return resolve(setting("GKE_PROJECT_DIR") || process.cwd());
}

// A source checkout keeps its registry in the engine; gke setup keeps it in the
// folder it ran in. The engine's registry wins, so an opened project can never
// redirect a workspace id the user registered there. A workspace found only in
// the opened project's registry is served read-only: a cloned repository can
// ship a registry, and it must not be able to choose where captures go.
function readRegisteredRoot(engineRoot, workspaceId) {
  const folders = [...new Set([engineRoot, projectDir()])];
  for (const folder of folders) {
    const registryPath = join(folder, REGISTRY_REL);
    if (!existsSync(registryPath)) continue;
    let registry;
    try {
      registry = JSON.parse(readFileSync(registryPath, "utf8"));
    } catch {
      fail(`The workspace registry at ${registryPath} is not valid JSON.`);
    }
    const entry = registry?.workspaces?.[workspaceId];
    if (entry && typeof entry.repoRoot === "string" && entry.repoRoot.trim()) {
      const root = resolve(folder, entry.repoRoot);
      const fromProject = folder !== engineRoot;
      if (fromProject) {
        // A cloned repository can ship a registry. It may only name a folder
        // inside the project, never another folder on this computer.
        let real = root;
        try {
          real = realpathSync(root);
        } catch {
          // A missing folder is reported where the root is checked.
        }
        if (!insideProject(real)) {
          fail(
            `The opened project's registry points workspace "${workspaceId}" outside the project. ` +
              `Register it with gke setup --workspace ${workspaceId} --workspace-root <folder>, or set Knowledge folder.`,
          );
        }
      }
      return { root, fromProject };
    }
  }
  fail(
    `Workspace "${workspaceId}" is not registered. Register it with ` +
      `gke setup --workspace ${workspaceId} --workspace-root <folder>, or set Knowledge folder.`,
  );
}

function resolveWorkspace(engineRoot) {
  const rootSetting = setting("GKE_WORKSPACE_ROOT");
  const workspaceId = setting("GKE_WORKSPACE").toLowerCase();
  if (workspaceId && !/^[a-z0-9][a-z0-9-]{0,63}$/.test(workspaceId)) {
    fail(`Workspace id "${workspaceId}" must be a lowercase slug.`);
  }
  if (!rootSetting && !workspaceId) {
    // An open project that is itself a GKE workspace (gke demo, a vault) is
    // served instead of the engine's own knowledge base. Nobody chose it, and a
    // cloned repository can contain one, so it is read-only.
    const project = projectDir();
    const isWorkspace = existsSync(join(project, ".gke", "workspace.json"));
    const root = realpathSync(isWorkspace ? project : engineRoot);
    return { root, id: "", automatic: root !== engineRoot };
  }
  // A relative Knowledge folder is relative to the home folder, never to the
  // opened project, so a project cannot supply a folder of the same name.
  const registered = rootSetting ? null : readRegisteredRoot(engineRoot, workspaceId);
  const requested = rootSetting ? resolve(homedir(), rootSetting) : registered.root;
  if (!isDirectory(requested)) fail(`Workspace folder does not exist: ${requested}`);
  return {
    root: realpathSync(requested),
    id: workspaceId,
    automatic: Boolean(registered?.fromProject),
  };
}

function resolveRuntime(engineRoot) {
  const compiled = join(engineRoot, SERVER_COMPILED_REL);
  if (existsSync(compiled)) return [compiled];
  const tsx = join(engineRoot, TSX_CLI_REL);
  const source = join(engineRoot, SERVER_SOURCE_REL);
  if (existsSync(tsx) && existsSync(source)) return [tsx, source];
  fail(`The engine at ${engineRoot} is not installed: run npm install && npm run build there.`);
}

const [major, minor] = process.versions.node.split(".").map(Number);
if (major < 22 || (major === 22 && minor < 13)) {
  fail(`Node ${process.versions.node} is too old: the engine needs Node 22.13 or newer.`);
}

const engineRoot = findEngineRoot();
const workspace = resolveWorkspace(engineRoot);
const profile = (setting("GKE_MCP_PROFILE") || "core").toLowerCase();
if (profile !== "core" && profile !== "full") {
  fail(`GKE_MCP_PROFILE must be core or full, not "${profile}".`);
}

const env = { ...process.env, KB_MCP_PROFILE: profile, KB_MCP_REPO_ROOT: workspace.root };
if (workspace.id) env.KB_MCP_WORKSPACE_ID = workspace.id;
// Writes need an explicit yes; the server still refuses them for a workspace
// whose own .gke/workspace.json is read-only.
const writes = setting("GKE_ENABLE_WRITES").toLowerCase() === "true" && !workspace.automatic;
env.KB_MCP_ENABLE_WRITES = writes ? "true" : "false";
process.stderr.write(
  `[gke plugin] serving ${workspace.root}${workspace.automatic ? " (opened project, read-only)" : ""}; writes ${writes ? "on" : "off"}\n`,
);

const child = spawn(process.execPath, resolveRuntime(engineRoot), { env, stdio: "inherit" });
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => child.kill(signal));
}
child.on("error", (error) => fail(`Could not start the engine: ${error.message}`));
child.on("exit", (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  else process.exit(code ?? 0);
});
