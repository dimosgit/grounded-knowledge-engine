#!/usr/bin/env node
import { packageVersion } from "../version.js";
import fs from "node:fs/promises";
import { realpathSync } from "node:fs";
import { performance } from "node:perf_hooks";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { loadWorkspaceContext } from "../workspaces/config.js";
import { advertisedModeNames, resolveModeAlias } from "../workspaces/domain-profile.js";
import { buildToolCatalog, normalizeMcpProfile } from "./catalog.js";
import { negotiateProtocolVersion } from "./protocol.js";
import {
  MCP_RESOURCE_TEMPLATES,
  listMcpResources,
  readMcpResource,
  type ResourceDependencies,
} from "./resources.js";
import { startJsonRpcStdioTransport } from "./transport.js";
import {
  SpanKind,
  annotateActiveSpan,
  markActiveSpanError,
  otelHooks,
  recordToolMetrics,
  safeAttributes,
  shutdownTelemetry,
  startTelemetry,
  withSpan,
} from "../telemetry/otel.js";
import { normalizeScalar, parsePositiveInt } from "../grounding/document-core.js";
import { formatAnswerEvidence } from "../../packages/contracts/src/grounding.js";
import type { GroundedAnswerResult, GroundedTokenUsage } from "../grounding/answer-service.js";
import {
  createGroundingApplicationService,
  normalizeRetrievalBackend,
} from "../grounding/grounding-application-service.js";
import { semanticFromEnv } from "../grounding/semantic/host.js";
import {
  createProjectApplicationService,
  listProjectRecordsForWorkspace,
} from "../projects/index.js";
import { createCaptureApplicationService } from "../capture/capture-application-service.js";
import type { CaptureAction, CaptureSourceOperation } from "../capture/types.js";
import type { IndexedDocument, SearchArgs, SearchHit, SearchResult } from "../grounding/types.js";
import { createOpenQuestionApplicationService } from "../questions/index.js";
import {
  createDecisionApplicationService,
  type DecisionConfidence,
  type DecisionEvidenceInput,
  type DecisionEvidenceReviewInput,
  type DecisionRecord,
  type DecisionReviewState,
  type DecisionStatus,
} from "../decisions/index.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const workspace = await loadWorkspaceContext({
  repoRoot: process.env.KB_MCP_REPO_ROOT || path.join(__dirname, "..", ".."),
});
const repoRoot = workspace.realRepoRoot;

const SERVER_INFO = {
  name: "kb-mcp-server",
  version: packageVersion,
};

type JsonObject = Record<string, any>;

interface OwnershipData {
  owners?: Record<string, string>;
  moduleTracks?: Record<string, string>;
}
type ToolHandler = (args: JsonObject) => Promise<ToolPayload>;

interface ToolPayload {
  contentText: string;
  structured: any;
}

interface LocalDocument extends IndexedDocument {
  absPath: string;
  body: string;
  lines: string[];
}

type LogLevel = "off" | "error" | "warn" | "info" | "debug";
type ResponseFormat = "compact" | "full";

const DEFAULT_CACHE_TTL_MS = parsePositiveInt(
  process.env.KB_MCP_CACHE_TTL_MS,
  15000,
  1000,
  10 * 60 * 1000,
);
const DEFAULT_SLO_MS = parsePositiveInt(process.env.KB_MCP_SLO_MS, 3000, 50, 120 * 1000);
const DEFAULT_REQUIRE_CAPTURE = parseBooleanEnv(process.env.KB_MCP_REQUIRE_CAPTURE, true);
const DEFAULT_ENABLE_WRITES =
  !workspace.readOnly && parseBooleanEnv(process.env.KB_MCP_ENABLE_WRITES, false);
const DEFAULT_MCP_PROFILE = normalizeMcpProfile(process.env.KB_MCP_PROFILE);
const DEFAULT_RETRIEVAL_BACKEND = normalizeRetrievalBackend(process.env.KB_MCP_RETRIEVAL_BACKEND);
const DEFAULT_RESPONSE_FORMAT = normalizeResponseFormatValue(
  process.env.KB_MCP_RESPONSE_FORMAT || "compact",
);
const WRITE_REFRESH_DEBOUNCE_MS = parsePositiveInt(
  process.env.KB_MCP_WRITE_REFRESH_DEBOUNCE_MS,
  75,
  0,
  2000,
);
const DEFAULT_LIMIT = 8;
const MAX_LIMIT = 30;
const MAX_CONTEXT = 3;

const logOrder = { off: 0, error: 1, warn: 2, info: 3, debug: 4 };
const logLevel = normalizeLogLevel(process.env.KB_MCP_LOG_LEVEL || "error");
let pendingDocRefresh: Promise<void> | null = null;

const groundingService = createGroundingApplicationService({
  workspace,
  repoRoot,
  scanRoots: [...workspace.scanRoots],
  cacheTtlMs: DEFAULT_CACHE_TTL_MS,
  backend: DEFAULT_RETRIEVAL_BACKEND,
  telemetry: otelHooks,
  semantic: semanticFromEnv({
    writable: !workspace.readOnly,
    log: (message) => log("error", message),
  }),
});

const tools = buildToolCatalog({
  profile: DEFAULT_MCP_PROFILE,
  writesEnabled: DEFAULT_ENABLE_WRITES,
  defaultLimit: DEFAULT_LIMIT,
  maxLimit: MAX_LIMIT,
  maxContext: MAX_CONTEXT,
  defaultSloMs: DEFAULT_SLO_MS,
}).map(adaptToolForDomain);
const advertisedToolNames = new Set(tools.map((tool) => tool.name));

// Rewrites the advertised mode enum to the workspace's domain vocabulary when
// mode aliases are configured; without aliases the catalog is untouched.
function adaptToolForDomain(tool: JsonObject): JsonObject {
  if (!Object.keys(workspace.domain.modeAliases).length) return tool;
  const mode = tool?.inputSchema?.properties?.mode;
  if (mode && typeof mode === "object") {
    mode.enum = advertisedModeNames(workspace.domain);
    mode.description = `Scoring mode: ${workspace.domain.label} knowledge, project context, or generic retrieval.`;
  }
  return tool;
}

const toolHandlers: Record<string, ToolHandler> = {
  "kb.search": handleKbSearch,
  "kb.get_record": handleKbGetRecord,
  "kb.get_topic": handleKbGetTopic,
  "kb.get_term": handleKbGetTerm,
  "kb.list_modules": handleKbListModules,
  "kb.answer_grounded": handleKbAnswerGrounded,
  "kb.upsert_note": handleKbUpsertNote,
  "kb.add_open_question": handleKbAddOpenQuestion,
  "kb.answer_and_capture": handleKbAnswerAndCapture,
  "kb.refresh": handleKbRefresh,
  "kb.resume_project": handleKbResumeProject,
  "kb.record_decision": handleKbRecordDecision,
  "kb.get_decision": handleKbGetDecision,
  "kb.list_decisions": handleKbListDecisions,
  "kb.review_decision": handleKbReviewDecision,
  "kb.supersede_decision": handleKbSupersedeDecision,
};

const projectService = createProjectApplicationService({
  repoRoot,
  scanRoots: [...workspace.scanRoots],
  workspace,
});

const openQuestionService = createOpenQuestionApplicationService({
  repoRoot,
  workspace,
  writesEnabled: DEFAULT_ENABLE_WRITES,
  refresh: refreshOpenQuestionRetrieval,
});

async function handleKbResumeProject(args: JsonObject): Promise<ToolPayload> {
  const projectId = typeof args?.projectId === "string" ? args.projectId : "";
  if (!projectId) {
    throw new Error("Missing required argument: projectId");
  }
  return projectService.resume(projectId);
}

const decisionService = createDecisionApplicationService({
  repoRoot,
  scanRoots: [...workspace.scanRoots],
  workspace,
  refresh: scheduleDocumentRefresh,
});

const captureService = createCaptureApplicationService({
  repoRoot,
  workspace,
  refresh: scheduleDocumentRefresh,
  backend: DEFAULT_RETRIEVAL_BACKEND,
});

async function handleKbRecordDecision(args: JsonObject): Promise<ToolPayload> {
  const dryRun = Boolean(args?.dryRun);
  assertWriteAllowed({ dryRun, toolName: "kb.record_decision" });
  const result = await decisionService.record({
    decisionId: normalizeScalar(args?.decisionId) || undefined,
    workspaceId: normalizeScalar(args?.workspaceId) || undefined,
    projectId: normalizeScalar(args?.projectId) || undefined,
    title: normalizeScalar(args?.title),
    status: (normalizeScalar(args?.status).toLowerCase() || "proposed") as DecisionStatus,
    owner: normalizeScalar(args?.owner),
    decidedAt: normalizeScalar(args?.decidedAt),
    evidenceCheckedAt: normalizeScalar(args?.evidenceCheckedAt),
    reviewAfter: normalizeScalar(args?.reviewAfter),
    confidence: normalizeScalar(args?.confidence).toLowerCase() as DecisionConfidence,
    tags: normalizeStringArray(args?.tags),
    question: normalizeScalar(args?.question),
    recommendation: normalizeScalar(args?.recommendation),
    alternatives: normalizeStringArray(args?.alternatives),
    rationale: normalizeScalar(args?.rationale),
    assumptions: normalizeStringArray(args?.assumptions),
    risks: normalizeStringArray(args?.risks),
    evidence: normalizeDecisionEvidence(args?.evidence),
    dryRun,
  });
  const warning = decisionFreshnessWarning(result);
  const structured = shapeDecisionMutation(result, args);
  if (warning) structured.staleWarning = warning;
  return {
    contentText: [
      "# kb.record_decision",
      `Decision: ${result.title} (${result.decisionId})`,
      `Status: ${result.status}`,
      `Path: ${result.path}`,
      `Review after: ${result.reviewAfter}`,
      `Action: ${dryRun ? "previewed" : "created"}`,
      warning,
    ]
      .filter(Boolean)
      .join("\n"),
    structured,
  };
}

