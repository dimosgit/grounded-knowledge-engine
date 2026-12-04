#!/usr/bin/env node
/**
 * Opt-in OpenTelemetry tracing test.
 *
 * Runs the real stdio MCP server against a throwaway KB and a local OTLP/HTTP
 * receiver, then proves three things:
 *
 *   1. OFF BY DEFAULT — without GKE_OTEL=1, nothing is exported, even when an
 *      OTLP endpoint is configured.
 *   2. TRACES — with the opt-in, tool calls arrive as spans: one server span per
 *      MCP request plus child spans for the answer and capture stages.
 *   3. NO CONTENT — the exported payload never contains the question, the note
 *      text, or the KB path, only names, counts, enums, and timings.
 *
 * Run with: `npm run test:telemetry`.
 */
import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { spawnKbServer } from "../kb-mcp-server/mcp-client.js";
import { safeAttributes, telemetryRequested } from "./otel.js";

const NOTE_CANARY = "QUOKKANOTE4417";
const QUESTION_CANARY = "PELICANASK9083";

interface Received {
  path: string;
  body: string;
}

async function startReceiver(): Promise<{ url: string; received: Received[]; close: () => void }> {
  const received: Received[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      received.push({ path: req.url || "", body: Buffer.concat(chunks).toString("utf8") });
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, received, close: () => server.close() };
}

async function seedKb(repoRoot: string): Promise<void> {
  const kb = path.join(repoRoot, "kb");
  await fs.mkdir(path.join(kb, "topics"), { recursive: true });
  await fs.writeFile(path.join(kb, "index.md"), "# Sandbox KB\n\nTelemetry test.\n", "utf8");
  await fs.writeFile(
    path.join(kb, "topics", "release-checklist.md"),
    `# Release checklist\n\nThe release checklist requires a signed tag and the ${NOTE_CANARY} approval before deploy.\n`,
    "utf8",
  );
}

/** Run one server session, close stdin, and wait for the flushed exit. */
async function runSession(repoRoot: string, env: Record<string, string>): Promise<void> {
  const { child, client } = spawnKbServer({
    KB_MCP_REPO_ROOT: repoRoot,
    KB_MCP_SCAN_ROOTS: "kb",
    KB_MCP_PROFILE: "core",
    KB_MCP_LOG_LEVEL: "error",
    OTEL_BSP_SCHEDULE_DELAY: "50",
    ...env,
  });
  const exited = once(child, "exit");
  await client.initialize("gke-telemetry-test");
  await client.callTool("kb.answer_and_capture", {
    question: `What does the release checklist require ${QUESTION_CANARY}?`,
    captureStrategy: "none",
    responseFormat: "compact",
  });
  await client.callTool("kb.search", { query: `release checklist ${QUESTION_CANARY}` });
  child.stdin.end();
  const [code] = (await Promise.race([
    exited,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error("server did not exit")), 15000).unref(),
    ),
  ])) as [number | null];
  assert.equal(code, 0, "server should exit cleanly after flushing telemetry");
}

function unitChecks(): void {
  assert.equal(telemetryRequested({}), false);
  assert.equal(telemetryRequested({ GKE_OTEL: "1" }), false, "opt-in alone needs an endpoint");
  assert.equal(telemetryRequested({ OTEL_EXPORTER_OTLP_ENDPOINT: "http://x" }), false);
  assert.equal(
    telemetryRequested({ GKE_OTEL: "true", OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "http://x" }),
    true,
  );
  assert.deepEqual(
    safeAttributes(
      { n: 3, nan: Number.NaN, ok: true, mode: "sqlite", text: "secret question", missing: null },
      { mode: ["bm25", "sqlite"] },
    ),
    { n: 3, ok: true, mode: "sqlite" },
  );
}

async function main(): Promise<void> {
  unitChecks();
  const repoRoot = await fs.mkdtemp(path.join(os.tmpdir(), "gke-otel-"));
  const receiver = await startReceiver();
  try {
    await seedKb(repoRoot);

    // 1. Off by default: an endpoint without the opt-in exports nothing.
    await runSession(repoRoot, { OTEL_EXPORTER_OTLP_ENDPOINT: receiver.url });
    assert.equal(receiver.received.length, 0, "telemetry must stay off without GKE_OTEL=1");

    // 2. Opted in: spans arrive at /v1/traces.
    await runSession(repoRoot, {
      GKE_OTEL: "1",
      OTEL_EXPORTER_OTLP_ENDPOINT: receiver.url,
      OTEL_SERVICE_NAME: "gke-telemetry-test",
    });
    assert.ok(receiver.received.length > 0, "expected at least one OTLP export");
    assert.ok(receiver.received.every((r) => r.path === "/v1/traces"));
    const payload = receiver.received.map((r) => r.body).join("\n");
    for (const expected of [
      "gke-telemetry-test",
      "tools/call kb.answer_and_capture",
      "tools/call kb.search",
      "gke.answer",
      "gke.capture",
      "gen_ai.tool.name",
      "gke.retrieval.hit_count",
      "gke.timing.retrieval_ms",
    ]) {
      assert.ok(payload.includes(expected), `exported spans should include '${expected}'`);
    }

    // 3. No content leaves the machine.
    for (const forbidden of [
      NOTE_CANARY,
      QUESTION_CANARY,
      "release checklist",
      "release-checklist",
      repoRoot,
    ]) {
      assert.ok(!payload.includes(forbidden), `exported spans must not contain '${forbidden}'`);
    }

    console.log(
      `Telemetry test passed: off by default, ${receiver.received.length} OTLP export(s), no content.`,
    );
  } finally {
    receiver.close();
    await fs.rm(repoRoot, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
