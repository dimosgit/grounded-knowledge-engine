#!/usr/bin/env node
/**
 * Opt-in OpenTelemetry tracing test.
 *
 * Runs the real stdio MCP server against a throwaway KB and a local OTLP/HTTP
 * receiver, then proves three things:
 *
 *   1. OFF BY DEFAULT — without GKE_OTEL=1, nothing is exported, even when an
 *      OTLP endpoint is configured.
 *   2. TRACES AND METRICS — with the opt-in, tool calls arrive as spans: one
 *      server span per MCP request plus answer, retrieve and capture child
 *      spans; counters and histograms arrive at /v1/metrics.
 *   4. EVAL RUNS — the evaluator exports a run span, per-case spans and a
 *      gke.eval.cases counter, without case queries or ids by default.
 *   3. NO CONTENT — the exported payload never contains the question, the note
 *      text, or the KB path, only names, counts, enums, and timings.
 *
 * Run with: `npm run test:telemetry`.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { promisify } from "node:util";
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

async function bundleBoundaryCheck(): Promise<void> {
  // The Cockpit bundles the grounding service with its own npm tree, which has
  // no OpenTelemetry packages. Only otel.ts and its callers may import them.
  const bundled = [
    "tools/grounding/grounding-application-service.ts",
    "tools/telemetry/attributes.ts",
  ];
  for (const file of bundled) {
    const source = await fs.readFile(path.join(process.cwd(), file), "utf8");
    assert.ok(!source.includes("@opentelemetry/"), `${file} must not import OpenTelemetry`);
    assert.ok(!source.includes("telemetry/otel"), `${file} must not import otel.ts`);
  }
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
  await bundleBoundaryCheck();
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
    assert.ok(
      receiver.received.some((r) => r.path === "/v1/traces"),
      "expected trace exports",
    );
    assert.ok(
      receiver.received.some((r) => r.path === "/v1/metrics"),
      "expected metric exports",
    );
    assert.ok(receiver.received.every((r) => ["/v1/traces", "/v1/metrics"].includes(r.path)));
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
      "gke.retrieve",
      "gke.retrieval.cache_hit",
      "gke.answers",
      "gke.captures",
      "gke.stage.duration",
      "gke.retrieval.hits",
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

    // 4. Eval runs: run span, per-case spans and counters; no case text or ids by default.
    receiver.received.length = 0;
    const evalFile = path.join(process.cwd(), "tools/grounding/eval/qa-set.json");
    const { cases } = JSON.parse(await fs.readFile(evalFile, "utf8"));
    await promisify(execFile)(
      process.execPath,
      [
        "--import",
        "tsx",
        "tools/grounding/evaluate-retrieval.ts",
        "--file",
        evalFile,
        "--scan-root",
        "demo-kb",
        "--refresh",
        "--deterministic",
        "--backend",
        "bm25",
      ],
      {
        env: {
          ...process.env,
          GKE_OTEL: "1",
          OTEL_EXPORTER_OTLP_ENDPOINT: receiver.url,
          OTEL_BSP_SCHEDULE_DELAY: "50",
        },
      },
    );
    const evalPayload = receiver.received.map((r) => r.body).join("\n");
    for (const expected of [
      "gke.eval.run",
      "gke.eval.case",
      "gke.eval.cases",
      "gke.eval.mrr_at_k",
    ]) {
      assert.ok(evalPayload.includes(expected), `eval telemetry should include '${expected}'`);
    }
    for (const item of cases) {
      assert.ok(!evalPayload.includes(item.query), "eval telemetry must not contain case queries");
      assert.ok(!evalPayload.includes(`"${item.id}"`), "case ids need GKE_OTEL_EVAL_CASE_IDS=1");
    }

    console.log(
      `Telemetry test passed: off by default, ${receiver.received.length} OTLP export(s) (traces and metrics) plus eval runs, no content.`,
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