async function handleKbGetDecision(args: JsonObject): Promise<ToolPayload> {
  const query = normalizeScalar(args?.query);
  if (!query) throw new Error("Missing required argument: query");
  const result = await decisionService.get({
    identifier: query,
    asOf: normalizeScalar(args?.asOf) || undefined,
  });
  const warning = decisionFreshnessWarning(result);
  return {
    contentText: formatDecisionText(result, warning),
    structured: {
      ...shapeDecisionRecord(result, normalizeResponseFormat(args?.responseFormat)),
      ...(warning ? { staleWarning: warning } : {}),
    },
  };
}

async function handleKbListDecisions(args: JsonObject): Promise<ToolPayload> {
  const results = await decisionService.list({
    projectId: normalizeScalar(args?.projectId) || undefined,
    status: (normalizeScalar(args?.status).toLowerCase() || undefined) as
      DecisionStatus | undefined,
    reviewState: (normalizeScalar(args?.reviewState).toLowerCase() || undefined) as
      DecisionReviewState | undefined,
    owner: normalizeScalar(args?.owner) || undefined,
    tag: normalizeScalar(args?.tag) || undefined,
    asOf: normalizeScalar(args?.asOf) || undefined,
  });
  const responseFormat = normalizeResponseFormat(args?.responseFormat);
  const warnings = results
    .map(decisionFreshnessWarning)
    .filter((warning): warning is string => Boolean(warning));
  const lines = [
    "# kb.list_decisions",
    `Decisions: ${results.length}`,
    ...results.map(
      (decision) =>
        `- ${decision.decisionId} | ${decision.status} | ${decision.reviewState} | review ${decision.reviewAfter} | ${decision.title}`,
    ),
    ...warnings.map((warning) => `Warning: ${warning}`),
  ];
  return {
    contentText: lines.join("\n"),
    structured: {
      decisionCount: results.length,
      decisions: results.map((decision) => {
        const warning = decisionFreshnessWarning(decision);
        return {
          ...shapeDecisionRecord(decision, responseFormat),
          ...(warning ? { staleWarning: warning } : {}),
        };
      }),
      warnings,
    },
  };
}

async function handleKbReviewDecision(args: JsonObject): Promise<ToolPayload> {
  const dryRun = Boolean(args?.dryRun);
  assertWriteAllowed({ dryRun, toolName: "kb.review_decision" });
  const supported = normalizeScalar(args?.recommendationSupported).toLowerCase();
  if (!["yes", "no", "uncertain"].includes(supported)) {
    throw new Error("recommendationSupported must be yes, no, or uncertain.");
  }
  const recommendationSupported =
    supported === "yes" ? true : supported === "no" ? false : "uncertain";
  const result = await decisionService.review({
    decisionId: normalizeScalar(args?.decisionId),
    reviewedAt: normalizeScalar(args?.reviewedAt),
    reviewAfter: normalizeScalar(args?.reviewAfter),
    reviewer: normalizeScalar(args?.reviewer),
    recommendationSupported,
    assumptionsNeedingValidation: normalizeStringArray(args?.assumptionsNeedingValidation),
    evidence: normalizeDecisionReviewEvidence(args?.evidence),
    notes: normalizeScalar(args?.notes) || undefined,
    dryRun,
  });
  return {
    contentText: [
      "# kb.review_decision",
      `Decision: ${result.decisionId}`,
      `Action: ${dryRun ? "previewed" : "review appended"}`,
      `Recommendation supported: ${result.recommendationSupported}`,
      `Evidence changes: ${result.changes.length}`,
      `Next review: ${result.reviewAfter}`,
    ].join("\n"),
    structured: shapeDecisionMutation(result, args),
  };
}

async function handleKbSupersedeDecision(args: JsonObject): Promise<ToolPayload> {
  const dryRun = Boolean(args?.dryRun);
  assertWriteAllowed({ dryRun, toolName: "kb.supersede_decision" });
  const result = await decisionService.supersede({
    decisionId: normalizeScalar(args?.decisionId),
    replacementId: normalizeScalar(args?.replacementId),
    supersededAt: normalizeScalar(args?.supersededAt),
    reason: normalizeScalar(args?.reason),
    dryRun,
  });
  return {
    contentText: [
      "# kb.supersede_decision",
      `Decision: ${result.decisionId}`,
      `Replacement: ${result.replacementId}`,
      `Action: ${dryRun ? "previewed" : "superseded"}`,
      `Paths: ${result.decisionPath} -> ${result.replacementPath}`,
    ].join("\n"),
    structured: shapeDecisionMutation(result, args),
  };
}

// Enumerate projects for discovery surfaces (resources/list, workspace/info).
// Never throws: project discovery is best-effort and must not break a list call.
async function listProjectsSafe() {
  try {
    return await listProjectRecordsForWorkspace(repoRoot, [...workspace.scanRoots], workspace);
  } catch (error) {
    log("warn", `project enumeration failed: ${safeErrorMessage(error)}`);
    return [];
  }
}

async function listDecisionsSafe() {
  try {
    return await decisionService.list();
  } catch (error) {
    log("warn", `decision enumeration failed: ${safeErrorMessage(error)}`);
    return [];
  }
}

// Capability injection for the provider-neutral resource module (resources.ts).
function resourceDependencies(): ResourceDependencies {
  return {
    repoRoot,
    workspace,
    profile: DEFAULT_MCP_PROFILE,
    writesEnabled: DEFAULT_ENABLE_WRITES,
    scanRoots: [...workspace.scanRoots],
    getDocuments: () => getDocuments(false),
    getProjects: listProjectsSafe,
    resumeProject: (projectId) => projectService.resume(projectId),
    reviewWorkspace: () => projectService.review(),
    getDecisions: listDecisionsSafe,
    getDecision: (identifier) => decisionService.get({ identifier }),
  };
}

async function main() {
  await startTelemetry({
    serviceName: "gke-mcp",
    serviceVersion: SERVER_INFO.version,
    primeCaptureFailures: true,
    log: (message) => log("info", message),
  });
  startJsonRpcStdioTransport({
    input: process.stdin,
    output: process.stdout,
    handleRequest: (method, params) => handleRequest(method, params as JsonObject),
    handleNotification: (method, params) => handleNotification(method, params as JsonObject),
    errorCode: toJsonRpcErrorCode,
    errorMessage: safeErrorMessage,
    log: (message) => log("debug", message),
    onEnd: (error) => {
      if (error) log("error", safeErrorMessage(error));
      void shutdownTelemetry().finally(() => process.exit(error ? 1 : 0));
    },
  });
}

async function handleNotification(method: string, _params: JsonObject = {}): Promise<void> {
  if (method === "notifications/initialized") return;
  if (method === "notifications/cancelled") return;
  log("debug", `ignored notification: ${method}`);
}

// Known MCP methods; any other method name is recorded as "other" so a client
// cannot put arbitrary text into telemetry.
const TRACED_METHODS = [
  "initialize",
  "ping",
  "tools/list",
  "tools/call",
  "resources/list",
  "resources/templates/list",
  "resources/read",
  "prompts/list",
] as const;

async function handleRequest(method: string, params: JsonObject): Promise<any> {
  const tracedMethod = (TRACED_METHODS as readonly string[]).includes(method) ? method : "other";
  const toolName =
    method === "tools/call" && advertisedToolNames.has(params?.name) ? String(params.name) : "";
  const attributes = safeAttributes(
    {
      "mcp.method.name": tracedMethod,
      "gen_ai.operation.name": toolName ? "execute_tool" : "",
      "gen_ai.tool.name": toolName,
      "gke.mcp.profile": DEFAULT_MCP_PROFILE,
      "gke.writes_enabled": DEFAULT_ENABLE_WRITES,
    },
    {
      "mcp.method.name": [...TRACED_METHODS, "other"],
      "gen_ai.operation.name": ["execute_tool"],
      "gen_ai.tool.name": [...advertisedToolNames],
      "gke.mcp.profile": ["core", "full"],
    },
  );
  const spanName = toolName ? `tools/call ${toolName}` : tracedMethod;
  return withSpan(spanName, attributes, () => dispatchRequest(method, params), SpanKind.SERVER);
}

