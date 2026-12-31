import type { AgentErrorCode } from "../agents/errors.js";
import type { ChannelErrorCode } from "../channels/errors.js";
import { NETWORK_ERROR_CODES } from "../errors/codes.js";
import { EVAL_ERROR_CODES } from "../evals/constants.js";
import type { FunctionErrorCode } from "../functions/service.js";
import type { GitErrorCode } from "../git/errors.js";
import { HOSTED_ERROR_CODES } from "../hosted/errors.js";
import { MEMORY_ERROR_CODES } from "../memory/host.js";

export const TELEMETRY_EVENT_NAMES = [
  "host_started",
  "provider_connected",
  "run_finished",
  "agent_turn_finished",
  "eval_run_finished",
  "feature_used",
  "heartbeat",
] as const;

export type TelemetryEventName = (typeof TELEMETRY_EVENT_NAMES)[number];

export const TELEMETRY_OPERATING_SYSTEMS = ["darwin", "linux", "win32", "other"] as const;
export type TelemetryOperatingSystem = (typeof TELEMETRY_OPERATING_SYSTEMS)[number];

export const TELEMETRY_INSTALL_TYPES = ["npm", "docker", "ci"] as const;
export type TelemetryInstallType = (typeof TELEMETRY_INSTALL_TYPES)[number];

export const TELEMETRY_ORIGINS = ["ui", "cli", "mcp"] as const;
export type TelemetryOrigin = (typeof TELEMETRY_ORIGINS)[number];

export const TELEMETRY_PROVIDER_KINDS = [
  "anthropic",
  "openai",
  "google",
  "groq",
  "mistral",
  "deepseek",
  "together",
  "fireworks",
  "perplexity",
  "xai",
  "cohere",
  "openrouter",
  "azure-openai",
  "amazon-bedrock",
  "cursor",
  "github-copilot",
  "cerebras",
  "huggingface",
  "ollama",
  "other",
] as const;
export type TelemetryProviderKind = (typeof TELEMETRY_PROVIDER_KINDS)[number];

export const TELEMETRY_RUN_STATUSES = ["succeeded", "failed", "cancelled"] as const;
export type TelemetryRunStatus = (typeof TELEMETRY_RUN_STATUSES)[number];

export const TELEMETRY_DURATION_BUCKETS = [
  "lt_1s",
  "1s_10s",
  "10s_1m",
  "1m_10m",
  "10m_1h",
  "gte_1h",
] as const;
export type TelemetryDurationBucket = (typeof TELEMETRY_DURATION_BUCKETS)[number];

export const TELEMETRY_STAGE_COUNT_BUCKETS = ["1", "2_5", "6_20", "gte_21"] as const;
export type TelemetryStageCountBucket = (typeof TELEMETRY_STAGE_COUNT_BUCKETS)[number];

export const TELEMETRY_AGENT_STATUSES = ["succeeded", "failed", "cancelled"] as const;
export type TelemetryAgentStatus = (typeof TELEMETRY_AGENT_STATUSES)[number];

export const TELEMETRY_EVAL_STATUSES = ["completed", "failed", "cancelled", "budget_stopped"] as const;
export type TelemetryEvalStatus = (typeof TELEMETRY_EVAL_STATUSES)[number];

export const TELEMETRY_FEATURES = [
  "hitl_gate",
  "channel",
  "browser",
  "mcp",
  "function",
  "artifact",
] as const;
export type TelemetryFeature = (typeof TELEMETRY_FEATURES)[number];

const AGENT_ERROR_CODES = [
  "agent.invalid",
  "agent.not_found",
  "agent.exists",
  "agent.archived",
  "agent.disabled",
  "agent.conflict",
  "agent.revision_not_found",
  "agent.session_not_found",
  "agent.session_busy",
  "agent.session_eval_readonly",
  "agent.ui_function_not_granted",
  "agent.ui_action_unknown",
  "agent.ui_args_invalid",
  "agent.ui_artifact_not_found",
  "agent.tool_not_granted",
  "agent.approval_not_required",
  "agent.approval_not_pending",
  "agent.approval_expired",
  "agent.approval_forbidden",
  "agent.unbound",
  "agent.sender_not_allowed",
  "agent.channel_open_with_tools",
  "agent.outbound_unknown",
  "agent.trace_metadata_body",
  "agent.guardrail_blocked",
  "agent.delegate_not_allowed",
  "agent.delegate_depth_exceeded",
  "agent.sandbox_unavailable",
  "agent.limit_reached",
  "agent.model_timeout",
  "agent.backend_unavailable",
  "agent.model_not_found",
  "agent.approval_denied",
  "agent.stale_stageflow_tools",
  "agent.insufficient_scope",
] as const satisfies readonly AgentErrorCode[];

