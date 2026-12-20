#!/usr/bin/env node
import assert from "node:assert/strict";
import { PassThrough, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { once } from "node:events";
import { spawnKbServer } from "./mcp-client.js";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import fs from "node:fs/promises";
import os from "node:os";
import { JsonRpcFrameParser, startJsonRpcStdioTransport } from "./transport.js";

await testFrameParser();
await testTransportDispatch();
for (const legacy of [false, true]) await testImmediateEnd(legacy);
await testStalledRequest();
await testOutputFailure();
await testServerEnd();
console.log("MCP stdio transport tests passed.");

async function testFrameParser(): Promise<void> {
  const messages: unknown[] = [];
  const errors: Array<{ code: number; message: string }> = [];
  const parser = new JsonRpcFrameParser(
    (message) => messages.push(message),
    (code, message) => errors.push({ code, message }),
  );

  parser.push('{"jsonrpc":"2.0","id":1,');
  parser.push('"method":"ping"}\n\n');

  const legacyPayload = JSON.stringify({
    jsonrpc: "2.0",
    id: 2,
    method: "ping",
  });
  const legacyFrame = `Content-Length: ${Buffer.byteLength(legacyPayload)}\r\n\r\n${legacyPayload}`;
  parser.push(legacyFrame.slice(0, 20));
  parser.push(legacyFrame.slice(20));

  parser.push("{not-json}\n");

  assert.deepEqual(
    messages.map((message) => (message as { id?: number }).id),
    [1, 2],
  );
  assert.equal(errors.length, 1);
  assert.equal(errors[0].code, -32700);
  assert.match(errors[0].message, /Invalid JSON payload/);
}

async function testTransportDispatch(): Promise<void> {
  const input = new PassThrough();
  const output = new PassThrough();
  const notifications: string[] = [];
  const outputLines: Array<Record<string, unknown>> = [];
  let outputBuffer = "";

  output.setEncoding("utf8");
  output.on("data", (chunk: string) => {
    outputBuffer += chunk;
    while (outputBuffer.includes("\n")) {
      const newline = outputBuffer.indexOf("\n");
      const line = outputBuffer.slice(0, newline).trim();
      outputBuffer = outputBuffer.slice(newline + 1);
      if (line) outputLines.push(JSON.parse(line) as Record<string, unknown>);
    }
  });

  const transport = startJsonRpcStdioTransport({
    input,
    output,
    handleRequest: async (method, params) => {
      if (method === "echo") return { value: params.value };
      if (method === "fail") {
        const error = new Error("expected failure");
        (error as Error & { code?: number }).code = -32001;
        throw error;
      }
      return {};
    },
    handleNotification: async (method) => {
      notifications.push(method);
    },
    errorCode: (error) =>
      error && typeof error === "object" && "code" in error
        ? Number((error as { code: unknown }).code)
        : -32603,
    errorMessage: (error) => (error instanceof Error ? error.message : String(error)),
  });

  input.write(
    `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "echo", params: { value: "ok" } })}\n`,
  );
  input.write(`${JSON.stringify({ jsonrpc: "2.0", method: "ready", params: {} })}\n`);
  input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "fail", params: {} })}\n`);
  input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 3, params: {} })}\n`);
  input.write("{bad-json}\n");

  await waitFor(() => outputLines.length === 4 && notifications.length === 1);

  const byId = new Map(outputLines.map((line) => [line.id, line]));
  assert.deepEqual(byId.get(1), {
    jsonrpc: "2.0",
    id: 1,
    result: { value: "ok" },
  });
  assert.deepEqual(byId.get(3), {
    jsonrpc: "2.0",
    id: 3,
    error: { code: -32600, message: "Invalid Request: missing method" },
  });
  const parseError = byId.get(null);
  assert.equal(parseError?.jsonrpc, "2.0");
  assert.equal((parseError?.error as { code: number }).code, -32700);
  assert.match(((parseError?.error as { message: string }) || {}).message, /Invalid JSON payload/);
  assert.deepEqual(byId.get(2), {
    jsonrpc: "2.0",
    id: 2,
    error: { code: -32001, message: "expected failure" },
  });
  assert.deepEqual(notifications, ["ready"]);

  transport.close();
  input.end();
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs)
      throw new Error("Timed out waiting for transport output.");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function frame(message: object, legacy: boolean) {
  const payload = JSON.stringify({ jsonrpc: "2.0", ...message });
  return legacy
    ? `Content-Length: ${Buffer.byteLength(payload)}\r\n\r\n${payload}`
    : payload + "\n";
}

