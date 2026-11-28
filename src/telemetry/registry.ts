export const TELEMETRY_EVENT_NAMES = [
  "host_started",
  "heartbeat",
  "provider_connected",
  "run_finished",
  "agent_turn_finished",
  "eval_run_finished",
  "feature_used",
] as const;

export type TelemetryEventName = (typeof TELEMETRY_EVENT_NAMES)[number];

export const TELEMETRY_OS = ["darwin", "linux", "win32", "other"] as const;
export type TelemetryOs = (typeof TELEMETRY_OS)[number];

export const TELEMETRY_INSTALL_TYPES = ["npm", "docker", "ci", "source", "other"] as const;
export type TelemetryInstallType = (typeof TELEMETRY_INSTALL_TYPES)[number];

export const TELEMETRY_PROVIDER_KINDS = [
  "amazon-bedrock",
  "ant-ling",
  "anthropic",
  "azure-openai-responses",
  "baseten",
  "cerebras",
  "cloudflare-ai-gateway",
  "cloudflare-workers-ai",
  "cursor",
  "deepseek",
  "fireworks",
  "github-copilot",
  "google",
  "google-vertex",
  "groq",
  "huggingface",
  "kimi-coding",
  "meta",
  "minimax",
  "minimax-cn",
  "mistral",
  "moonshotai",
  "moonshotai-cn",
  "nvidia",
  "openai",
  "openai-codex",
  "opencode",
  "opencode-go",
  "openrouter",
  "other",
  "qwen-token-plan",
  "qwen-token-plan-cn",
  "qwen-token-plan-individual",
  "radius",
  "together",
  "typesafe",
  "vercel-ai-gateway",
  "xai",
  "xiaomi",
  "xiaomi-token-plan-ams",
  "xiaomi-token-plan-cn",
  "xiaomi-token-plan-sgp",
  "zai",
  "zai-coding-cn",
] as const;

export type TelemetryProviderKind = (typeof TELEMETRY_PROVIDER_KINDS)[number];

export const DURATION_BUCKETS = ["lt_10s", "10s_1m", "1m_5m", "5m_30m", "gt_30m"] as const;
export type DurationBucket = (typeof DURATION_BUCKETS)[number];

export const STAGE_COUNT_BUCKETS = ["1", "2_3", "4_10", "gt_10"] as const;
export type StageCountBucket = (typeof STAGE_COUNT_BUCKETS)[number];

export const RUN_FINISHED_STATUSES = ["succeeded", "failed", "cancelled", "other"] as const;
export type RunFinishedStatus = (typeof RUN_FINISHED_STATUSES)[number];

export const RUN_ORIGINS = ["ui", "cli", "mcp", "other"] as const;
export type RunOrigin = (typeof RUN_ORIGINS)[number];

export const AGENT_TURN_STATUSES = ["ok", "error", "cancelled"] as const;
export type AgentTurnStatus = (typeof AGENT_TURN_STATUSES)[number];

export const EVAL_FINISHED_STATUSES = ["succeeded", "failed", "cancelled"] as const;
export type EvalFinishedStatus = (typeof EVAL_FINISHED_STATUSES)[number];

export const FEATURE_USED = ["hitl_gate", "channel", "browser", "mcp", "function", "artifact"] as const;
export type FeatureUsed = (typeof FEATURE_USED)[number];

const SEMVER = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const ERROR_CODE = /^[A-Za-z0-9_.-]{1,64}$/;
const SECRET_VALUE =
  /sk-[A-Za-z0-9_-]{8,}|gh[pours]_[A-Za-z0-9_]{10,}|github_pat_[A-Za-z0-9_]{10,}|Bearer\s+\S+|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}|AKIA[0-9A-Z]{16}|api[_-]?key|secret|password/i;

export type TelemetryPrimitive = string | number | boolean;

export type TelemetryEventProperties = {
  host_started: {
    app_version: string;
    os: TelemetryOs;
    install_type: TelemetryInstallType;
    node_major: number;
  };
  heartbeat: {
    app_version: string;
    os: TelemetryOs;
    install_type: TelemetryInstallType;
    node_major: number;
  };
  provider_connected: {
    provider_kind: TelemetryProviderKind;
  };
  run_finished: {
    status: RunFinishedStatus;
    duration_bucket: DurationBucket;
    stage_count_bucket: StageCountBucket;
    origin: RunOrigin;
    error_code?: string;
  };
  agent_turn_finished: {
    status: AgentTurnStatus;
    error_code?: string;
  };
  eval_run_finished: {
    status: EvalFinishedStatus;
    error_code?: string;
  };
  feature_used: {
    feature: FeatureUsed;
  };
};