async function dispatchRequest(method: string, params: JsonObject): Promise<any> {
  switch (method) {
    case "initialize":
      return {
        protocolVersion: negotiateProtocolVersion(params?.protocolVersion),
        capabilities: { tools: {}, resources: {} },
        serverInfo: SERVER_INFO,
        instructions: `GKE local knowledge server (${DEFAULT_MCP_PROFILE} profile). For grounded Q&A, call kb.answer_and_capture exactly once with responseMode=auto, responseFormat=compact, and captureStrategy=auto; do not call kb.search or kb.get_record first. Return its answer, citations, capture status, tokenUsage, and timings immediately. Always include the Evidence confidence footer in the final reply with the supplied score out of 100, label, rationale and workspace-relative path:line citations. Preserve N/A for no evidence and label withheld matches as matches only. For unscored memory tools cite the record and say N/A (unscored). Never invent scores or sources. Retention is automatic and update-first; do not ask the user for permission. When the KB lacked or contradicted the answer and you then established a durable result (research, repository inspection, user-stated facts), make one retention call to kb.answer_and_capture with captureStrategy=auto and noteBody set to the concise finding, plus projectId when it concerns a project. The server updates the owning record: the project's Last meaningful change, or the matching topic or term. It creates a note only when no home exists. Use captureStrategy=open_question when a durable gap stays unresolved. Never retain secrets, credentials, or transient chat. Report the capture action in one line. Do not hand-edit navigation or digest files unless asked. Use kb.search only for evidence-only requests, kb.get_record only for an explicitly requested record, and kb.resume_project for a named project. Writes are ${DEFAULT_ENABLE_WRITES ? "enabled" : "disabled"}.`,
      };
    case "ping":
      return {};
    case "tools/list":
      return { tools };
    case "tools/call":
      return await handleToolCall(params);
    case "resources/list":
      return { resources: await listMcpResources(resourceDependencies()) };
    case "resources/templates/list":
      return { resourceTemplates: MCP_RESOURCE_TEMPLATES };
    case "resources/read":
      return await readMcpResource(params, resourceDependencies());
    case "prompts/list":
      return { prompts: [] };
    default:
      throw createJsonRpcError(-32601, `Method not found: ${method}`);
  }
}

async function handleToolCall(params: JsonObject): Promise<any> {
  const toolName = typeof params?.name === "string" ? params.name : "";
  const args = params?.arguments && typeof params.arguments === "object" ? params.arguments : {};
  const handler = toolHandlers[toolName];
  if (!handler || !advertisedToolNames.has(toolName)) {
    return jsonRpcToolError(`Unknown tool '${toolName}'.`);
  }

  try {
    const payload = await handler(args);
    const summary = summarizeForTelemetry(payload.structured);
    annotateActiveSpan(summary);
    recordToolMetrics(summary);
    return {
      content: [{ type: "text", text: payload.contentText }],
      structuredContent: payload.structured,
    };
  } catch (error) {
    markActiveSpanError("tool_error");
    return jsonRpcToolError(`Tool '${toolName}' failed: ${safeErrorMessage(error)}`);
  }
}

/**
 * Content-free summary of a tool result for the tool-call span: counts,
 * scores, enums, and stage timings. No question, answer, path, or snippet.
 */
function summarizeForTelemetry(structured: any) {
  const result = structured && typeof structured === "object" ? structured : {};
  const answer = result.answer && typeof result.answer === "object" ? result.answer : result;
  const signals = answer?.search?.signals || result?.signals || {};
  const timings = result?.timings || answer?.timings || {};
  return safeAttributes(
    {
      "gke.retrieval.backend": signals.backend ?? result.backend,
      "gke.retrieval.hit_count": signals.hitCount ?? result.hitCount,
      "gke.retrieval.top_score": signals.topScore,
      "gke.retrieval.unique_sources": signals.uniqueSources,
      "gke.retrieval.token_coverage": signals.tokenCoverage,
      "gke.answer.confidence": answer?.confidence?.label,
      "gke.answer.confidence_score": answer?.confidence?.score,
      "gke.answer.abstained": answer?.abstained,
      "gke.answer.gate_pass": answer?.gate?.pass,
      "gke.answer.fast_path": answer?.fastPath?.used,
      "gke.answer.citation_count": Array.isArray(answer?.citations)
        ? answer.citations.length
        : undefined,
      "gke.answer.estimated_tokens": answer?.tokenUsage?.totalTokens,
      "gke.capture.strategy": result?.strategy,
      "gke.capture.action": result?.capture?.action,
      "gke.timing.retrieval_ms": timings.retrievalMs,
      "gke.timing.synthesis_ms": timings.synthesisMs,
      "gke.timing.capture_ms": timings.captureMs,
      "gke.slo.threshold_ms": result?.slo?.thresholdMs,
      "gke.slo.breached": result?.slo?.breached,
    },
    {
      "gke.retrieval.backend": ["bm25", "sqlite"],
      "gke.answer.confidence": ["high", "medium", "low", "ungrounded"],
      "gke.capture.strategy": ["auto", "note", "open_question", "none"],
      "gke.capture.action": [
        "create",
        "created",
        "append",
        "appended",
        "replace",
        "replaced",
        "delete",
        "deleted",
        "updated",
        "unchanged",
        "skipped",
        "proposed",
        "failed",
        "open_question",
      ],
    },
  );
}

async function handleKbSearch(args: JsonObject): Promise<ToolPayload> {
  const result = await runSearch(args);
  const responseFormat = normalizeResponseFormat(args?.responseFormat);

  const lines: string[] = [];
  lines.push(`# kb.search`);
  lines.push(`Query: ${result.query}`);
  lines.push(`Mode: ${result.mode}`);
  if (result.backend) lines.push(`Backend: ${result.backend}`);
  lines.push(`Hits: ${result.hitCount}`);
  lines.push("");
  if (!result.hits.length) {
    lines.push("No local evidence found.");
  } else {
    result.hits.forEach((hit, idx) => {
      lines.push(
        `${idx + 1}. [${hit.score}] ${hit.path}:${hit.lineNumber}` +
          (hit.title ? ` | ${hit.title}` : ""),
      );
      lines.push(`   ${truncateOneLine(hit.snippet, 220)}`);
    });
  }
  if (result.signals) {
    lines.push("");
    lines.push(
      `Signals: coverage=${result.signals.tokenCoverage}, sources=${result.signals.uniqueSources}, topScore=${result.signals.topScore}, dominance=${result.signals.dominantSourceShare}`,
    );
  }
  if (result.debug?.topCandidates?.length) {
    lines.push("");
    lines.push("Trace:");
    result.debug.topCandidates.forEach((item, idx) => {
      lines.push(
        `${idx + 1}. [${item.score}] ${item.path}:${item.lineNumber} (base ${item.baseScore})`,
      );
    });
  }

  return {
    contentText: lines.join("\n"),
    structured: shapeSearchResult(result, responseFormat),
  };
}

async function handleKbGetRecord(args: JsonObject): Promise<ToolPayload> {
  const query = normalizeScalar(args?.query);
  if (!query) throw new Error("Missing required argument: query");
  const kind = normalizeScalar(args?.kind).toLowerCase() || "any";
  const maxChars = parsePositiveInt(args?.maxChars, 8000, 300, 50000);
  const docs = await getDocuments(false);
  const eligible = filterDocumentsByKind(docs, kind);
  const match = rankAndPickDocument(eligible, query);
  if (!match) throw new Error(`No ${kind === "any" ? "record" : kind} matched '${query}'`);

  const payload = buildDocumentPayload(match, maxChars);
  return {
    contentText: [
      "# kb.get_record",
      `Query: ${query}`,
      `Kind: ${kind}`,
      `Match: ${payload.path}`,
      payload.title ? `Title: ${payload.title}` : "",
      "",
      payload.bodyPreview,
    ]
      .filter((line) => line !== "")
      .join("\n"),
    structured: { query, kind, match: payload },
  };
}

async function handleCompatibilityRecordRead(
  kind: "topic" | "term",
  rawQuery: unknown,
  rawMaxChars: unknown,
  toolName: string,
): Promise<ToolPayload> {
  const query = normalizeScalar(rawQuery);
  if (!query) throw new Error(`Missing required argument: ${kind}`);
  const maxChars = parsePositiveInt(
    rawMaxChars,
    kind === "topic" ? 8000 : 5000,
    kind === "topic" ? 500 : 300,
    kind === "topic" ? 50000 : 30000,
  );
  const result = await handleKbGetRecord({ query, kind, maxChars });
  return {
    contentText: result.contentText.replace("# kb.get_record", `# ${toolName}`),
    structured: result.structured,
  };
}

function filterDocumentsByKind(docs: LocalDocument[], kind: string): LocalDocument[] {
  if (kind === "any") return docs;
  const pathSegments: Record<string, string> = {
    topic: "/topics/",
    term: "/terms/",
    module: "/modules/",
    project: "/projects/",
    decision: "/decisions/",
    source: "/sources/",
  };
  const segment = pathSegments[kind];
  if (!segment) throw new Error(`Unsupported record kind '${kind}'.`);
  return docs.filter((doc) => `/${doc.relPath}`.includes(segment) && doc.relPath.endsWith(".md"));
}

async function handleKbGetTopic(args: JsonObject): Promise<ToolPayload> {
  return handleCompatibilityRecordRead("topic", args?.topic, args?.maxChars, "kb.get_topic");
}

async function handleKbGetTerm(args: JsonObject): Promise<ToolPayload> {
  return handleCompatibilityRecordRead("term", args?.term, args?.maxChars, "kb.get_term");
}