const CHANNEL_ERROR_CODES = [
  "CHANNEL_INVALID_INPUT",
  "CHANNEL_NOT_FOUND",
  "CHANNEL_DISABLED",
  "CHANNEL_PROVIDER_UNSUPPORTED",
  "CHANNEL_SECRET_UNAVAILABLE",
  "CHANNEL_RESOURCE_LIMIT",
  "CHANNEL_STORAGE_FAILED",
  "CHANNEL_UNAUTHORIZED",
  "CHANNEL_AUTH_FAILED",
  "CHANNEL_CONNECTION_FAILED",
  "CHANNEL_TIMEOUT",
  "CHANNEL_RATE_LIMIT",
  "CHANNEL_WINDOW_CLOSED",
  "CHANNEL_TARGET_INVALID",
  "CHANNEL_RECIPIENT_REJECTED",
  "CHANNEL_SEND_OUTCOME_UNKNOWN",
  "CHANNEL_OPERATION_CONFLICT",
] as const satisfies readonly ChannelErrorCode[];

const FUNCTION_ERROR_CODES = [
  "function.invalid",
  "function.not_found",
  "function.exists",
  "function.conflict",
  "function.kind_immutable",
  "function.id_immutable",
  "function.in_use",
  "function.catalog_unreadable",
  "function.revision_not_found",
] as const satisfies readonly FunctionErrorCode[];

const GIT_ERROR_CODES = [
  "auth_failed",
  "ref_not_found",
  "repo_not_found",
  "network",
  "disk_full",
  "git_missing",
  "timeout",
  "unknown",
] as const satisfies readonly GitErrorCode[];

type AssertNever<T extends never> = T;
type _agentCodes = AssertNever<Exclude<AgentErrorCode, (typeof AGENT_ERROR_CODES)[number]>>;
type _channelCodes = AssertNever<Exclude<ChannelErrorCode, (typeof CHANNEL_ERROR_CODES)[number]>>;
type _functionCodes = AssertNever<Exclude<FunctionErrorCode, (typeof FUNCTION_ERROR_CODES)[number]>>;
type _gitCodes = AssertNever<Exclude<GitErrorCode, (typeof GIT_ERROR_CODES)[number]>>;

export type CoarseErrorCode =
  | (typeof NETWORK_ERROR_CODES)[number]
  | (typeof EVAL_ERROR_CODES)[number]
  | (typeof HOSTED_ERROR_CODES)[number]
  | (typeof MEMORY_ERROR_CODES)[number]
  | (typeof AGENT_ERROR_CODES)[number]
  | (typeof CHANNEL_ERROR_CODES)[number]
  | (typeof FUNCTION_ERROR_CODES)[number]
  | (typeof GIT_ERROR_CODES)[number];

export const COARSE_ERROR_CODES: readonly CoarseErrorCode[] = [
  ...new Set<CoarseErrorCode>([
    ...NETWORK_ERROR_CODES,
    ...EVAL_ERROR_CODES,
    ...HOSTED_ERROR_CODES,
    ...MEMORY_ERROR_CODES,
    ...AGENT_ERROR_CODES,
    ...CHANNEL_ERROR_CODES,
    ...FUNCTION_ERROR_CODES,
    ...GIT_ERROR_CODES,
  ]),
];

const COARSE_ERROR_CODE_SET: ReadonlySet<string> = new Set(COARSE_ERROR_CODES);

type PropertySpec =
  | { readonly type: "number"; readonly description: string; readonly optional?: boolean }
  | { readonly type: "boolean"; readonly description: string; readonly optional?: boolean }
  | {
      readonly type: "enum";
      readonly values: readonly string[];
      readonly description: string;
      readonly optional?: boolean;
    }
  | {
      readonly type: "duration_bucket";
      readonly values: readonly string[];
      readonly description: string;
      readonly optional?: boolean;
    };

