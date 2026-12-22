#!/usr/bin/env node
/**
 * Run the stdio MCP server and evaluator against a local OTLP/HTTP receiver.
 * Verify opt-in, independent signal routing, resource identity and privacy.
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
const HEADER_CANARY = "TESTHEADER5542";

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
async function runSession(repoRoot: string, env: Record<string, string>): Promise<string> {
  const { child, client } = spawnKbServer({
    KB_MCP_REPO_ROOT: repoRoot,
    KB_MCP_SCAN_ROOTS: "kb",
    KB_MCP_PROFILE: "core",
    KB_MCP_LOG_LEVEL: "info",
    OTEL_BSP_SCHEDULE_DELAY: "50",
    OTEL_EXPORTER_OTLP_HEADERS: `X-Test=${HEADER_CANARY}`,
    ...env,
  });
  let log = "";
  child.stderr.on("data", (chunk) => {
    log += chunk;
  });
  const exited = once(child, "close");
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
  return log;
}

interface Destinations {
  traces?: string;
  metrics?: string;
}

function assertExports(
  received: Received[],
  destinations: Destinations,
  serviceName: string,
  version: string,
): string {
  assert.deepEqual(new Set(received.map((r) => r.path)), new Set(Object.values(destinations)));
  for (const { path, body } of received) {
    const data = JSON.parse(body);
    const key = path === destinations.traces ? "resourceSpans" : "resourceMetrics";
    assert.deepEqual(Object.keys(data), [key], `unexpected signal at ${path}`);
    assert.ok(data[key].length, `missing resource at ${path}`);
    for (const { resource } of data[key]) {
      const attributes = Object.fromEntries(
        resource.attributes.map(
          ({ key, value }: { key: string; value: { stringValue?: string } }) => [
            key,
            value.stringValue,
          ],
        ),
      );
      assert.equal(attributes["service.name"], serviceName);
      assert.equal(attributes["service.version"], version);
    }
  }
  return received.map((r) => r.body).join("\n");
}

interface OtlpAttribute {
  key: string;
  value: { stringValue?: string };
}

/** Failed-capture data points in exported OTLP/JSON metric bodies. */
function failedCapturePoints(payload: string): { strategy?: string; value: number }[] {
  const points: { strategy?: string; value: number }[] = [];
  for (const line of payload.split("\n")) {
    const data = JSON.parse(line);
    for (const resource of data.resourceMetrics ?? []) {
      for (const scope of resource.scopeMetrics ?? []) {
        for (const metric of scope.metrics ?? []) {
          if (metric.name !== "gke.captures") continue;
          for (const point of metric.sum?.dataPoints ?? []) {
            const attributes = Object.fromEntries(
              (point.attributes as OtlpAttribute[]).map(({ key, value }) => [
                key,
                value.stringValue,
              ]),
            );
            if (attributes["gke.capture.action"] !== "failed") continue;
            // Proto3 JSON leaves out a zero value.
            points.push({
              strategy: attributes["gke.capture.strategy"],
              value: Number(point.asInt ?? point.asDouble ?? 0),
            });
          }
        }
      }
    }
  }
  // Each periodic export repeats a cumulative series; keep one point per strategy.
  return [...new Map(points.map((point) => [point.strategy, point])).values()];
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
  assert.equal(telemetryRequested({ GKE_OTEL: "1", OTEL_EXPORTER_OTLP_ENDPOINT: " " }), false);
  assert.equal(
    telemetryRequested({ GKE_OTEL: "1", OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "invalid" }),
    false,
  );
  assert.equal(
    telemetryRequested({ GKE_OTEL: "1", OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: "http://x" }),
    true,
  );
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
  // Never send test data to a developer's collector or forward their headers.
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("OTEL_") || key.startsWith("GKE_OTEL")) delete process.env[key];
  }
  const { version } = JSON.parse(await fs.readFile("package.json", "utf8"));
  const repoRoot = await fs.mkdtemp(path.join(os.tmpdir(), "gke-otel-"));
  const receiver = await startReceiver();
  try {
    await seedKb(repoRoot);

    const common = { OTEL_EXPORTER_OTLP_ENDPOINT: receiver.url };
    const traces = { OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: `${receiver.url}/custom-traces` };
    const metrics = { OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: `${receiver.url}/custom-metrics` };
    const defaults = { traces: "/v1/traces", metrics: "/v1/metrics" };
    async function checkSession(env: Record<string, string>, expected: Destinations) {
      const log = await runSession(repoRoot, env);
      const names = Object.keys(expected).join(" and ");
      assert.ok(
        names ? log.includes(`OpenTelemetry ${names} enabled`) : !log.includes("OpenTelemetry"),
      );
      assert.ok(!log.includes(receiver.url) && !log.includes(HEADER_CANARY));
      const payload = assertExports(
        receiver.received.splice(0),
        expected,
        env.OTEL_SERVICE_NAME || "gke-mcp",
        version,
      );
      for (const forbidden of [
        NOTE_CANARY,
        QUESTION_CANARY,
        "release checklist",
        "release-checklist",
        repoRoot,
        HEADER_CANARY,
      ]) {
        assert.ok(!payload.includes(forbidden), `exports must not contain '${forbidden}'`);
      }
      return payload;
    }

    await checkSession(common, {});
    await checkSession({ GKE_OTEL: "1" }, {});
    await checkSession({ GKE_OTEL: "1", ...traces }, { traces: "/custom-traces" });
    await checkSession({ GKE_OTEL: "1", ...metrics }, { metrics: "/custom-metrics" });
    await checkSession(
      { GKE_OTEL: "1", ...traces, ...metrics },
      { traces: "/custom-traces", metrics: "/custom-metrics" },
    );
    await checkSession(
      { GKE_OTEL: "1", ...common, ...traces, OTEL_SERVICE_NAME: "gke-telemetry-test" },
      { ...defaults, traces: "/custom-traces" },
    );
    await checkSession(
      { GKE_OTEL: "1", ...common, ...metrics },
      { ...defaults, metrics: "/custom-metrics" },
    );
    const payload = await checkSession({ GKE_OTEL: "1", ...common }, defaults);
    for (const expected of [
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

    // The session above saved nothing, yet each writing strategy's failed-capture
    // series must already be exported at zero. A series that first appears at 1
    // is invisible to increase(), so the first failure would never alert.
    const primed = failedCapturePoints(payload);
    assert.deepEqual(
      primed.map((point) => point.strategy).sort(),
      ["auto", "note", "open_question"],
      "failed-capture series should be exported for every writing strategy",
    );
    assert.ok(
      primed.every((point) => point.value === 0),
      "primed failed-capture series should start at zero",
    );

    // Eval runs: run span, per-case spans and counters, no case text or ids by default.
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
    const evalPayload = assertExports(receiver.received, defaults, "gke-eval", version);
    for (const expected of [
      "gke.eval.run",
      "gke.eval.case",
      "gke.eval.cases",
      "gke.eval.mrr_at_k",
      "gke.eval.right_answer_rate",
    ]) {
      assert.ok(evalPayload.includes(expected), `eval telemetry should include '${expected}'`);
    }
    for (const item of cases) {
      assert.ok(!evalPayload.includes(item.query), "eval telemetry must not contain case queries");
      assert.ok(!evalPayload.includes(`"${item.id}"`), "case ids need GKE_OTEL_EVAL_CASE_IDS=1");
    }

    console.log(
      "Telemetry test passed: opt-in, signal routing, MCP and evaluator resources, no content.",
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