type EnumProp = {
  kind: "enum";
  description: string;
  values: readonly string[];
  optional?: boolean;
};

type IntegerProp = {
  kind: "integer";
  description: string;
  minimum: number;
  maximum: number;
  optional?: boolean;
};

type PatternProp = {
  kind: "pattern";
  description: string;
  pattern: RegExp;
  maxLength: number;
  optional?: boolean;
};

type BooleanProp = {
  kind: "boolean";
  description: string;
  optional?: boolean;
};

type PropSpec = EnumProp | IntegerProp | PatternProp | BooleanProp;

type EventSpec = {
  description: string;
  properties: Record<string, PropSpec>;
};

function defineRegistry<R extends Record<TelemetryEventName, EventSpec>>(registry: R): R {
  return registry;
}

const hostProperties: Record<keyof TelemetryEventProperties["host_started"], PropSpec> = {
  app_version: {
    kind: "pattern",
    description: "Stageflow version",
    pattern: SEMVER,
    maxLength: 32,
  },
  os: {
    kind: "enum",
    description: "Operating system",
    values: TELEMETRY_OS,
  },
  install_type: {
    kind: "enum",
    description: "How this Host was installed",
    values: TELEMETRY_INSTALL_TYPES,
  },
  node_major: {
    kind: "integer",
    description: "Major Node.js version",
    minimum: 0,
    maximum: 99,
  },
};

const errorCode: PatternProp = {
  kind: "pattern",
  description: "Stable error code",
  pattern: ERROR_CODE,
  maxLength: 64,
  optional: true,
};

export const TELEMETRY_REGISTRY = defineRegistry({
  host_started: {
    description: "The Host process started",
    properties: hostProperties,
  },
  heartbeat: {
    description: "The Host is still running",
    properties: hostProperties,
  },
  provider_connected: {
    description: "A model provider was connected",
    properties: {
      provider_kind: {
        kind: "enum",
        description: "Provider that was connected",
        values: TELEMETRY_PROVIDER_KINDS,
      },
    },
  },
  run_finished: {
    description: "A pipeline run finished",
    properties: {
      status: {
        kind: "enum",
        description: "How the run ended",
        values: RUN_FINISHED_STATUSES,
      },
      duration_bucket: {
        kind: "enum",
        description: "How long the run took",
        values: DURATION_BUCKETS,
      },
      stage_count_bucket: {
        kind: "enum",
        description: "How many stages the run included",
        values: STAGE_COUNT_BUCKETS,
      },
      origin: {
        kind: "enum",
        description: "Where the run was started",
        values: RUN_ORIGINS,
      },
      error_code: errorCode,
    },
  },
  agent_turn_finished: {
    description: "An agent turn finished",
    properties: {
      status: {
        kind: "enum",
        description: "How the turn ended",
        values: AGENT_TURN_STATUSES,
      },
      error_code: errorCode,
    },
  },
  eval_run_finished: {
    description: "An eval run finished",
    properties: {
      status: {
        kind: "enum",
        description: "How the eval run ended",
        values: EVAL_FINISHED_STATUSES,
      },
      error_code: errorCode,
    },
  },
  feature_used: {
    description: "An operator used a product feature",
    properties: {
      feature: {
        kind: "enum",
        description: "Feature that was used",
        values: FEATURE_USED,
      },
    },
  },
});

type PropertyKeysMatch = {
  [N in TelemetryEventName]: keyof TelemetryEventProperties[N] extends keyof (typeof TELEMETRY_REGISTRY)[N]["properties"]
    ? keyof (typeof TELEMETRY_REGISTRY)[N]["properties"] extends keyof TelemetryEventProperties[N]
      ? true
      : never
    : never;
};

const propertyKeysMatch: PropertyKeysMatch = {
  host_started: true,
  heartbeat: true,
  provider_connected: true,
  run_finished: true,
  agent_turn_finished: true,
  eval_run_finished: true,
  feature_used: true,
};

void propertyKeysMatch;

export type TelemetryPropertyListing = {
  key: string;
  type: PropSpec["kind"];
  description: string;
  required: boolean;
  values?: string[];
  pattern?: string;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
};

export type TelemetryRegistryListing = {
  events: Array<{
    name: TelemetryEventName;
    description: string;
    properties: TelemetryPropertyListing[];
  }>;
};

export type TelemetryValidation =
  | { ok: true; event: TelemetryEventName; properties: Record<string, TelemetryPrimitive> }
  | { ok: false; error: string };