async function handleKbListModules() {
  const docs = await getDocuments(false);
  const moduleDocs = docs
    .filter((doc) => doc.relPath.startsWith("kb/modules/") && doc.relPath.endsWith(".md"))
    .filter((doc) => !doc.relPath.endsWith("/index.md"));

  const ownershipPath = path.join(repoRoot, "kb", "modules", "topic-ownership.json");
  const ownership = await tryReadJson<OwnershipData>(ownershipPath, {});
  const ownerMap =
    ownership?.owners && typeof ownership.owners === "object" ? ownership.owners : {};
  const moduleTracks =
    ownership?.moduleTracks && typeof ownership.moduleTracks === "object"
      ? ownership.moduleTracks
      : {};

  const topicCounts = new Map<string, number>();
  Object.values(ownerMap).forEach((moduleKey) => {
    if (typeof moduleKey !== "string" || !moduleKey.trim()) return;
    topicCounts.set(moduleKey, (topicCounts.get(moduleKey) || 0) + 1);
  });

  const modules = moduleDocs
    .map((doc) => {
      const moduleKey = path.basename(doc.relPath, ".md");
      return {
        module: moduleKey,
        title: doc.title,
        path: doc.relPath,
        track: moduleTracks[moduleKey] || doc.track || "",
        topicCount: topicCounts.get(moduleKey) || 0,
      };
    })
    .sort((a, b) => a.module.localeCompare(b.module));

  const lines: string[] = [];
  lines.push(`# kb.list_modules`);
  lines.push(`Modules: ${modules.length}`);
  lines.push("");
  modules.forEach((item, idx) => {
    lines.push(
      `${idx + 1}. ${item.module} (${item.topicCount} topics)` +
        (item.track ? ` [track=${item.track}]` : ""),
    );
    lines.push(`   ${item.path}`);
  });

  return {
    contentText: lines.join("\n"),
    structured: { moduleCount: modules.length, modules },
  };
}

async function handleKbAnswerGrounded(args: JsonObject): Promise<ToolPayload> {
  const allowDirect = args?.allowDirect === true;
  if (DEFAULT_REQUIRE_CAPTURE && !allowDirect) {
    throw new Error(
      "Direct kb.answer_grounded calls are disabled (KB_MCP_REQUIRE_CAPTURE=true). Use kb.answer_and_capture, or pass allowDirect=true for explicit debug usage.",
    );
  }
  const payload = await buildGroundedAnswerPayload(args);
  return payload;
}

async function handleKbUpsertNote(args: JsonObject): Promise<ToolPayload> {
  const dryRun = Boolean(args?.dryRun);
  const result = await upsertKbNote({
    kind: normalizeScalar(args?.kind).toLowerCase(),
    title: normalizeScalar(args?.title),
    body: typeof args?.body === "string" ? args.body : "",
    path: normalizeScalar(args?.path),
    module: normalizeScalar(args?.module),
    track: normalizeScalar(args?.track),
    projectId: normalizeScalar(args?.projectId),
    type: normalizeScalar(args?.type),
    status: normalizeScalar(args?.status),
    tags: normalizeTags(args?.tags),
    owner: normalizeScalar(args?.owner),
    updated: normalizeDateString(args?.updated),
    append: Boolean(args?.append),
    conflictPolicy: normalizeScalar(args?.conflictPolicy).toLowerCase(),
    baseContentHash: normalizeScalar(args?.baseContentHash).toLowerCase(),
    sourceOperation: normalizeScalar(args?.sourceOperation).toLowerCase() || "upsert",
    dryRun,
  });

  const lines: string[] = [];
  lines.push(`# kb.upsert_note`);
  lines.push(`Kind: ${result.kind}`);
  lines.push(`Path: ${result.path}`);
  lines.push(`Action: ${result.action}${dryRun ? " (dry-run)" : ""}`);
  if (result.module) lines.push(`Module: ${result.module}`);
  if (result.track) lines.push(`Track: ${result.track}`);
  if (result.status) lines.push(`Status: ${result.status}`);
  if (result.type) lines.push(`Type: ${result.type}`);
  if (result.dedupe?.matched) {
    lines.push(
      `Dedupe: advisory candidate (${result.dedupe.reason}, score=${result.dedupe.score})`,
    );
  }
  if (result.proposal) {
    lines.push(`Proposal: ${result.proposal.proposalId}`);
    lines.push(`Review required: ${result.proposal.requiresReview}`);
  }

  return {
    contentText: lines.join("\n"),
    structured: result,
  };
}

async function handleKbAddOpenQuestion(args: JsonObject): Promise<ToolPayload> {
  const question = normalizeScalar(args?.question);
  const whyOpen = normalizeScalar(args?.whyOpen);
  const whatWouldResolve = normalizeScalar(args?.whatWouldResolve);
  if (!question) throw new Error("Missing required argument: question");
  if (!whyOpen) throw new Error("Missing required argument: whyOpen");
  if (!whatWouldResolve) throw new Error("Missing required argument: whatWouldResolve");

  const result = await addOpenQuestion({
    question,
    whyOpen,
    whatWouldResolve,
    status: normalizeScalar(args?.status) || "open",
    resolvedBy: normalizeScalar(args?.resolvedBy),
    relatedPath: normalizeScalar(args?.relatedPath),
    owner: normalizeScalar(args?.owner),
    source: normalizeScalar(args?.source) || "kb.add_open_question",
    dryRun: Boolean(args?.dryRun),
  });

  const lines: string[] = [];
  lines.push(`# kb.add_open_question`);
  lines.push(`Action: ${result.action}${result.dryRun ? " (dry-run)" : ""}`);
  lines.push(`File: ${result.path}`);
  lines.push(`Status: ${result.status}`);
  lines.push(`Question: ${result.question}`);

  return {
    contentText: lines.join("\n"),
    structured: result,
  };
}

async function handleKbAnswerAndCapture(args: JsonObject): Promise<ToolPayload> {
  const startedAt = performance.now();
  const dryRun = Boolean(args?.dryRun);
  const sloThresholdMs = resolveSloThreshold(args?.sloMs);
  const answerStartedAt = performance.now();
  const answerPayload = await withSpan("gke.answer", {}, () => buildGroundedAnswerPayload(args));
  const answerStageMs = roundMs(performance.now() - answerStartedAt);
  const answer = answerPayload.structured || {};

  const captureStrategyRaw = normalizeScalar(args?.captureStrategy).toLowerCase() || "auto";
  const responseMode = normalizeResponseMode(args?.responseMode);
  const strategy = captureStrategyRaw;
  const fastPathSkipEligible = Boolean(answer?.fastPath?.used && answer?.fastPath?.alreadyCaptured);
  const { capture, captureMs } = await withSpan(
    "gke.capture",
    safeAttributes(
      { "gke.capture.strategy": strategy, "gke.dry_run": dryRun },
      { "gke.capture.strategy": ["auto", "note", "open_question", "none"] },
    ),
    () => runCaptureStage(args, answer, strategy, captureStrategyRaw, dryRun, fastPathSkipEligible),
  );

  const lines: string[] = [];
  lines.push(`# kb.answer_and_capture`);
  lines.push(`Question: ${normalizeScalar(args?.question)}`);
  lines.push(`Answer abstained: ${Boolean(answer.abstained)}`);
  lines.push(`Response mode: ${responseMode}`);
  lines.push(`Capture strategy: ${strategy}`);
  lines.push(`Capture action: ${capture.action}${dryRun ? " (dry-run)" : ""}`);
  lines.push(`Capture file: ${capture.path}`);
  if (capture.reason) lines.push(`Capture reason: ${capture.reason}`);
  if (capture.proposal?.proposalId) {
    lines.push(`Capture proposal: ${capture.proposal.proposalId}`);
  }
  const answerTimings = answer?.timings || {};
  const timings = {
    retrievalMs: Number.isFinite(answerTimings?.retrievalMs) ? answerTimings.retrievalMs : null,
    synthesisMs: Number.isFinite(answerTimings?.synthesisMs) ? answerTimings.synthesisMs : null,
    answerMs: answerStageMs,
    captureMs,
    totalMs: roundMs(performance.now() - startedAt),
  };
  const slo = buildSloGuard(timings.totalMs, sloThresholdMs);
  lines.push(
    `Timings (ms): retrieval=${timings.retrievalMs ?? "n/a"}, synthesis=${timings.synthesisMs ?? "n/a"}, capture=${timings.captureMs}, total=${timings.totalMs}`,
  );
  lines.push(
    `SLO guard: ${slo.status.toUpperCase()} (threshold=${slo.thresholdMs} ms, total=${slo.totalMs} ms${slo.breached ? `, over=${slo.overByMs} ms` : ""})`,
  );
  lines.push(formatTokenUsage(answer.tokenUsage));
  lines.push("");
  lines.push(formatGroundedReply(answer));

  const warnings: string[] = [];
  if (slo.breached) {
    warnings.push(
      `SLO breach: total ${slo.totalMs} ms exceeds threshold ${slo.thresholdMs} ms by ${slo.overByMs} ms.`,
    );
  }

  return {
    contentText: lines.join("\n"),
    structured: {
      question: normalizeScalar(args?.question),
      strategy,
      responseMode,
      answer,
      capture,
      timings,
      slo,
      warnings,
      dryRun,
    },
  };
}