export const TELEMETRY_REGISTRY = {
  host_started: {
    description: "The Host process started.",
    properties: {
      version_major: {
        type: "number",
        description: "Stageflow major version.",
      },
      version_minor: {
        type: "number",
        description: "Stageflow minor version.",
      },
      version_patch: {
        type: "number",
        description: "Stageflow patch version.",
      },
      os: {
        type: "enum",
        values: TELEMETRY_OPERATING_SYSTEMS,
        description: "Operating system the Host is running on.",
      },
      install_type: {
        type: "enum",
        values: TELEMETRY_INSTALL_TYPES,
        description: "How this Host was installed: npm, Docker, or CI.",
      },
      node_major: {
        type: "number",
        description: "Node.js major version.",
      },
    },
  },
  provider_connected: {
    description: "A model provider was connected.",
    properties: {
      provider_kind: {
        type: "enum",
        values: TELEMETRY_PROVIDER_KINDS,
        description: "Provider kind. Model ids and account details are never included.",
      },
    },
  },
  run_finished: {
    description: "A pipeline run finished.",
    properties: {
      status: {
        type: "enum",
        values: TELEMETRY_RUN_STATUSES,
        description: "How the run ended.",
      },
      duration_bucket: {
        type: "duration_bucket",
        values: TELEMETRY_DURATION_BUCKETS,
        description: "How long the run took, in a coarse bucket.",
      },
      stage_count_bucket: {
        type: "enum",
        values: TELEMETRY_STAGE_COUNT_BUCKETS,
        description: "How many stages the run had, in a coarse bucket.",
      },
      origin: {
        type: "enum",
        values: TELEMETRY_ORIGINS,
        description: "Where the run was started: the console, the CLI, or MCP.",
      },
      error_code: {
        type: "enum",
        values: COARSE_ERROR_CODES,
        description: "Coarse public error code when the run failed.",
        optional: true,
      },
    },
  },
  agent_turn_finished: {
    description:
      "A project agent turn finished. Eval sessions are not included, and neither are the operator agent or the Guide.",
    properties: {
      status: {
        type: "enum",
        values: TELEMETRY_AGENT_STATUSES,
        description: "How the turn ended.",
      },
      error_code: {
        type: "enum",
        values: COARSE_ERROR_CODES,
        description: "Coarse public error code when the turn failed.",
        optional: true,
      },
    },
  },
  eval_run_finished: {
    description: "An eval run finished.",
    properties: {
      status: {
        type: "enum",
        values: TELEMETRY_EVAL_STATUSES,
        description: "How the eval run ended.",
      },
      error_code: {
        type: "enum",
        values: COARSE_ERROR_CODES,
        description: "Coarse public error code when the eval run failed.",
        optional: true,
      },
    },
  },
  feature_used: {
    description: "A product feature was used.",
    properties: {
      feature: {
        type: "enum",
        values: TELEMETRY_FEATURES,
        description: "Which feature was used.",
      },
    },
  },
  heartbeat: {
    description: "A daily signal that this install is active.",
    properties: {},
  },
} as const satisfies Record<TelemetryEventName, { description: string; properties: Record<string, PropertySpec> }>;

type Registry = typeof TELEMETRY_REGISTRY;
type PropsOf<E extends TelemetryEventName> = Registry[E]["properties"];
type ValueOf<P> = P extends { readonly type: "number" }
  ? number
  : P extends { readonly type: "boolean" }
    ? boolean
    : P extends { readonly values: readonly (infer V)[] }
      ? V
      : never;
type RequiredKeys<P> = {
  [K in keyof P]: P[K] extends { readonly optional: true } ? never : K
}[keyof P];
type OptionalKeys<P> = {
  [K in keyof P]: P[K] extends { readonly optional: true } ? K : never
}[keyof P];

export type TelemetryEventProperties = {
  [E in TelemetryEventName]: {
    [K in RequiredKeys<PropsOf<E>>]: ValueOf<PropsOf<E>[K]>;
  } & {
    [K in OptionalKeys<PropsOf<E>>]?: ValueOf<PropsOf<E>[K]>;
  };
};

export type TelemetryPropertyValue = string | number | boolean;

export type TelemetryRegistryPropertyListing = {
  name: string;
  type: "number" | "boolean" | "enum" | "duration_bucket";
  description: string;
  optional: boolean;
  values?: string[];
};