export function durationBucket(durationMs: number): DurationBucket {
  const ms = Number.isFinite(durationMs) ? durationMs : 0;
  if (ms < 10_000) return "lt_10s";
  if (ms < 60_000) return "10s_1m";
  if (ms < 300_000) return "1m_5m";
  if (ms < 1_800_000) return "5m_30m";
  return "gt_30m";
}

export function stageCountBucket(stageCount: number): StageCountBucket {
  const count = Number.isFinite(stageCount) ? Math.floor(stageCount) : 1;
  if (count <= 1) return "1";
  if (count <= 3) return "2_3";
  if (count <= 10) return "4_10";
  return "gt_10";
}

export function telemetryRunStatus(status: string): RunFinishedStatus {
  if (status === "succeeded" || status === "failed" || status === "cancelled") return status;
  return "other";
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function rejectedContent(value: string): boolean {
  if (value.includes("/") || value.includes("\\")) return true;
  return SECRET_VALUE.test(value);
}

function checkProperty(
  eventName: string,
  key: string,
  value: unknown,
  spec: PropSpec,
): { ok: true; value: TelemetryPrimitive } | { ok: false; error: string } {
  if (spec.kind === "enum") {
    if (typeof value !== "string" || !spec.values.includes(value)) {
      return {
        ok: false,
        error: `Property ${key} on ${eventName} must be one of ${spec.values.join("|")}`,
      };
    }
    return { ok: true, value };
  }
  if (spec.kind === "integer") {
    if (typeof value !== "number" || !Number.isInteger(value) || value < spec.minimum || value > spec.maximum) {
      return {
        ok: false,
        error: `Property ${key} on ${eventName} must be an integer from ${spec.minimum} to ${spec.maximum}`,
      };
    }
    return { ok: true, value };
  }
  if (spec.kind === "boolean") {
    if (typeof value !== "boolean") {
      return { ok: false, error: `Property ${key} on ${eventName} must be a boolean` };
    }
    return { ok: true, value };
  }
  if (typeof value !== "string") {
    return { ok: false, error: `Property ${key} on ${eventName} must be a string` };
  }
  if (value.length > spec.maxLength || !spec.pattern.test(value) || rejectedContent(value)) {
    return { ok: false, error: `Property ${key} on ${eventName} is not an allowed telemetry value` };
  }
  return { ok: true, value };
}

export function validate(eventName: string, properties: unknown): TelemetryValidation {
  if (!Object.prototype.hasOwnProperty.call(TELEMETRY_REGISTRY, eventName)) {
    return { ok: false, error: `Unknown telemetry event: ${eventName}` };
  }
  const name = eventName as TelemetryEventName;
  if (!isPlainObject(properties)) {
    return { ok: false, error: `Properties for ${eventName} must be an object` };
  }
  const spec = TELEMETRY_REGISTRY[name];
  const props = spec.properties as Record<string, PropSpec>;
  const cleaned: Record<string, TelemetryPrimitive> = {};
  for (const key of Object.keys(properties)) {
    const prop = props[key];
    if (prop === undefined) {
      return { ok: false, error: `Unknown property ${key} on ${eventName}` };
    }
    const checked = checkProperty(eventName, key, properties[key], prop);
    if (!checked.ok) return checked;
    cleaned[key] = checked.value;
  }
  for (const [key, prop] of Object.entries(props)) {
    if (prop.optional) continue;
    if (!Object.prototype.hasOwnProperty.call(cleaned, key)) {
      return { ok: false, error: `Missing property ${key} on ${eventName}` };
    }
  }
  return { ok: true, event: name, properties: cleaned };
}

function listProperty(key: string, spec: PropSpec): TelemetryPropertyListing {
  const listing: TelemetryPropertyListing = {
    key,
    type: spec.kind,
    description: spec.description,
    required: spec.optional !== true,
  };
  if (spec.kind === "enum") listing.values = [...spec.values];
  if (spec.kind === "pattern") {
    listing.pattern = spec.pattern.source;
    listing.maxLength = spec.maxLength;
  }
  if (spec.kind === "integer") {
    listing.minimum = spec.minimum;
    listing.maximum = spec.maximum;
  }
  return listing;
}

export function describeRegistry(): TelemetryRegistryListing {
  return {
    events: TELEMETRY_EVENT_NAMES.map((name) => {
      const spec = TELEMETRY_REGISTRY[name];
      return {
        name,
        description: spec.description,
        properties: Object.entries(spec.properties).map(([key, prop]) => listProperty(key, prop)),
      };
    }),
  };
}