async function runCaptureStage(
  args: JsonObject,
  answer: any,
  strategy: string,
  captureStrategyRaw: string,
  dryRun: boolean,
  fastPathSkipEligible: boolean,
): Promise<{ capture: any; captureMs: number }> {
  let capture: any;
  let captureMs = 0;
  if (strategy === "auto") {
    const captureStartedAt = performance.now();
    capture = await autoCaptureFinding(args, answer, { dryRun, fastPathSkipEligible }).catch(
      (error: unknown) => ({
        action: "failed",
        dryRun,
        path: "(none)",
        reason: `Automatic retention failed: ${error instanceof Error ? error.message : String(error)}`,
      }),
    );
    captureMs = roundMs(performance.now() - captureStartedAt);
  } else if (strategy === "note") {
    const captureStartedAt = performance.now();
    const noteKind = normalizeScalar(args?.noteKind).toLowerCase() || "topic";
    const requestedModule = normalizeScalar(args?.module);
    const defaultTitle = inferNoteTitle(args?.question, noteKind);
    const noteTitle = normalizeScalar(args?.noteTitle) || defaultTitle;
    const noteBody =
      typeof args?.noteBody === "string" && args.noteBody.trim()
        ? args.noteBody
        : buildCapturedNoteBody({
            question: normalizeScalar(args?.question),
            grounded: answer,
          });
    capture = await upsertKbNote({
      kind: noteKind,
      title: noteTitle,
      body: noteBody,
      path: normalizeScalar(args?.notePath),
      module: requestedModule,
      track: normalizeScalar(args?.track),
      projectId: normalizeScalar(args?.projectId),
      type: normalizeScalar(args?.noteType) || "concept",
      status: normalizeScalar(args?.noteStatus) || "draft",
      tags:
        normalizeTags(args?.noteTags) ||
        inferDefaultTags(
          args?.mode,
          requestedModule || inferPrimaryModule(args?.question, args?.mode),
        ),
      owner: normalizeScalar(args?.noteOwner) || "kb-mcp-server",
      updated: normalizeDateString(""),
      append: Boolean(args?.append),
      conflictPolicy: normalizeScalar(args?.conflictPolicy).toLowerCase(),
      sourceOperation: "answer",
      evidenceCitations: Array.isArray(answer?.citations) ? answer.citations : [],
      evidenceRoutes: Array.isArray(answer?.evidence)
        ? (answer.evidence as SearchHit[]).map((item) => ({
            path: normalizeScalar(item?.path),
            track: normalizeScalar(item?.track),
            module: normalizeScalar(item?.module),
            projectId: inferEvidenceProjectId(item?.path),
            score: Number(item?.score),
          }))
        : [],
      groundedConfidence:
        answer?.confidence && typeof answer.confidence === "object" ? answer.confidence : null,
      dryRun,
    });
    captureMs = roundMs(performance.now() - captureStartedAt);
  } else if (strategy === "open_question") {
    const captureStartedAt = performance.now();
    const gateReasons = Array.isArray(answer?.gate?.reasons) ? answer.gate.reasons : [];
    const whyOpen = gateReasons.length
      ? `Grounded answer abstained due to evidence gate: ${gateReasons.join("; ")}.`
      : "Grounded evidence was insufficient for a reliable answer.";
    capture = await addOpenQuestion({
      question: normalizeScalar(args?.question),
      whyOpen,
      whatWouldResolve:
        "Provide system/version context and concrete Domain object names (transaction code, class, CDS view, or workflow step) to improve grounding.",
      status: "open",
      resolvedBy: "",
      relatedPath: "",
      owner: normalizeScalar(args?.noteOwner) || "kb-mcp-server",
      source: "kb.answer_and_capture",
      dryRun,
    });
    captureMs = roundMs(performance.now() - captureStartedAt);
  } else if (strategy === "none") {
    capture = {
      action: "skipped",
      dryRun,
      path: "(none)",
      reason: "Capture disabled by caller (captureStrategy=none).",
    };
    captureMs = 0;
  } else {
    throw new Error(
      `Unsupported captureStrategy '${captureStrategyRaw}'. Use auto, note, open_question, or none.`,
    );
  }
  return { capture, captureMs };
}

/**
 * Automatic, update-first retention. Without a finding there is nothing new
 * to retain. With one, the server updates the record that already owns the
 * subject (project record, explicit note, same-slug or duplicate note) and
 * creates a new note only when no home exists.
 */
async function autoCaptureFinding(
  args: JsonObject,
  answer: any,
  options: { dryRun: boolean; fastPathSkipEligible: boolean },
): Promise<any> {
  const { dryRun } = options;
  const finding = typeof args?.noteBody === "string" ? args.noteBody.trim() : "";
  const skipped = (reason: string) => ({ action: "skipped", dryRun, path: "(none)", reason });
  if (options.fastPathSkipEligible && !finding) {
    return skipped("Existing curated term note was reused via fast path.");
  }
  if (!DEFAULT_ENABLE_WRITES && !dryRun) {
    return skipped("Writes are disabled for this workspace; nothing was retained.");
  }
  if (!finding) {
    return skipped(
      answer?.abstained
        ? "The KB lacks this answer. After establishing a durable answer, call again with captureStrategy=auto and noteBody (plus projectId for a project fact). Use open_question if it stays unresolved."
        : "The KB already covers this; nothing new to retain.",
    );
  }

  const notePath = normalizeScalar(args?.notePath);
  // Keep retention routed by retrieval rank even when extraction cites a different line.
  const citedPath = answer?.abstained ? "" : normalizeScalar(answer.evidence[0]?.path);
  const explicitProjectId = normalizeScalar(args?.projectId);
  const projectId =
    explicitProjectId ||
    inferEvidenceProjectId(notePath) ||
    (notePath ? "" : inferEvidenceProjectId(citedPath));
  const today = getTodayIsoDate();
  if (projectId) {
    const recorded = await projectService
      .recordChange({ projectId, change: finding, date: today, dryRun })
      .catch((error) => {
        // An inferred folder that is not a project record falls through to notes.
        if (explicitProjectId) throw error;
        return null;
      });
    if (recorded) {
      if (recorded.changed && !dryRun) await scheduleDocumentRefresh();
      return {
        action: recorded.changed ? "updated" : "unchanged",
        home: "project",
        path: recorded.path,
        projectId: recorded.projectId,
        section: "Last meaningful change",
        dryRun,
      };
    }
  }

  const kind = normalizeScalar(args?.noteKind).toLowerCase() === "term" ? "term" : "topic";
  const title = normalizeScalar(args?.noteTitle) || inferNoteTitle(args?.question, kind);
  const updateExisting = async (target: string, home: string) => {
    const result = await captureService.appendUpdate({
      path: target,
      heading: title,
      body: finding,
      updated: today,
      dryRun,
    });
    return { action: result.action, home, path: result.path, dryRun };
  };
  if (notePath && (await captureService.targetHash(notePath))) {
    return updateExisting(notePath, "explicit-note");
  }

  const note = await upsertKbNote({
    kind,
    title,
    body: finding,
    path: notePath,
    module: normalizeScalar(args?.module),
    track: normalizeScalar(args?.track),
    type: normalizeScalar(args?.noteType) || "concept",
    status: normalizeScalar(args?.noteStatus) || "draft",
    tags:
      normalizeTags(args?.noteTags) ||
      inferDefaultTags(
        args?.mode,
        normalizeScalar(args?.module) || inferPrimaryModule(args?.question, args?.mode),
      ),
    owner: normalizeScalar(args?.noteOwner) || "kb-mcp-server",
    updated: today,
    sourceOperation: "answer",
    evidenceCitations: Array.isArray(answer?.citations) ? answer.citations : [],
    evidenceRoutes: Array.isArray(answer?.evidence)
      ? (answer.evidence as SearchHit[]).map((item) => ({
          path: normalizeScalar(item?.path),
          track: normalizeScalar(item?.track),
          module: normalizeScalar(item?.module),
          projectId: inferEvidenceProjectId(item?.path),
          score: Number(item?.score),
        }))
      : [],
    groundedConfidence:
      answer?.confidence && typeof answer.confidence === "object" ? answer.confidence : null,
    planOnly: true,
    dryRun,
  });
  if (note.existsBefore) return updateExisting(note.path, "same-subject-note");
  if (note.duplicateCandidates?.length) {
    return updateExisting(note.duplicateCandidates[0].path, "matching-note");
  }
  if (!notePath && /^kb\/(topics|terms)\/.+\.md$/.test(citedPath)) {
    return updateExisting(citedPath, "cited-note");
  }
  return { ...(await note.commit()), home: "new-note" };
}

function formatGroundedReply(answer: GroundedAnswerResult): string {
  const { rating, rationale, sources } = formatAnswerEvidence(answer);
  return [answer.answer, "", rating, sources, rationale].join("\n");
}

async function buildGroundedAnswerPayload(args: JsonObject): Promise<ToolPayload> {
  const structured = await groundingService.answer(args);
  const contentText = [
    "# kb.answer_grounded",
    `Question: ${structured.question}`,
    `Strict gate: ${structured.gate.pass ? "pass" : "fail"}`,
    formatTokenUsage(structured.tokenUsage),
    "",
    formatGroundedReply(structured),
  ].join("\n");

  const payload: ToolPayload = { contentText, structured };
  return shapeGroundedPayload(
    attachSloGuardToPayload(payload, resolveSloThreshold(args?.sloMs)),
    args,
  );
}

