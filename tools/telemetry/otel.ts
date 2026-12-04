/**
 * Opt-in OpenTelemetry tracing and metrics for the MCP server.
 *
 * Off by default. It starts only when GKE_OTEL=1 and an OTLP endpoint is set
 * (OTEL_EXPORTER_OTLP_ENDPOINT or OTEL_EXPORTER_OTLP_TRACES_ENDPOINT). The
 * exporter reads the standard OTEL_* variables, including
 * OTEL_EXPORTER_OTLP_HEADERS for a backend token.
 *
 * Metrics (counters and histograms) go to the same endpoint, or to
 * OTEL_EXPORTER_OTLP_METRICS_ENDPOINT, every OTEL_METRIC_EXPORT_INTERVAL ms.
 *
 * Privacy rule: spans and metrics carry names, counts, enums, and timings only. They never
 * carry questions, note bodies, snippets, paths, project ids, resource URIs,
 * or error messages, because each of those can contain private knowledge.
 * Callers pass attributes through `safeAttributes`, which drops anything that
 * is not a finite number, a boolean, or a short value from an allow-list.
 */
import {
  SpanKind,
  SpanStatusCode,
  context,
  metrics,
  trace,
  type Counter,
  type Histogram,
  type Span,
} from "@opentelemetry/api";

export type TelemetryValue = string | number | boolean;
export type TelemetryAttributes = Record<string, TelemetryValue>;

const TRACER_NAME = "gke.kb-mcp-server";
const SHUTDOWN_TIMEOUT_MS = 5000;

let shutdownHook: (() => Promise<void>) | null = null;

interface Instruments {
  answers: Counter;
  captures: Counter;
  sloBreaches: Counter;
  stageDuration: Histogram;
  retrievalHits: Histogram;
}
let instruments: Instruments | null = null;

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
    const [sdk, exporterModule, resources, contextHooks, metricsSdk, metricExporterModule] =
      await Promise.all([
        import("@opentelemetry/sdk-trace"),
        import("@opentelemetry/exporter-trace-otlp-http"),
        import("@opentelemetry/resources"),
        import("@opentelemetry/context-async-hooks"),
        import("@opentelemetry/sdk-metrics"),
        import("@opentelemetry/exporter-metrics-otlp-http"),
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
    const meterProvider = new metricsSdk.MeterProvider({
      resource,
      readers: [
        new metricsSdk.PeriodicExportingMetricReader({
          exporter: new metricExporterModule.OTLPMetricExporter(),
          exportIntervalMillis: Number(process.env.OTEL_METRIC_EXPORT_INTERVAL) || 60000,
        }),
      ],
    });
    metrics.setGlobalMeterProvider(meterProvider);
    instruments = null;
    shutdownHook = async () => {
      await Promise.all([provider.shutdown(), meterProvider.shutdown()]);
    };
    options.log("OpenTelemetry tracing and metrics enabled (OTLP/HTTP).");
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

function getInstruments(): Instruments {
  // Before startTelemetry (or with telemetry off) the global meter is a no-op.
  if (instruments) return instruments;
  const meter = metrics.getMeter(TRACER_NAME);
  instruments = {
    answers: meter.createCounter("gke.answers", {
      description: "Grounded answers, by backend, confidence and abstention",
    }),
    captures: meter.createCounter("gke.captures", {
      description: "Retention attempts, by strategy and action",
    }),
    sloBreaches: meter.createCounter("gke.slo.breaches", {
      description: "Tool calls slower than their SLO threshold",
    }),
    stageDuration: meter.createHistogram("gke.stage.duration", {
      description: "Duration of answer stages",
      unit: "ms",
    }),
    retrievalHits: meter.createHistogram("gke.retrieval.hits", {
      description: "Hits returned per retrieval",
    }),
  };
  return instruments;
}

const STAGES = ["retrieval", "synthesis", "capture"] as const;

/**
 * Record metrics from a content-free tool summary (the same allow-listed
 * attributes the tool span carries). Strings outside the summary's allow-list
 * never reach here, so metric attributes stay enums, booleans and numbers.
 */
export function recordToolMetrics(summary: TelemetryAttributes): void {
  if (!shutdownHook) return;
  const meters = getInstruments();
  const backend = summary["gke.retrieval.backend"];
  if (typeof summary["gke.answer.abstained"] === "boolean") {
    meters.answers.add(1, {
      ...(typeof backend === "string" ? { "gke.retrieval.backend": backend } : {}),
      ...(typeof summary["gke.answer.confidence"] === "string"
        ? { "gke.answer.confidence": summary["gke.answer.confidence"] }
        : {}),
      "gke.answer.abstained": summary["gke.answer.abstained"],
    });
  }
  if (typeof summary["gke.capture.strategy"] === "string") {
    meters.captures.add(1, {
      "gke.capture.strategy": summary["gke.capture.strategy"],
      ...(typeof summary["gke.capture.action"] === "string"
        ? { "gke.capture.action": summary["gke.capture.action"] }
        : {}),
    });
  }
  if (summary["gke.slo.breached"] === true) meters.sloBreaches.add(1);
  if (typeof summary["gke.retrieval.hit_count"] === "number") {
    meters.retrievalHits.record(summary["gke.retrieval.hit_count"], {
      ...(typeof backend === "string" ? { "gke.retrieval.backend": backend } : {}),
    });
  }
  for (const stage of STAGES) {
    const value = summary[`gke.timing.${stage}_ms`];
    if (typeof value === "number") meters.stageDuration.record(value, { "gke.stage": stage });
  }
}

/** Record a finished child of the active span (for results computed in a batch). */
export function recordChildSpan(name: string, attributes: TelemetryAttributes): void {
  if (!shutdownHook) return;
  trace.getTracer(TRACER_NAME).startSpan(name, { attributes }).end();
}

/** Count evaluated cases by outcome; `suite` is an allow-listed suite name. */
export function recordEvalCase(attributes: TelemetryAttributes): void {
  if (!shutdownHook) return;
  if (!evalCases) {
    evalCases = metrics.getMeter(TRACER_NAME).createCounter("gke.eval.cases", {
      description: "Evaluated cases by suite, backend and pass/fail",
    });
  }
  evalCases.add(1, attributes);
}
let evalCases: Counter | null = null;
