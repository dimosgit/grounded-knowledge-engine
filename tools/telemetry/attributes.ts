/**
 * Dependency-free telemetry helpers. Code that the Cockpit bundles (such as the
 * grounding service) imports this file, never `otel.ts`, so the browser-side
 * npm tree does not need the OpenTelemetry packages.
 */
export type TelemetryValue = string | number | boolean;
export type TelemetryAttributes = Record<string, TelemetryValue>;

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

/** Optional tracing hooks injected by a host (the MCP server); no-ops otherwise. */
export interface TelemetryHooks {
  span<T>(name: string, attributes: TelemetryAttributes, fn: () => Promise<T>): Promise<T>;
  annotate(attributes: TelemetryAttributes): void;
}

export const NO_TELEMETRY: TelemetryHooks = {
  span: (_name, _attributes, fn) => fn(),
  annotate: () => {},
};