async function testImmediateEnd(legacy: boolean) {
  const input = new PassThrough();
  let replies = "";
  let notified = false;
  const output = new Writable({
    highWaterMark: 1,
    write(chunk, _encoding, done) {
      setTimeout(() => {
        replies += chunk.toString();
        done();
      }, 10);
    },
  });
  await new Promise<void>((resolve, reject) => {
    startJsonRpcStdioTransport({
      input,
      output,
      handleRequest: async (method) => {
        if (method === "slow") await delay(25);
        return method;
      },
      handleNotification: async () => {
        await delay(35);
        notified = true;
      },
      onEnd: (error) => (error ? reject(error) : resolve()),
    });
    input.end(
      frame({ id: 1, method: "slow" }, legacy) +
        frame({ method: "ready" }, legacy) +
        frame({ id: 2, method: "fast" }, legacy),
    );
  });
  assert.equal(notified, true);
  assert.deepEqual(
    replies
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line).id)
      .sort(),
    [1, 2],
  );
}

async function testStalledRequest() {
  const input = new PassThrough();
  const error = await new Promise<Error | undefined>((resolve) => {
    startJsonRpcStdioTransport({
      input,
      output: new PassThrough(),
      drainTimeoutMs: 25,
      handleRequest: () => new Promise(() => {}),
      onEnd: resolve,
    });
    input.end(frame({ id: 1, method: "stall" }, false));
  });
  assert.match(error?.message ?? "", /Timed out draining/);
}

async function testOutputFailure() {
  const input = new PassThrough();
  const output = new Writable({
    write(_chunk, _encoding, done) {
      done(new Error("EPIPE: reader closed"));
    },
  });
  output.on("error", () => {});
  const error = await new Promise<Error | undefined>((resolve) => {
    startJsonRpcStdioTransport({
      input,
      output,
      handleRequest: async (method) => method,
      onEnd: resolve,
    });
    input.end(frame({ id: 1, method: "ping" }, false));
  });
  assert.match(error?.message ?? "", /EPIPE|write after|destroyed/);
}

async function testServerEnd() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "gke-stdio-"));
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("OTEL_")) delete process.env[key];
  }
  let exports = 0;
  const receiver = http.createServer((request, response) => {
    request.resume();
    exports++;
    response.writeHead(200, { "content-type": "application/json" });
    response.end("{}");
  });
  try {
    await fs.mkdir(path.join(root, "kb"));
    await fs.writeFile(path.join(root, "kb", "note.md"), "# Project\n\nProject notes.\n");
    receiver.listen(0, "127.0.0.1");
    await once(receiver, "listening");
    const { port } = receiver.address() as AddressInfo;
    for (const enabled of [false, true]) {
      const { child } = spawnKbServer({
        KB_MCP_REPO_ROOT: root,
        KB_MCP_SCAN_ROOTS: "kb",
        KB_MCP_SQLITE_PATH: "",
        GKE_OTEL: enabled ? "1" : "0",
        OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${port}`,
        OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "",
        OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: "",
      });
      const closed = once(child, "close");
      const chunks: Buffer[] = [];
      child.stdout.on("data", (chunk) => chunks.push(chunk));
      child.stdin.end(
        frame({ method: "initialize", id: 1, params: { protocolVersion: "2024-11-05" } }, enabled) +
          frame({ method: "notifications/initialized" }, enabled) +
          frame(
            {
              method: "tools/call",
              id: 2,
              params: { name: "kb.search", arguments: { query: "project" } },
            },
            enabled,
          ),
      );
      const [code] = await closed;
      assert.equal(code, 0);
      const replies = Buffer.concat(chunks)
        .toString("utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      assert.deepEqual(replies.map((reply) => reply.id).sort(), [1, 2]);
      assert.equal(
        replies.find((reply) => reply.id === 2).result.structuredContent.hits[0].path,
        "kb/note.md",
      );
      assert.equal(exports > 0, enabled);
    }
  } finally {
    receiver.close();
    await fs.rm(root, { recursive: true, force: true });
  }
}