function formatTokenUsage(usage: GroundedTokenUsage | null | undefined): string {
  if (!usage || !Number.isFinite(usage.totalTokens)) return "Token usage: unavailable";
  const prefix = usage.kind === "estimate" ? "~" : "";
  const label = usage.kind === "estimate" ? "estimate" : "provider reported";
  return `Token usage: ${prefix}${usage.totalTokens} visible tokens (${label}: request ${usage.requestTokens}, evidence ${usage.evidenceTokens}, answer ${usage.answerTokens})`;
}

async function handleKbRefresh() {
  // Rebuild only the index this server answers from. Building the other backend
  // too doubled the work and, for BM25, held the whole corpus in memory. A call
  // that asks for the other backend still sees changed files: its index is
  // rebuilt at its next re-check.
  const stats = await groundingService.refresh(DEFAULT_RETRIEVAL_BACKEND);
  const sqliteStats = DEFAULT_RETRIEVAL_BACKEND === "sqlite" ? stats : null;
  return {
    contentText: `Refreshed KB index (${DEFAULT_RETRIEVAL_BACKEND}). Documents: ${stats.documents}, chunks: ${stats.chunks}, tracks: ${Object.keys(stats.byTrack).length}, sources: ${Object.keys(stats.bySourceKind).length}`,
    structured: { refreshed: true, backend: DEFAULT_RETRIEVAL_BACKEND, stats, sqliteStats },
  };
}

async function runSearch(args: JsonObject): Promise<SearchResult> {
  return groundingService.search(args as SearchArgs & { backend?: unknown });
}

function buildDocumentPayload(doc: LocalDocument, maxChars: number) {
  const bodyPreview = doc.body.trim().slice(0, maxChars);
  return {
    path: doc.relPath,
    title: doc.title,
    track: doc.track || "",
    module: doc.module || "",
    sourceKind: doc.sourceKind,
    frontmatter: doc.frontmatter,
    bodyPreview,
    truncated: doc.body.length > bodyPreview.length,
  };
}

function rankAndPickDocument(docs: LocalDocument[], query: string): LocalDocument | null {
  const q = normalizeForMatch(query);
  const scored = docs
    .map((doc) => ({ doc, score: scoreDocumentMatch(doc, q) }))
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score || a.doc.relPath.localeCompare(b.doc.relPath));
  return scored[0]?.doc || null;
}

function scoreDocumentMatch(doc: LocalDocument, normalizedQuery: string): number {
  const rel = normalizeForMatch(doc.relPath);
  const base = normalizeForMatch(path.basename(doc.relPath, path.extname(doc.relPath)));
  const title = normalizeForMatch(doc.title || "");

  let score = 0;
  if (rel === normalizedQuery) score += 120;
  if (rel.endsWith(`/${normalizedQuery}`)) score += 100;
  if (base === normalizedQuery) score += 95;
  if (base.includes(normalizedQuery)) score += 60;
  if (title && title.includes(normalizedQuery)) score += 40;
  if (normalizedQuery.includes(base)) score += 25;
  return score;
}

function scheduleDocumentRefresh(): Promise<void> {
  if (pendingDocRefresh) return pendingDocRefresh;
  pendingDocRefresh = new Promise<void>((resolve, reject) => {
    setTimeout(async () => {
      try {
        await groundingService.refresh();
        resolve();
      } catch (error) {
        reject(error);
      } finally {
        pendingDocRefresh = null;
      }
    }, WRITE_REFRESH_DEBOUNCE_MS);
  });
  return pendingDocRefresh;
}

async function upsertKbNote(options: JsonObject): Promise<any> {
  const kind = normalizeScalar(options?.kind).toLowerCase();
  if (kind !== "topic" && kind !== "term") {
    throw new Error("Invalid note kind. Expected 'topic' or 'term'.");
  }

  const title = normalizeScalar(options?.title);
  const body = typeof options?.body === "string" ? options.body.trim() : "";
  if (!title) throw new Error("Missing title for note upsert.");
  if (!body) throw new Error("Missing body for note upsert.");

  const dryRun = Boolean(options?.dryRun);
  assertWriteAllowed({ dryRun, toolName: "kb.upsert_note" });
  const today = normalizeDateString(options?.updated) || getTodayIsoDate();
  const normalizedTags = normalizeTags(options?.tags);
  const moduleKey = kind === "topic" ? normalizeScalar(options?.module) : "";
  const requestedTrack = normalizeScalar(options?.track);
  const fallbackTrack =
    kind === "topic" && moduleKey
      ? await resolveTrackForModule(moduleKey, workspace.domain.captureDefaults.track)
      : kind === "topic"
        ? workspace.domain.captureDefaults.track
        : "";
  const conflictPolicy = normalizeScalar(options?.conflictPolicy).toLowerCase();
  if (conflictPolicy && !["error", "append", "replace"].includes(conflictPolicy)) {
    throw new Error("Invalid conflict policy. Expected error, append, or replace.");
  }
  const proposedAction: CaptureAction | undefined = options?.append
    ? "append"
    : conflictPolicy === "append" || conflictPolicy === "replace"
      ? conflictPolicy
      : undefined;
  const sourceOperationRaw = normalizeScalar(options?.sourceOperation).toLowerCase();
  const sourceOperation: CaptureSourceOperation = ["answer", "ingest", "upsert"].includes(
    sourceOperationRaw,
  )
    ? (sourceOperationRaw as CaptureSourceOperation)
    : "upsert";
  const plan = await captureService.plan({
    sourceOperation,
    kind,
    title,
    body,
    requestedPath: normalizeScalar(options?.path),
    module: moduleKey,
    track: requestedTrack,
    projectId: normalizeScalar(options?.projectId),
    type: normalizeScalar(options?.type) || "concept",
    status: normalizeScalar(options?.status) || "draft",
    tags: normalizedTags || inferDefaultTags("domain", moduleKey || workspace.domain.defaultModule),
    owner: normalizeScalar(options?.owner) || "kb-mcp-server",
    updated: today,
    proposedAction,
    evidenceCitations: Array.isArray(options?.evidenceCitations) ? options.evidenceCitations : [],
    evidenceRoutes: Array.isArray(options?.evidenceRoutes) ? options.evidenceRoutes : [],
    routingDefaults:
      kind === "topic"
        ? { track: fallbackTrack, module: workspace.domain.defaultModule }
        : undefined,
    groundedConfidence:
      options?.groundedConfidence && typeof options.groundedConfidence === "object"
        ? options.groundedConfidence
        : null,
    persist: false,
  });
  const requestedBaseContentHash = normalizeScalar(options?.baseContentHash).toLowerCase();
  if (requestedBaseContentHash && requestedBaseContentHash !== plan.proposal.baseContentHash) {
    throw new Error(`Capture target changed before planning: ${plan.proposal.proposedNote.path}`);
  }
  const commit = () => commitKbNotePlan(plan, { kind, title, dryRun, sourceOperation, options });
  if (options?.planOnly) {
    return {
      path: plan.proposal.proposedNote.path,
      existsBefore: plan.targetExists,
      duplicateCandidates: plan.proposal.duplicateCandidates,
      commit,
    };
  }
  return commit();
}

async function commitKbNotePlan(
  plan: Awaited<ReturnType<typeof captureService.plan>>,
  context: {
    kind: string;
    title: string;
    dryRun: boolean;
    sourceOperation: CaptureSourceOperation;
    options: JsonObject;
  },
): Promise<any> {
  const { kind, title, dryRun, sourceOperation, options } = context;
  const normalizedTags = normalizeTags(options?.tags);
  const unchanged =
    sourceOperation === "ingest" &&
    plan.targetExists &&
    plan.proposal.proposedAction === "replace" &&
    (await captureService.isUnchanged(plan.proposal));
  let action = "unchanged";
  let proposalPath: string | null = null;
  if (!unchanged && plan.proposal.requiresReview) {
    if (!dryRun) proposalPath = await captureService.persist(plan.proposal);
    action = "proposed";
  } else if (!unchanged) {
    const applied = await captureService.applyUnreviewed(plan.proposal, { dryRun });
    action = applied.action;
  }

  const candidate = plan.proposal.duplicateCandidates[0];
  const dedupe = candidate
    ? {
        matched: true,
        advisory: true,
        reason: candidate.matchReason,
        score: candidate.score,
        titleScore: candidate.titleScore,
        bodyScore: candidate.bodyScore,
        path: candidate.path,
        title: candidate.title,
      }
    : { matched: false };

  return {
    kind,
    path: plan.proposal.proposedNote.path,
    action,
    dryRun,
    existsBefore: plan.targetExists,
    title,
    module: plan.proposal.proposedNote.module,
    track: plan.proposal.proposedNote.track,
    projectId: plan.proposal.proposedNote.projectId,
    type: kind === "topic" ? normalizeScalar(options?.type) || "concept" : null,
    status: kind === "topic" ? normalizeScalar(options?.status) || "draft" : null,
    tags: normalizedTags || null,
    dedupe,
    duplicateCandidates: plan.proposal.duplicateCandidates,
    baseContentHash: plan.proposal.baseContentHash,
    routing: plan.proposal.routing,
    proposal: plan.proposal.requiresReview
      ? {
          proposalId: plan.proposal.proposalId,
          path: proposalPath,
          status: dryRun ? "dry-run" : "pending",
          requiresReview: true,
          reasons: plan.proposal.reviewReasons,
          proposedAction: plan.proposal.proposedAction,
          routing: plan.proposal.routing,
        }
      : null,
  };
}

