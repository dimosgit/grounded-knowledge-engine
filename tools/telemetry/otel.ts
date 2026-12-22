/**
 * Opt-in OpenTelemetry tracing and metrics for the MCP server.
 *
 * Off by default. With GKE_OTEL=1, a common OTLP endpoint enables both
 * signals. Each signal-specific URL enables and overrides its own signal.
 * The exporters read standard OTEL_* variables, including headers.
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

import { safeAttributes, type TelemetryAttributes, type TelemetryHooks } from "./attributes.js";

export { safeAttributes };
export type { TelemetryAttributes, TelemetryValue } from "./attributes.js";

const TRACER_NAME = "gke.kb-mcp-server";
const SHUTDOWN_TIMEOUT_MS = 5000;

let active: { traces: boolean; metrics: boolean; shutdown: () => Promise<void> } | null = null;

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

function requestedSignals(env: NodeJS.ProcessEnv) {
  const enabled = isTruthy(env.GKE_OTEL);
  const common = env.OTEL_EXPORTER_OTLP_ENDPOINT;
  // The SDK falls back to localhost for malformed URLs. Require an explicit
  // HTTP(S) destination before creating either exporter.
  function configured(override: string | undefined): boolean {
    const url = URL.parse(override?.trim() || common?.trim() || "");
    return url?.protocol === "http:" || url?.protocol === "https:";
  }
  return {
    traces: enabled && configured(env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT),
    metrics: enabled && configured(env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT),
  };
}

/** True only for an explicit opt-in plus a configured OTLP endpoint. */
export function telemetryRequested(env: NodeJS.ProcessEnv = process.env): boolean {
  const signals = requestedSignals(env);
  return signals.traces || signals.metrics;
}

/** Load only the requested SDKs. Returns whether any signal is active. */
export async function startTelemetry(options: {
  serviceName: string;
  serviceVersion: string;
  log: (message: string) => void;
  /** Export failed-capture series at zero from startup (the MCP server only). */
  primeCaptureFailures?: boolean;
}): Promise<boolean> {
  if (active) return true;
  const signals = requestedSignals(process.env);
  if (!signals.traces && !signals.metrics) return false;
  try {
    const resources = await import("@opentelemetry/resources");
    const resource = resources.defaultResource().merge(
      resources.resourceFromAttributes({
        "service.name": process.env.OTEL_SERVICE_NAME || options.serviceName,
        "service.version": options.serviceVersion,
      }),
    );
    const tracing =
      signals.traces &&
      (await Promise.all([
        import("@opentelemetry/sdk-trace"),
        import("@opentelemetry/exporter-trace-otlp-http"),
        import("@opentelemetry/context-async-hooks"),
      ]));
    const metering =
      signals.metrics &&
      (await Promise.all([
        import("@opentelemetry/sdk-metrics"),
        import("@opentelemetry/exporter-metrics-otlp-http"),
      ]));
    const providers: { shutdown(): Promise<void> }[] = [];
    if (tracing) {
      const [sdk, exporter, contextHooks] = tracing;
      const provider = new sdk.TracerProvider({
        resource,
        spanProcessors: [
          new sdk.BatchSpanProcessor({ exporter: new exporter.OTLPTraceExporter() }),
        ],
      });
      context.setGlobalContextManager(new contextHooks.AsyncLocalStorageContextManager().enable());
      trace.setGlobalTracerProvider(provider);
      providers.push(provider);
    }
    if (metering) {
      const [sdk, exporter] = metering;
      const provider = new sdk.MeterProvider({
        resource,
        readers: [
          new sdk.PeriodicExportingMetricReader({
            exporter: new exporter.OTLPMetricExporter(),
            exportIntervalMillis: Number(process.env.OTEL_METRIC_EXPORT_INTERVAL) || 60000,
          }),
        ],
      });
      metrics.setGlobalMeterProvider(provider);
      providers.push(provider);
      if (options.primeCaptureFailures) primeFailureCounters();
    }
    active = {
      ...signals,
      async shutdown() {
        await Promise.all(providers.map((provider) => provider.shutdown()));
      },
    };
    const names = [signals.traces && "traces", signals.metrics && "metrics"].filter(Boolean);
    options.log(`OpenTelemetry ${names.join(" and ")} enabled (OTLP/HTTP).`);
    return true;
  } catch (error) {
    options.log(`OpenTelemetry could not start: ${error instanceof Error ? error.name : "error"}`);
    return false;
  }
}

/** Bound the flush time so a dead backend cannot block exit. */
export async function shutdownTelemetry(): Promise<void> {
  if (!active) return;
  const { shutdown } = active;
  active = null;
  await Promise.race([
    shutdown().catch(() => undefined),
    new Promise<void>((resolve) => setTimeout(resolve, SHUTDOWN_TIMEOUT_MS).unref()),
  ]);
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

/** Capture strategies that can write, and so can fail. */
const WRITING_CAPTURE_STRATEGIES = ["auto", "note", "open_question"] as const;

/**
 * Export the failed-capture series at zero from startup. A cumulative counter
 * series that first appears with value 1 has no earlier point, so PromQL
 * increase() and rate() cannot see it: the first failed capture after each
 * server start would never reach an alert or an SLO.
 */
function primeFailureCounters(): void {
  const { captures } = getInstruments();
  for (const strategy of WRITING_CAPTURE_STRATEGIES) {
    captures.add(0, { "gke.capture.strategy": strategy, "gke.capture.action": "failed" });
  }
}

/**
 * Record metrics from a content-free tool summary (the same allow-listed
 * attributes the tool span carries). Strings outside the summary's allow-list
 * never reach here, so metric attributes stay enums, booleans and numbers.
 */
export function recordToolMetrics(summary: TelemetryAttributes): void {
  if (!active?.metrics) return;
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
  if (!active?.traces) return;
  trace.getTracer(TRACER_NAME).startSpan(name, { attributes }).end();
}

/** Count evaluated cases by outcome; `suite` is an allow-listed suite name. */
export function recordEvalCase(attributes: TelemetryAttributes): void {
  if (!active?.metrics) return;
  if (!evalCases) {
    evalCases = metrics.getMeter(TRACER_NAME).createCounter("gke.eval.cases", {
      description: "Evaluated cases by suite, backend and pass/fail",
    });
  }
  evalCases.add(1, attributes);
}
let evalCases: Counter | null = null;

/**
 * The scores of one evaluation run as gauges. A run exports once, and a chart of
 * a counter's rate shows nothing for a single export; a gauge shows its value.
 */
export function recordEvalScores(
  scores: Record<string, number | null>,
  attributes: TelemetryAttributes,
): void {
  if (!active?.metrics) return;
  const meter = metrics.getMeter(TRACER_NAME);
  for (const [name, value] of Object.entries(scores)) {
    if (value === null || !Number.isFinite(value)) continue;
    meter.createGauge(`gke.eval.${name}`).record(value, attributes);
  }
}

/** Hooks for injecting this tracer into services that must not import OpenTelemetry. */
export const otelHooks: TelemetryHooks = {
  span: (name, attributes, fn) => withSpan(name, attributes, () => fn()),
  annotate: annotateActiveSpan,
};