export type TelemetryRegistryEventListing = {
  name: TelemetryEventName;
  description: string;
  properties: TelemetryRegistryPropertyListing[];
};

export function telemetryRegistryListing(): TelemetryRegistryEventListing[] {
  return TELEMETRY_EVENT_NAMES.map((name) => {
    const event = TELEMETRY_REGISTRY[name];
    return {
      name,
      description: event.description,
      properties: Object.entries(event.properties).map(([propertyName, property]) => {
        const listed: TelemetryRegistryPropertyListing = {
          name: propertyName,
          type: property.type,
          description: property.description,
          optional: "optional" in property && property.optional === true,
        };
        if ("values" in property) {
          listed.values = [...new Set<string>(property.values)];
        }
        return listed;
      }),
    };
  });
}

export function durationBucket(durationMs: number): TelemetryDurationBucket {
  if (!Number.isFinite(durationMs) || durationMs < 1_000) return "lt_1s";
  if (durationMs < 10_000) return "1s_10s";
  if (durationMs < 60_000) return "10s_1m";
  if (durationMs < 600_000) return "1m_10m";
  if (durationMs < 3_600_000) return "10m_1h";
  return "gte_1h";
}

export function stageCountBucket(count: number): TelemetryStageCountBucket {
  if (!Number.isFinite(count) || count <= 1) return "1";
  if (count <= 5) return "2_5";
  if (count <= 20) return "6_20";
  return "gte_21";
}

export function providerKind(providerId: string): TelemetryProviderKind {
  const known = TELEMETRY_PROVIDER_KINDS as readonly string[];
  return known.includes(providerId) ? (providerId as TelemetryProviderKind) : "other";
}

export function isCoarseErrorCode(value: string): value is CoarseErrorCode {
  return COARSE_ERROR_CODE_SET.has(value);
}

export type TelemetryValidationResult =
  | { ok: true; name: TelemetryEventName; properties: Record<string, TelemetryPropertyValue> }
  | { ok: false; reason: "unlisted_event" | "invalid_properties" | "unlisted_property" | "missing_property" | "invalid_value" };

function isEventName(name: string): name is TelemetryEventName {
  return (TELEMETRY_EVENT_NAMES as readonly string[]).includes(name);
}

function isAllowedValue(property: PropertySpec, value: unknown): value is TelemetryPropertyValue {
  if (property.type === "number") {
    return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER;
  }
  if (property.type === "boolean") return typeof value === "boolean";
  return typeof value === "string" && (property.values as readonly string[]).includes(value);
}

export function validateTelemetryEvent(name: string, properties: unknown): TelemetryValidationResult {
  if (!isEventName(name)) return { ok: false, reason: "unlisted_event" };
  if (properties === null || typeof properties !== "object" || Array.isArray(properties)) {
    return { ok: false, reason: "invalid_properties" };
  }
  const spec = TELEMETRY_REGISTRY[name].properties as Record<string, PropertySpec>;
  const record = properties as Record<string, unknown>;
  const keys = Object.keys(record);
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(spec, key)) return { ok: false, reason: "unlisted_property" };
  }
  const normalized: Record<string, TelemetryPropertyValue> = {};
  for (const [key, property] of Object.entries(spec)) {
    if (!Object.prototype.hasOwnProperty.call(record, key)) {
      if (property.optional === true) continue;
      return { ok: false, reason: "missing_property" };
    }
    const value = record[key];
    if (!isAllowedValue(property, value)) return { ok: false, reason: "invalid_value" };
    normalized[key] = value;
  }
  return { ok: true, name, properties: normalized };
}

export type TelemetryRelayAllowlist = Array<{
  name: TelemetryEventName;
  properties: Array<{ name: string; type: PropertySpec["type"]; optional: boolean; values?: string[] }>;
}>;

/** What the telemetry relay accepts. Kept equal to the registry by a test. */
export function telemetryRelayAllowlist(): TelemetryRelayAllowlist {
  return telemetryRegistryListing().map((event) => ({
    name: event.name,
    properties: event.properties.map((property) => ({
      name: property.name,
      type: property.type,
      optional: property.optional,
      ...(property.values !== undefined ? { values: property.values } : {}),
    })),
  }));
}