async function addOpenQuestion(options: JsonObject): Promise<any> {
  const dryRun = Boolean(options?.dryRun);
  assertWriteAllowed({ dryRun, toolName: "kb.add_open_question" });
  return openQuestionService.add({
    question: options?.question,
    whyOpen: options?.whyOpen,
    whatWouldResolve: options?.whatWouldResolve,
    status: options?.status,
    resolvedBy: options?.resolvedBy,
    relatedPath: options?.relatedPath,
    owner: options?.owner,
    source: options?.source,
    dryRun,
  });
}

async function refreshOpenQuestionRetrieval(): Promise<void> {
  await groundingService.refresh();
}

function buildCapturedNoteBody({
  question,
  grounded,
}: {
  question: string;
  grounded: any;
}): string {
  const answer = typeof grounded?.answer === "string" ? grounded.answer.trim() : "";
  const confidence = grounded?.confidence || {};
  const citations = Array.isArray(grounded?.citations) ? grounded.citations : [];
  const lines: string[] = [];
  lines.push("## Question");
  lines.push(`- ${question}`);
  lines.push("");
  lines.push("## Grounded answer");
  lines.push(answer || "- No grounded answer text was produced.");
  lines.push("");
  lines.push("## Confidence");
  lines.push(`- ${confidence.label || "low"} (${confidence.score ?? "n/a"})`);
  if (confidence.rationale) lines.push(`- rationale: ${confidence.rationale}`);
  lines.push("");
  lines.push("## Evidence");
  if (!citations.length) {
    lines.push("- No citations were returned.");
  } else {
    citations.slice(0, 8).forEach((citation: any) => {
      lines.push(`- ${citation.path}:${citation.line} (score ${citation.score})`);
    });
  }
  lines.push("");
  lines.push("## Last updated");
  lines.push(getTodayIsoDate());
  return lines.join("\n");
}

function inferPrimaryModule(question: unknown, mode: unknown): string {
  const q = normalizeScalar(question).toLowerCase();
  const internalMode = resolveModeAlias(workspace.domain, normalizeScalar(mode).toLowerCase());
  if (internalMode === "project") return workspace.domain.projectModeModule;
  for (const rule of workspace.domain.primaryModuleRules) {
    if (rule.queryRegex.test(q)) return rule.module;
  }
  return workspace.domain.defaultModule;
}

function inferEvidenceProjectId(value: unknown): string {
  const evidencePath = normalizeScalar(value).replaceAll("\\", "/");
  return evidencePath.match(/(?:^|\/)projects\/([^/]+)(?:\/|$)/)?.[1] || "";
}

function inferNoteTitle(question: unknown, kind: string): string {
  const clean = singleLine(question).replace(/\?+$/, "");
  if (kind === "term" && /^[A-Z0-9/_-]{2,20}$/.test(clean)) return clean;
  if (clean.length <= 140) return toTitleCase(clean);
  return toTitleCase(clean.slice(0, 137)) + "...";
}

function inferDefaultTags(mode: unknown, module: string): string[] {
  const domain = workspace.domain;
  const tags = ["kb-captured"];
  if (module) tags.push(module);
  const internalMode = resolveModeAlias(domain, normalizeScalar(mode).toLowerCase());
  if (internalMode === "project") {
    const alias = Object.entries(domain.modeAliases).find(([, value]) => value === "project");
    tags.push(alias ? alias[0] : "project");
  }
  for (const rule of domain.captureDefaults.moduleTagRules) {
    if (rule.moduleRegex.test(module || "")) tags.push(rule.tag);
  }
  return [...new Set(tags)];
}

function normalizeResponseMode(value: unknown): string {
  const mode = normalizeScalar(value).toLowerCase();
  if (mode === "fast" || mode === "curate") return mode;
  return "auto";
}

function normalizeTags(value: unknown): string[] | null {
  if (Array.isArray(value)) {
    const normalized = value.map((item) => singleLine(item)).filter(Boolean);
    return normalized.length ? normalized : null;
  }
  const asString = normalizeScalar(value);
  if (!asString) return null;
  const normalized = asString
    .split(",")
    .map((item) => singleLine(item))
    .filter(Boolean);
  return normalized.length ? normalized : null;
}

function normalizeStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((item) => normalizeScalar(item)).filter(Boolean);
}

function normalizeDecisionEvidence(value: unknown): DecisionEvidenceInput[] {
  if (!Array.isArray(value)) return [];
  return value.map((item) => ({
    path: normalizeScalar(item?.path),
    line: Number(item?.line),
  }));
}

function normalizeDecisionReviewEvidence(value: unknown): DecisionEvidenceReviewInput[] {
  if (!Array.isArray(value)) return [];
  return value.map((item) => ({
    path: normalizeScalar(item?.path),
    line: Number(item?.line),
    classification: (normalizeScalar(item?.classification).toLowerCase() ||
      undefined) as DecisionEvidenceReviewInput["classification"],
    note: normalizeScalar(item?.note) || undefined,
  }));
}

function decisionFreshnessWarning(decision: DecisionRecord): string {
  if (decision.reviewState === "overdue") {
    return `STALE: decision ${decision.decisionId} was due for review after ${decision.reviewAfter}; evidence was last checked ${decision.evidenceCheckedAt}.`;
  }
  if (decision.reviewState === "due") {
    return `REVIEW DUE: decision ${decision.decisionId} is due on ${decision.reviewAfter}; evidence was last checked ${decision.evidenceCheckedAt}.`;
  }
  return "";
}

function shapeDecisionRecord(
  decision: DecisionRecord,
  responseFormat: ResponseFormat,
): DecisionRecord | Record<string, unknown> {
  if (responseFormat === "full") return decision;
  return {
    decisionId: decision.decisionId,
    workspaceId: decision.workspaceId,
    projectId: decision.projectId,
    title: decision.title,
    status: decision.status,
    owner: decision.owner,
    decidedAt: decision.decidedAt,
    evidenceCheckedAt: decision.evidenceCheckedAt,
    reviewAfter: decision.reviewAfter,
    confidence: decision.confidence,
    updated: decision.updated,
    tags: decision.tags,
    recommendation: decision.recommendation,
    reviewState: decision.reviewState,
    path: decision.path,
  };
}

function shapeDecisionMutation(result: JsonObject, args: JsonObject): JsonObject {
  if (normalizeResponseFormat(args?.responseFormat) === "full") return result;
  const shaped = { ...result };
  delete shaped.content;
  delete shaped.decisionContent;
  delete shaped.replacementContent;
  return shaped;
}

function formatDecisionText(decision: DecisionRecord, warning: string): string {
  const lines = [
    "# kb.get_decision",
    `Decision: ${decision.title} (${decision.decisionId})`,
    `Status: ${decision.status}`,
    `Review state: ${decision.reviewState}`,
    `Evidence checked: ${decision.evidenceCheckedAt}`,
    `Review after: ${decision.reviewAfter}`,
    warning,
    "",
    "## Question",
    decision.question,
    "",
    "## Recommendation",
    decision.recommendation,
    "",
    "## Rationale",
    decision.rationale,
  ];
  if (decision.evidence.length) {
    lines.push(
      "",
      "## Evidence",
      ...decision.evidence.map(
        (evidence) => `- ${evidence.path}:${evidence.line} (${evidence.section})`,
      ),
    );
  }
  return lines.filter((line, index) => line || lines[index - 1] !== "").join("\n");
}

function normalizeDateString(value: unknown): string {
  const raw = normalizeScalar(value);
  if (!raw) return "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return "";
  return raw;
}

function getTodayIsoDate(): string {
  return new Date().toISOString().slice(0, 10);
}

function singleLine(value: unknown): string {
  return `${value || ""}`.replace(/\s+/g, " ").trim();
}

let ownershipCache = {
  loadedAt: 0,
  moduleTracks: {} as Record<string, string>,
};

async function resolveTrackForModule(module: unknown, fallbackTrack: string): Promise<string> {
  const moduleKey = normalizeScalar(module);
  if (!moduleKey) return fallbackTrack || workspace.domain.captureDefaults.track;
  const now = Date.now();
  if (!ownershipCache.loadedAt || now - ownershipCache.loadedAt > DEFAULT_CACHE_TTL_MS) {
    const ownershipPath = path.join(repoRoot, "kb", "modules", "topic-ownership.json");
    const ownership = await tryReadJson<OwnershipData>(ownershipPath, {});
    ownershipCache = {
      loadedAt: now,
      moduleTracks:
        ownership?.moduleTracks && typeof ownership.moduleTracks === "object"
          ? ownership.moduleTracks
          : {},
    };
  }
  return (
    normalizeScalar(ownershipCache.moduleTracks[moduleKey]) ||
    fallbackTrack ||
    workspace.domain.captureDefaults.track
  );
}

