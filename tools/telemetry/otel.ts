/**
 * Opt-in OpenTelemetry tracing for the MCP server.
 *
 * Off by default. It starts only when GKE_OTEL=1 and an OTLP endpoint is set
 * (OTEL_EXPORTER_OTLP_ENDPOINT or OTEL_EXPORTER_OTLP_TRACES_ENDPOINT). The
 * exporter reads the standard OTEL_* variables, including
 * OTEL_EXPORTER_OTLP_HEADERS for a backend token.
 *
 * Privacy rule: spans carry names, counts, enums, and timings only. They never
 * carry questions, note bodies, snippets, paths, project ids, resource URIs,
 * or error messages, because each of those can contain private knowledge.
 * Callers pass attributes through `safeAttributes`, which drops anything that
 * is not a finite number, a boolean, or a short value from an allow-list.
 */
import { SpanKind, SpanStatusCode, context, trace, type Span } from "@opentelemetry/api";

export type TelemetryValue = string | number | boolean;
export type TelemetryAttributes = Record<string, TelemetryValue>;

const TRACER_NAME = "gke.kb-mcp-server";
const SHUTDOWN_TIMEOUT_MS = 5000;

let shutdownHook: (() => Promise<void>) | null = null;

function isTruthy(value: string | undefined): boolean {
  return ["1", "true", "yes", "on"].includes(
    String(value || "")
      .trim()
      .toLowerCase(),
  );
}

/** True only for an explicit opt-in plus a configured OTLP endpoint. */
export function telemetryRequested(env: NodeJS.ProcessEnv = process.env): boolean {
  return (
    isTruthy(env.GKE_OTEL) &&
    Boolean(env.OTEL_EXPORTER_OTLP_ENDPOINT || env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT)
  );
}

/**
 * Start tracing when requested. The SDK is imported lazily, so a server with
 * telemetry off never loads it. Returns whether tracing is active.
 */
export async function startTelemetry(options: {
  serviceName: string;
  serviceVersion: string;
  log: (message: string) => void;
}): Promise<boolean> {
  if (shutdownHook || !telemetryRequested()) return Boolean(shutdownHook);
  try {
    const [sdk, exporterModule, resources, contextHooks] = await Promise.all([
      import("@opentelemetry/sdk-trace"),
      import("@opentelemetry/exporter-trace-otlp-http"),
      import("@opentelemetry/resources"),
      import("@opentelemetry/context-async-hooks"),
    ]);
    const resource = resources.defaultResource().merge(
      resources.resourceFromAttributes({
        "service.name": process.env.OTEL_SERVICE_NAME || options.serviceName,
        "service.version": options.serviceVersion,
      }),
    );
    const provider = new sdk.TracerProvider({
      resource,
      spanProcessors: [
        new sdk.BatchSpanProcessor({ exporter: new exporterModule.OTLPTraceExporter() }),
      ],
    });
    context.setGlobalContextManager(new contextHooks.AsyncLocalStorageContextManager().enable());
    trace.setGlobalTracerProvider(provider);
    shutdownHook = () => provider.shutdown();
    options.log("OpenTelemetry tracing enabled (OTLP/HTTP).");
    return true;
  } catch (error) {
    options.log(
      `OpenTelemetry tracing could not start: ${error instanceof Error ? error.name : "error"}`,
    );
    return false;
  }
}

/** Flush and stop tracing; bounded so a dead backend cannot block exit. */
export async function shutdownTelemetry(): Promise<void> {
  const hook = shutdownHook;
  if (!hook) return;
  shutdownHook = null;
  await Promise.race([
    hook().catch(() => undefined),
    new Promise<void>((resolve) => setTimeout(resolve, SHUTDOWN_TIMEOUT_MS).unref()),
  ]);
}

/** Keep only values that cannot leak content: numbers, booleans, allow-listed strings. */
export function safeAttributes(
  values: Record<string, unknown>,
  allowedStrings: Record<string, readonly string[]> = {},
): TelemetryAttributes {
  const out: TelemetryAttributes = {};
  for (const [key, value] of Object.entries(values)) {
    if (typeof value === "boolean") out[key] = value;
    else if (typeof value === "number" && Number.isFinite(value)) out[key] = value;
    else if (typeof value === "string" && allowedStrings[key]?.includes(value)) out[key] = value;
  }
  return out;
}

/**
 * Run `fn` inside a span. Errors set the span status and `error.type` to the
 * error class name only; the message is never recorded.
 */
export async function withSpan<T>(
  name: string,
  attributes: TelemetryAttributes,
  fn: (span: Span) => Promise<T>,
  kind: SpanKind = SpanKind.INTERNAL,
): Promise<T> {
  const tracer = trace.getTracer(TRACER_NAME);
  return tracer.startActiveSpan(name, { kind, attributes }, async (span) => {
    try {
      return await fn(span);
    } catch (error) {
      span.setAttribute("error.type", error instanceof Error ? error.name : "Error");
      span.setStatus({ code: SpanStatusCode.ERROR });
      throw error;
    } finally {
      span.end();
    }
  });
}

/** Add safe attributes to the active span, if there is one. */
export function annotateActiveSpan(attributes: TelemetryAttributes): void {
  trace.getActiveSpan()?.setAttributes(attributes);
}

/** Mark the active span as failed without recording a message. */
export function markActiveSpanError(errorType: string): void {
  const span = trace.getActiveSpan();
  if (!span) return;
  span.setAttribute("error.type", errorType);
  span.setStatus({ code: SpanStatusCode.ERROR });
}

export { SpanKind };