function toTitleCase(text: unknown): string {
  return singleLine(text)
    .split(" ")
    .filter(Boolean)
    .map((word: string) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");
}

async function getDocuments(forceRefresh: boolean): Promise<LocalDocument[]> {
  const documents = await groundingService.listDocuments({ forceRefresh });
  return documents.map((document) => ({
    ...document,
    absPath: path.resolve(repoRoot, document.relPath),
    lines: document.body.split(/\r?\n/),
  }));
}

function normalizeForMatch(value: unknown): string {
  return normalizeScalar(value).toLowerCase().replace(/\\/g, "/").replace(/\.md$/i, "");
}

function roundMs(value: number): number {
  return Number(Number(value || 0).toFixed(2));
}

function resolveSloThreshold(value: unknown): number {
  return parsePositiveInt(value, DEFAULT_SLO_MS, 50, 120 * 1000);
}

function buildSloGuard(totalMs: number, thresholdMs: unknown) {
  const normalizedTotalMs = roundMs(totalMs);
  const normalizedThresholdMs = resolveSloThreshold(thresholdMs);
  const breached = normalizedTotalMs > normalizedThresholdMs;
  const overByMs = breached ? roundMs(normalizedTotalMs - normalizedThresholdMs) : 0;
  return {
    thresholdMs: normalizedThresholdMs,
    totalMs: normalizedTotalMs,
    breached,
    overByMs,
    status: breached ? "breach" : "ok",
  };
}

function attachSloGuardToPayload(payload: ToolPayload, thresholdMs: unknown): ToolPayload {
  if (!payload || typeof payload !== "object") return payload;
  if (!payload.structured || typeof payload.structured !== "object") return payload;

  const timings = payload.structured?.timings || {};
  const totalMs = payload.structured?.timings?.totalMs;
  if (!Number.isFinite(totalMs)) return payload;

  const slo = buildSloGuard(totalMs, thresholdMs);
  payload.structured.slo = slo;
  if (!Array.isArray(payload.structured.warnings)) {
    payload.structured.warnings = [];
  }
  if (slo.breached) {
    payload.structured.warnings.push(
      `SLO breach: total ${slo.totalMs} ms exceeds threshold ${slo.thresholdMs} ms by ${slo.overByMs} ms.`,
    );
  }

  let text = typeof payload.contentText === "string" ? payload.contentText.trimEnd() : "";
  const timingsLine = `Timings (ms): retrieval=${formatTimingValue(timings.retrievalMs)}, synthesis=${formatTimingValue(timings.synthesisMs)}, capture=${formatTimingValue(timings.captureMs)}, total=${formatTimingValue(timings.totalMs)}`;
  const sloLine = `SLO guard: ${slo.status.toUpperCase()} (threshold=${slo.thresholdMs} ms, total=${slo.totalMs} ms${slo.breached ? `, over=${slo.overByMs} ms` : ""})`;
  const injectLines: string[] = [];
  if (!text.includes("Timings (ms):")) injectLines.push(timingsLine);
  if (!text.includes("SLO guard:")) injectLines.push(sloLine);
  if (injectLines.length) {
    text = injectGroundedMetaLines(text, injectLines);
  }
  payload.contentText = text;
  return payload;
}

function injectGroundedMetaLines(text: string, lines: string[]): string {
  const cleanText = typeof text === "string" ? text.trimEnd() : "";
  const inject = lines.filter(Boolean).join("\n");
  if (!inject) return cleanText;

  if (cleanText.startsWith("# kb.answer_grounded") && cleanText.includes("Strict gate:")) {
    return cleanText.replace(/(Strict gate:[^\n]*)(\n|$)/, `$1\n${inject}\n`);
  }
  return `${cleanText}\n\n${inject}`.trim();
}

function formatTimingValue(value: unknown): string {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? `${roundMs(numeric)}` : "n/a";
}

function truncateOneLine(text: string, maxLength: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= maxLength) return clean;
  return `${clean.slice(0, maxLength - 3)}...`;
}

function parseBooleanEnv(raw: unknown, fallback: boolean): boolean {
  if (typeof raw !== "string") return fallback;
  const normalized = raw.trim().toLowerCase();
  if (normalized === "1" || normalized === "true" || normalized === "yes" || normalized === "on")
    return true;
  if (normalized === "0" || normalized === "false" || normalized === "no" || normalized === "off")
    return false;
  return fallback;
}

function normalizeResponseFormat(value: unknown): ResponseFormat {
  const format = normalizeScalar(value).toLowerCase();
  if (format === "full") return "full";
  if (format === "compact") return "compact";
  return DEFAULT_RESPONSE_FORMAT;
}

function normalizeResponseFormatValue(value: unknown): ResponseFormat {
  const format = normalizeScalar(value).toLowerCase();
  return format === "full" ? "full" : "compact";
}

function assertWriteAllowed({ dryRun, toolName }: { dryRun: boolean; toolName: string }): void {
  if (dryRun || DEFAULT_ENABLE_WRITES) return;
  throw new Error(
    `${toolName} is write-gated. Restart the MCP server with KB_MCP_ENABLE_WRITES=true to allow real KB writes, or pass dryRun=true to preview safely.`,
  );
}

function shapeSearchResult(result: SearchResult, responseFormat: ResponseFormat): any {
  if (responseFormat === "full") return result;
  const shaped = {
    ...result,
    hits: Array.isArray(result?.hits) ? result.hits.map(compactHit) : [],
  };
  if (shaped.debug) {
    shaped.debug = {
      queryTokens: shaped.debug.queryTokens,
      candidateCountBeforeDedupe: shaped.debug.candidateCountBeforeDedupe,
      candidateCountAfterDedupe: shaped.debug.candidateCountAfterDedupe,
      topCandidates: Array.isArray(shaped.debug.topCandidates)
        ? shaped.debug.topCandidates.slice(0, 5).map((item) => ({
            path: item.path,
            lineNumber: item.lineNumber,
            title: item.title,
            score: item.score,
            baseScore: item.baseScore,
            matchedTokens: item.matchedTokens,
            rerankAdjustments: item.rerankAdjustments,
          }))
        : [],
    };
  }
  return shaped;
}

function shapeGroundedPayload(payload: ToolPayload, args: JsonObject): ToolPayload {
  if (normalizeResponseFormat(args?.responseFormat) === "full") return payload;
  if (!payload?.structured || typeof payload.structured !== "object") return payload;

  if (Array.isArray(payload.structured.evidence)) {
    payload.structured.evidence = payload.structured.evidence.map(compactHit);
  }
  if (payload.structured.search?.debug && !args?.debug) {
    payload.structured.search.debug = null;
  }
  if (payload.structured.search?.debug?.topCandidates) {
    payload.structured.search.debug.topCandidates = payload.structured.search.debug.topCandidates
      .slice(0, 5)
      .map((item: any) => ({
        path: item.path,
        lineNumber: item.lineNumber,
        title: item.title,
        score: item.score,
        baseScore: item.baseScore,
        matchedTokens: item.matchedTokens,
        rerankAdjustments: item.rerankAdjustments,
      }));
  }
  return payload;
}

function compactHit(hit: SearchHit | any) {
  return {
    path: hit.path,
    lineNumber: hit.lineNumber,
    endLine: hit.endLine,
    score: hit.score,
    title: hit.title,
    sourceKind: hit.sourceKind,
    track: hit.track,
    module: hit.module,
    snippet: truncateOneLine(hit.snippet || "", 240),
    matchedTokens: Array.isArray(hit.matchedTokens) ? hit.matchedTokens.slice(0, 12) : [],
  };
}

function normalizeLogLevel(level: unknown): LogLevel {
  const candidate = `${level || ""}`.toLowerCase().trim();
  if (candidate in logOrder) return candidate as LogLevel;
  return "error";
}

function log(level: LogLevel, message: string): void {
  if (!(level in logOrder)) return;
  if (logOrder[level] > logOrder[logLevel]) return;
  process.stderr.write(`[kb-mcp:${level}] ${message}\n`);
}

async function tryReadJson<T = unknown>(filePath: string, fallback: T): Promise<T> {
  try {
    const raw = await fs.readFile(filePath, "utf8");
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function safeErrorMessage(error: unknown): string {
  if (!error) return "Unknown error";
  if (typeof error === "string") return error;
  if (error instanceof Error && error.message) return error.message;
  try {
    return JSON.stringify(error);
  } catch {
    return "Unknown error";
  }
}

function createJsonRpcError(code: number, message: string): Error {
  const error = new Error(message);
  (error as Error & { code?: number }).code = code;
  return error;
}

function toJsonRpcErrorCode(error: unknown): number {
  if (error && typeof error === "object" && "code" in error) {
    const code = (error as { code?: unknown }).code;
    if (Number.isInteger(code)) return code as number;
  }
  return -32603;
}

function jsonRpcToolError(message: string) {
  return {
    isError: true,
    content: [{ type: "text", text: message }],
  };
}

// Reusable dispatch surface so alternate transports (e.g. the loopback
// Streamable HTTP bridge in server-http.ts) can drive the exact same handlers
// as the stdio server, guaranteeing transport parity.
export { handleRequest, handleNotification };

/**
 * Only auto-start the stdio transport when this module is the process entry
 * point. realpathSync normalizes symlinked paths (e.g. /tmp vs /private/tmp)
 * so the comparison holds under tsx/node and when imported as a library.
 */
function isDirectEntry(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === __filename;
  } catch {
    return false;
  }
}

if (isDirectEntry()) {
  main().catch((error) => {
    log("error", safeErrorMessage(error));
    process.exit(1);
  });
}
