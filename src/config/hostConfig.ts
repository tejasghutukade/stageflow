import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { globalStageflowHome } from "../project/globalHome.js";
import { validateProfileName, validateProfileScope } from "../browser/profileStore.js";
import { readSecretFromEnvOrFile } from "./secretFromEnvOrFile.js";
import { defineErrorTag } from "../effect/errorTag.js";
import { parseDisabledCapabilities, type HostCapabilityId } from "../server/hostCapabilities.js";
import {
  OPENROUTER_MAX_TOKENS_ENV,
  parseOpenRouterMaxTokens,
} from "../agent/openRouterOutputCap.js";
import { parseStageStallSeconds, STAGEFLOW_STAGE_STALL_SECONDS } from "../agent/stallWatchdog.js";
import { parseStageHeartbeatSeconds, STAGEFLOW_STAGE_HEARTBEAT_SECONDS } from "../runtime/stageHeartbeat.js";

export class HostConfigError extends Error {
  declare readonly _tag: "HostConfigError";
  readonly code: "config_unknown_key" | "config_invalid";
  readonly key?: string;

  constructor(
    message: string,
    code: "config_unknown_key" | "config_invalid",
    key?: string,
  ) {
    super(message);
    this.name = "HostConfigError";
    this.code = code;
    this.key = key;
  }
}

defineErrorTag(HostConfigError, "HostConfigError");

/** Env keys that are known STAGEFLOW_* (or dynamic families) so unknown-key check accepts them. */
export const KNOWN_STAGEFLOW_ENV_KEYS = new Set<string>([
  "STAGEFLOW_HOME",
  "STAGEFLOW_CREDENTIAL_HOME",
  "STAGEFLOW_CONNECTIONS_FILE",
  "STAGEFLOW_BIND",
  "STAGEFLOW_SANDBOX_PORT",
  "STAGEFLOW_CONSOLE_PORTS",
  "STAGEFLOW_SANDBOX_DISABLED",
  "STAGEFLOW_SANDBOX_PUBLIC_ORIGIN",
  "STAGEFLOW_ARTIFACT_ALLOW_EVAL_LIBS",
  "STAGEFLOW_ALLOW_UNAUTHENTICATED_BIND",
  "STAGEFLOW_ALLOWED_HOSTS",
  "STAGEFLOW_CONTROL_TOKEN",
  "STAGEFLOW_CONTROL_TOKEN_FILE",
  "STAGEFLOW_REQUIRE_CONTROL_TOKEN",
  "STAGEFLOW_READ_TOKEN",
  "STAGEFLOW_READ_TOKEN_FILE",
  "STAGEFLOW_ALLOW_UNKNOWN_CONFIG",
  "STAGEFLOW_EVALS_KEEP_WORKDIR",
  "STAGEFLOW_EVALS_SMOKE",
  "STAGEFLOW_ENGINE_SHADOW",
  "SF_ENGINE",
  "STAGEFLOW_SHOW_INTERNAL_AGENTS",
  "STAGEFLOW_MAX_CONCURRENT_RUNS",
  "STAGEFLOW_MAX_CONCURRENT_RUNS_PER_PROJECT",
  "STAGEFLOW_MAX_QUEUED",
  "STAGEFLOW_REQUIRE_PROVIDERS",
  "STAGEFLOW_DISABLED_CAPABILITIES",
  "STAGEFLOW_A2A_CONFIG",
  "STAGEFLOW_PUBLIC_URL",
  "STAGEFLOW_MCP_RETURN_ADDRESS",
  "STAGEFLOW_MCP_CLIENT_METADATA_URL",
  "STAGEFLOW_PUBLIC_CHAT_URL",
  "STAGEFLOW_PLATFORM_URL",
  "STAGEFLOW_PLATFORM_TOKEN",
  "STAGEFLOW_ACTIVITY_TEXT_LIMIT",
  "STAGEFLOW_ACTIVITY_VERBOSE",
  "STAGEFLOW_CURSOR_EXTENSION",
  "STAGEFLOW_AGENT_AUTH_PATH",
  "STAGEFLOW_NO_OPEN",
  "STAGEFLOW_OPERATOR_CWD",
  "STAGEFLOW_OPERATOR_AGENT_DIR",
  "STAGEFLOW_LEGACY_YAML",
  "STAGEFLOW_LOG_FORMAT",
  "STAGEFLOW_LOG_LEVEL",
  "STAGEFLOW_LOG_MAX_LINE_BYTES",
  "STAGEFLOW_MCP_STATELESS",
  "STAGEFLOW_DISK_WARN_BYTES",
  "STAGEFLOW_ENSURE_PROJECT_ROOTS",
  "STAGEFLOW_MIN_FREE_DISK_BYTES",
  "STAGEFLOW_BARE_CACHE_TTL_MS",
  "STAGEFLOW_SLIM_ARTIFACT_MAX_BYTES",
  "STAGEFLOW_ARTIFACT_VERSIONS_KEEP",
  "STAGEFLOW_FUNCTION_HISTORY_DAYS",
  "STAGEFLOW_FUNCTION_HISTORY_MAX_ROWS",
  "STAGEFLOW_SQLITE_BUSY_TIMEOUT_MS",
  "STAGEFLOW_SQLITE_SYNCHRONOUS",
  "STAGEFLOW_SQLITE_WAL_AUTOCHECKPOINT",
  "STAGEFLOW_ALLOW_NETWORK_STORE",
  "STAGEFLOW_RUN_BRANCH_TEMPLATE",
  "STAGEFLOW_GIT_AUTHOR_NAME",
  "STAGEFLOW_GIT_AUTHOR_EMAIL",
  "STAGEFLOW_GIT_COMMITTER_NAME",
  "STAGEFLOW_GIT_COMMITTER_EMAIL",
  "STAGEFLOW_AUTO_RESUME_INTERRUPTED",
  "STAGEFLOW_MAX_AUTO_RESUMES",
  "STAGEFLOW_RETRY_ROOT_WAIT_TIMEOUT_MS",
  "STAGEFLOW_MAX_ACTIVE_STAGES_PER_RUN",
  "STAGEFLOW_MAX_ACTIVE_STAGE_PROCESSES",
  "STAGEFLOW_STAGE_EXECUTION",
  "STAGEFLOW_STAGE_CONTAINER_IMAGE",
  "STAGEFLOW_STAGE_CONTAINER_DOCKER_BIN",
  "STAGEFLOW_STAGE_READONLY_DIR",
  "STAGEFLOW_STAGE_ENV_ALLOW",
  "STAGEFLOW_MCP_CALL_LIMIT",
  "STAGEFLOW_STAGE_ENV_PASSTHROUGH",
  "STAGEFLOW_GC_INTERVAL_MS",
  "STAGEFLOW_MAX_CONNECTIONS",
  "STAGEFLOW_REQUEST_TIMEOUT_MS",
  "STAGEFLOW_AUTOSTART_TIMEOUT_MS",
  "STAGEFLOW_NO_AUTOSTART",
  "STAGEFLOW_NO_STARTERS",
  "STAGEFLOW_SERVICE_PORT",
  "STAGEFLOW_SHUTDOWN_GRACE_MS",
  "STAGEFLOW_TOOLCHAIN_MANIFEST",
  "STAGEFLOW_SECRET_REGISTRY",
  "STAGEFLOW_BUILD_SHA",
  "STAGEFLOW_IMAGE_DIGEST",
  "STAGEFLOW_IN_DOCKER",
  "STAGEFLOW_INSTALL_METHOD",
  "STAGEFLOW_UPDATE_CHECK",
  "STAGEFLOW_UPDATE_DRAIN_MS",
  "STAGEFLOW_UPDATE_PROGRESS_FILE",
  "STAGEFLOW_NPM_REGISTRY",
  "STAGEFLOW_TRIGGER_TICK_INTERVAL_MS",
  "STAGEFLOW_AGENT_SCHEDULE_TICK_INTERVAL_MS",
  "STAGEFLOW_AGENT_SESSION_IDLE_MINUTES",
  "STAGEFLOW_AGENT_STALL_SECONDS",
  "STAGEFLOW_STAGE_STALL_SECONDS",
  "STAGEFLOW_STAGE_HEARTBEAT_SECONDS",
  "STAGEFLOW_AGENT_CHANNEL_LISTENERS",
  "STAGEFLOW_AGENTS_ALLOW_CURSOR_NATIVE_TOOLS",
  "STAGEFLOW_PUBLIC_CHAT_ORIGINS",
  "STAGEFLOW_WEB_CHAT_GENERATED_SLUGS",
  "STAGEFLOW_WORKSPACE_ID",
  "STAGEFLOW_IDENTITY_ALLOW_LOOPBACK",
  "STAGEFLOW_MCP_ENV_ALLOW",
  "STAGEFLOW_GITHUB_POLL_INTERVAL_MS",
  "STAGEFLOW_CHECKOUT",
  "STAGEFLOW_RUN_WORKSPACE",
  "STAGEFLOW_REPOSITORY",
  "STAGEFLOW_REF",
  "STAGEFLOW_BASE_SHA",
  "STAGEFLOW_RUN_BRANCH",
  "STAGEFLOW_STAGE_ARTIFACTS_DIR",
  "STAGEFLOW_TELEMETRY",
  "STAGEFLOW_TELEMETRY_ENDPOINT",
  "STAGEFLOW_TELEMETRY_KEY",
  "STAGEFLOW_OPENROUTER_MAX_TOKENS",
]);

const KNOWN_ENV_PREFIXES = [
  "STAGEFLOW_PROVIDER_",
  "STAGEFLOW_SLIM_",
  "STAGEFLOW_PURGE_",
  "STAGEFLOW_CONTROL_TOKEN_",
] as const;

const FILE_KEY_TO_FIELD = {
  max_concurrent_runs: "maxConcurrentRuns",
  max_concurrent_runs_per_project: "maxConcurrentRunsPerProject",
  max_queued: "maxQueued",
  require_providers: "requireProviders",
  trust_workspace_config: "trustWorkspaceConfig",
  allow_unknown_config: "allowUnknownConfig",
  require_control_token: "requireControlToken",
  callers: "callers",
  browser: "browser",
} as const;

type FileField = (typeof FILE_KEY_TO_FIELD)[keyof typeof FILE_KEY_TO_FIELD];

/** Per-caller concurrent-active quota from host `callers:` config. */
export type CallerQuotaConfig = {
  maxConcurrent: number;
};

export const DEFAULT_BROWSER_DIALOG_TIMEOUT_SECONDS = 60;

/** `platform`: browsers from the hosting platform (`STAGEFLOW_PLATFORM_URL`), for a Host that runs no browser itself. */
export type BrowserHostKind = "local" | "container" | "attach" | "platform";

/** An existing Chrome the Host attaches to (`browser.attach`); the Host never starts or closes it. */
export type BrowserAttachConfig = {
  /** Debugging address of that Chrome, as given (`http://`, `https://`, `ws://` or `wss://`). */
  cdpUrl: string;
};

export type BrowserContainerConfig = {
  image: string;
  shmSize: string;
  memory: string;
  pidsLimit: number;
};

export const DEFAULT_BROWSER_CONTAINER_IMAGE = "stageflow-browser-sandbox:local";

export type HostConfig = {
  maxConcurrentRuns: number;
  maxConcurrentRunsPerProject: number | undefined;
  maxQueued: number;
  requireProviders: string[];
  /** Capabilities the Host operator switched off (`STAGEFLOW_DISABLED_CAPABILITIES`). */
  disabledCapabilities: HostCapabilityId[];
  trustWorkspaceConfig: string[];
  allowUnknownConfig: boolean;
  requireControlToken: boolean;
  controlToken: string | undefined;
  readToken: string | undefined;
  /** caller_id → quota; empty when unset. */
  callers: Record<string, CallerQuotaConfig>;
  /** Domains no browser stage may use (`browser.blocked_sites` in config.yaml). */
  browserBlockedSites: string[];
  /** Chrome launch arguments (`browser.launch_args`); empty when unset. */
  browserLaunchArgs: string[];
  /** Explicit Chrome path (`browser.executable_path`); undefined when unset. */
  browserExecutablePath: string | undefined;
  /** Seconds an unanswered live view page dialog waits before the Host dismisses it (`browser.dialog_timeout_seconds`). */
  browserDialogTimeoutSeconds: number;
  /** Where shared profile browsers run (`browser.host`): this machine, or one container per run. */
  browserHost: BrowserHostKind;
  /** Per-owner adapter override (`browser.owner_hosts`, owner scope to host); scopes absent here use `browserHost`. */
  browserOwnerHosts: Record<string, BrowserHostKind>;
  /** Attach host settings (`browser.attach`); undefined when unset. */
  browserAttach: BrowserAttachConfig | undefined;
  /** Where human login stages run (`browser.login_host`); undefined keeps them in the same browser as other stages. */
  browserLoginHost: "attach" | undefined;
  /** Profiles pinned to the attached browser for every stage (`browser.profile_hosts`, profile name to `attach`). */
  browserProfileHosts: Record<string, "attach">;
  /** Container host settings (`browser.container`); defaults apply when unset. */
  browserContainer: BrowserContainerConfig;
  /** Absolute path of config.yaml when loaded; undefined if absent. */
  configFilePath: string | undefined;
  warnings: string[];
  /** True when maxConcurrentRuns came from override, env, or file (not bare default). */
  maxConcurrentRunsExplicit: boolean;
  /**
   * OpenRouter session output cap (`STAGEFLOW_OPENROUTER_MAX_TOKENS`). Default 32768; `0` disables capping.
   */
  openRouterMaxTokens: number;
};

export type HostConfigOverrides = {
  maxConcurrentRuns?: number;
};

export type HostConfigSecretsEcho = {
  controlToken: "set" | "unset";
  readToken: "set" | "unset";
};

export type HostConfigPublicEcho = {
  maxConcurrentRuns: number;
  maxConcurrentRunsPerProject: number | undefined;
  maxQueued: number;
  requireProviders: string[];
  trustWorkspaceConfig: string[];
  allowUnknownConfig: boolean;
  requireControlToken: boolean;
  callers: Record<string, CallerQuotaConfig>;
  secrets: HostConfigSecretsEcho;
};

export function browserHostForOwner(
  config: Pick<HostConfig, "browserHost" | "browserOwnerHosts">,
  scope: string,
): BrowserHostKind {
  return config.browserOwnerHosts[scope] ?? config.browserHost;
}

const DEFAULT_MAX_CONCURRENT = 3;
const DEFAULT_MAX_QUEUED = 32;

export function isKnownStageflowEnvKey(key: string): boolean {
  if (KNOWN_STAGEFLOW_ENV_KEYS.has(key)) return true;
  return KNOWN_ENV_PREFIXES.some((prefix) => key.startsWith(prefix));
}

/** Parse `STAGEFLOW_OPENROUTER_MAX_TOKENS`. Invalid values throw `HostConfigError` (`config_invalid`). */
export function readOpenRouterMaxTokens(env: NodeJS.ProcessEnv): number {
  const raw = env[OPENROUTER_MAX_TOKENS_ENV];
  try {
    return parseOpenRouterMaxTokens(raw);
  } catch {
    throw new HostConfigError(
      `Invalid value for ${OPENROUTER_MAX_TOKENS_ENV}: ${JSON.stringify(raw)}`,
      "config_invalid",
      OPENROUTER_MAX_TOKENS_ENV,
    );
  }
}

function parsePositiveInt(
  raw: string,
  key: string,
  opts?: { allowZero?: boolean },
): number {
  const n = Number.parseInt(raw, 10);
  const min = opts?.allowZero ? 0 : 1;
  if (!Number.isFinite(n) || n < min || String(n) !== raw.trim()) {
    throw new HostConfigError(
      `Invalid value for ${key}: ${JSON.stringify(raw)}`,
      "config_invalid",
      key,
    );
  }
  return n;
}

function parseStringList(raw: string): string[] {
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

export function parseBool(raw: string, key: string): boolean {
  const normalized = raw.trim().toLowerCase();
  if (normalized === "1" || normalized === "true") return true;
  if (normalized === "0" || normalized === "false" || normalized === "") {
    return false;
  }
  throw new HostConfigError(
    `Invalid boolean for ${key}: ${JSON.stringify(raw)}`,
    "config_invalid",
    key,
  );
}

function assertUnknownEnvKeys(
  env: NodeJS.ProcessEnv,
  allowUnknown: boolean,
  warnings: string[],
): void {
  for (const key of Object.keys(env)) {
    if (!key.startsWith("STAGEFLOW_")) continue;
    if (isKnownStageflowEnvKey(key)) continue;
    const message = `Unknown environment variable ${key}`;
    if (allowUnknown) {
      warnings.push(message);
      continue;
    }
    throw new HostConfigError(message, "config_unknown_key", key);
  }
}

function loadFileLayers(
  filePath: string | undefined,
): { values: Partial<Record<FileField, unknown>>; warnings: string[] } {
  const warnings: string[] = [];
  if (filePath === undefined || !existsSync(filePath)) {
    return { values: {}, warnings };
  }
  let raw: unknown;
  try {
    raw = parseYaml(readFileSync(filePath, "utf8"));
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new HostConfigError(
      `Invalid config file ${filePath}: ${detail}`,
      "config_invalid",
    );
  }
  if (raw === null || raw === undefined) {
    return { values: {}, warnings };
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new HostConfigError(
      `config.yaml must be a mapping`,
      "config_invalid",
    );
  }
  const values: Partial<Record<FileField, unknown>> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const field = FILE_KEY_TO_FIELD[key as keyof typeof FILE_KEY_TO_FIELD];
    if (field === undefined) {
      throw new HostConfigError(
        `Unknown config key "${key}" in ${filePath}`,
        "config_unknown_key",
        key,
      );
    }
    values[field] = value;
  }
  return { values, warnings };
}

function coerceFileNumber(value: unknown, key: string): number {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string") {
    return parsePositiveInt(value, key, {
      allowZero: key.includes("queued") || key.includes("per_project"),
    });
  }
  throw new HostConfigError(
    `Invalid value for ${key}`,
    "config_invalid",
    key,
  );
}

function coerceFileStringList(value: unknown, key: string): string[] {
  if (Array.isArray(value) && value.every((v) => typeof v === "string")) {
    return value.map((v) => v.trim()).filter((v) => v.length > 0);
  }
  if (typeof value === "string") return parseStringList(value);
  throw new HostConfigError(
    `Invalid value for ${key}; expected string list`,
    "config_invalid",
    key,
  );
}

function coerceFileBool(value: unknown, key: string): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") return parseBool(value, key);
  throw new HostConfigError(
    `Invalid boolean for ${key}`,
    "config_invalid",
    key,
  );
}

function coerceCallers(
  value: unknown,
  key: string,
): Record<string, CallerQuotaConfig> {
  if (value === null || value === undefined) return {};
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new HostConfigError(
      `Invalid value for ${key}; expected mapping of caller_id → { max_concurrent }`,
      "config_invalid",
      key,
    );
  }
  const out: Record<string, CallerQuotaConfig> = {};
  for (const [rawId, rawEntry] of Object.entries(
    value as Record<string, unknown>,
  )) {
    const callerId = rawId.trim().toLowerCase();
    if (callerId.length === 0) {
      throw new HostConfigError(
        `Invalid empty caller id in ${key}`,
        "config_invalid",
        key,
      );
    }
    if (
      rawEntry === null ||
      typeof rawEntry !== "object" ||
      Array.isArray(rawEntry)
    ) {
      throw new HostConfigError(
        `Invalid value for ${key}.${rawId}; expected { max_concurrent }`,
        "config_invalid",
        key,
      );
    }
    const entry = rawEntry as Record<string, unknown>;
    if (entry.max_concurrent === undefined) {
      throw new HostConfigError(
        `Missing max_concurrent for ${key}.${rawId}`,
        "config_invalid",
        key,
      );
    }
    const n = coerceFileNumber(entry.max_concurrent, `${key}.${rawId}.max_concurrent`);
    if (!Number.isInteger(n) || n < 1) {
      throw new HostConfigError(
        `Invalid max_concurrent for ${key}.${rawId}`,
        "config_invalid",
        key,
      );
    }
    for (const sub of Object.keys(entry)) {
      if (sub !== "max_concurrent") {
        throw new HostConfigError(
          `Unknown key "${sub}" under ${key}.${rawId}`,
          "config_unknown_key",
          sub,
        );
      }
    }
    out[callerId] = { maxConcurrent: n };
  }
  return out;
}

/**
 * Assemble HostConfig once at boot. Precedence: overrides (CLI flags) > env > file > default.
 */
export function loadHostConfig(options?: {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  overrides?: HostConfigOverrides;
  configFilePath?: string | null;
}): HostConfig {
  const env = options?.env ?? process.env;
  const warnings: string[] = [];
  const homeDir = options?.homeDir ?? globalStageflowHome();
  const configFilePath =
    options?.configFilePath === null
      ? undefined
      : (options?.configFilePath ?? path.join(homeDir, "config.yaml"));

  const allowUnknownFromEnv = env.STAGEFLOW_ALLOW_UNKNOWN_CONFIG;
  const allowUnknownConfig =
    allowUnknownFromEnv !== undefined && allowUnknownFromEnv.length > 0
      ? parseBool(allowUnknownFromEnv, "STAGEFLOW_ALLOW_UNKNOWN_CONFIG")
      : false;

  if (allowUnknownConfig) {
    warnings.push(
      "STAGEFLOW_ALLOW_UNKNOWN_CONFIG=1: unknown STAGEFLOW_* keys will warn instead of failing boot",
    );
  }

  assertUnknownEnvKeys(env, allowUnknownConfig, warnings);

  if (env[STAGEFLOW_STAGE_STALL_SECONDS] !== undefined) {
    if (parseStageStallSeconds(env[STAGEFLOW_STAGE_STALL_SECONDS]!) === undefined) {
      throw new HostConfigError(
        `Invalid value for ${STAGEFLOW_STAGE_STALL_SECONDS}: ${JSON.stringify(env[STAGEFLOW_STAGE_STALL_SECONDS])}`,
        "config_invalid",
        STAGEFLOW_STAGE_STALL_SECONDS,
      );
    }
  }

  const heartbeat = env[STAGEFLOW_STAGE_HEARTBEAT_SECONDS];
  if (heartbeat !== undefined && parseStageHeartbeatSeconds(heartbeat) === undefined) {
    throw new HostConfigError(
      `Invalid value for ${STAGEFLOW_STAGE_HEARTBEAT_SECONDS}: ${JSON.stringify(heartbeat)}`,
      "config_invalid",
      STAGEFLOW_STAGE_HEARTBEAT_SECONDS,
    );
  }

  const file = loadFileLayers(
    configFilePath !== undefined && existsSync(configFilePath)
      ? configFilePath
      : undefined,
  );
  warnings.push(...file.warnings);

  let maxConcurrentRuns = DEFAULT_MAX_CONCURRENT;
  let maxConcurrentRunsExplicit = false;
  if (file.values.maxConcurrentRuns !== undefined) {
    const n = coerceFileNumber(
      file.values.maxConcurrentRuns,
      "max_concurrent_runs",
    );
    if (!Number.isInteger(n) || n < 1) {
      throw new HostConfigError(
        `Invalid value for max_concurrent_runs`,
        "config_invalid",
        "max_concurrent_runs",
      );
    }
    maxConcurrentRuns = n;
    maxConcurrentRunsExplicit = true;
  }
  if (env.STAGEFLOW_MAX_CONCURRENT_RUNS !== undefined) {
    maxConcurrentRuns = parsePositiveInt(
      env.STAGEFLOW_MAX_CONCURRENT_RUNS,
      "STAGEFLOW_MAX_CONCURRENT_RUNS",
    );
    maxConcurrentRunsExplicit = true;
  }
  if (options?.overrides?.maxConcurrentRuns !== undefined) {
    maxConcurrentRuns = options.overrides.maxConcurrentRuns;
    maxConcurrentRunsExplicit = true;
  }

  let maxConcurrentRunsPerProject: number | undefined;
  if (file.values.maxConcurrentRunsPerProject !== undefined) {
    const n = coerceFileNumber(
      file.values.maxConcurrentRunsPerProject,
      "max_concurrent_runs_per_project",
    );
    if (!Number.isInteger(n) || n < 1) {
      throw new HostConfigError(
        `Invalid value for max_concurrent_runs_per_project`,
        "config_invalid",
        "max_concurrent_runs_per_project",
      );
    }
    maxConcurrentRunsPerProject = n;
  }
  if (env.STAGEFLOW_MAX_CONCURRENT_RUNS_PER_PROJECT !== undefined) {
    maxConcurrentRunsPerProject = parsePositiveInt(
      env.STAGEFLOW_MAX_CONCURRENT_RUNS_PER_PROJECT,
      "STAGEFLOW_MAX_CONCURRENT_RUNS_PER_PROJECT",
    );
  }

  let maxQueued = DEFAULT_MAX_QUEUED;
  if (file.values.maxQueued !== undefined) {
    const n = coerceFileNumber(file.values.maxQueued, "max_queued");
    if (!Number.isInteger(n) || n < 0) {
      throw new HostConfigError(
        `Invalid value for max_queued`,
        "config_invalid",
        "max_queued",
      );
    }
    maxQueued = n;
  }
  if (env.STAGEFLOW_MAX_QUEUED !== undefined) {
    maxQueued = parsePositiveInt(env.STAGEFLOW_MAX_QUEUED, "STAGEFLOW_MAX_QUEUED", {
      allowZero: true,
    });
  }

  const openRouterMaxTokens = readOpenRouterMaxTokens(env);

  let requireProviders: string[] = [];
  if (file.values.requireProviders !== undefined) {
    requireProviders = coerceFileStringList(
      file.values.requireProviders,
      "require_providers",
    );
  }
  if (env.STAGEFLOW_REQUIRE_PROVIDERS !== undefined) {
    requireProviders = parseStringList(env.STAGEFLOW_REQUIRE_PROVIDERS);
  }

  const disabledCapabilities = [...parseDisabledCapabilities(env.STAGEFLOW_DISABLED_CAPABILITIES)];

  let trustWorkspaceConfig: string[] = [];
  if (file.values.trustWorkspaceConfig !== undefined) {
    trustWorkspaceConfig = coerceFileStringList(
      file.values.trustWorkspaceConfig,
      "trust_workspace_config",
    );
  }

  let allowUnknownFromFile = allowUnknownConfig;
  if (file.values.allowUnknownConfig !== undefined) {
    allowUnknownFromFile = coerceFileBool(
      file.values.allowUnknownConfig,
      "allow_unknown_config",
    );
  }
  // Env already applied above for the unknown-key scan; file cannot enable after the fact.
  void allowUnknownFromFile;

  let requireControlToken = false;
  if (file.values.requireControlToken !== undefined) {
    requireControlToken = coerceFileBool(
      file.values.requireControlToken,
      "require_control_token",
    );
  }
  if (env.STAGEFLOW_REQUIRE_CONTROL_TOKEN !== undefined) {
    requireControlToken = parseBool(
      env.STAGEFLOW_REQUIRE_CONTROL_TOKEN,
      "STAGEFLOW_REQUIRE_CONTROL_TOKEN",
    );
  }

  const controlToken = readSecretFromEnvOrFile(env, "STAGEFLOW_CONTROL_TOKEN");
  const readToken = readSecretFromEnvOrFile(env, "STAGEFLOW_READ_TOKEN");

  let callers: Record<string, CallerQuotaConfig> = {};
  if (file.values.callers !== undefined) {
    callers = coerceCallers(file.values.callers, "callers");
  }

  let browserBlockedSites: string[] = [];
  let browserLaunchArgs: string[] = [];
  let browserExecutablePath: string | undefined;
  let browserDialogTimeoutSeconds = DEFAULT_BROWSER_DIALOG_TIMEOUT_SECONDS;
  // A hosting platform that offers browsers sets both platform settings; then the Host uses them unless config says otherwise.
  let browserHost: BrowserHostKind = env.STAGEFLOW_PLATFORM_URL?.trim() && env.STAGEFLOW_PLATFORM_TOKEN?.trim() ? "platform" : "local";
  const browserOwnerHosts: Record<string, BrowserHostKind> = {};
  let browserAttach: BrowserAttachConfig | undefined;
  let browserLoginHost: "attach" | undefined;
  const browserProfileHosts: Record<string, "attach"> = {};
  const browserContainer: BrowserContainerConfig = {
    image: DEFAULT_BROWSER_CONTAINER_IMAGE,
    shmSize: "1g",
    memory: "1g",
    pidsLimit: 512,
  };
  if (file.values.browser !== undefined) {
    const raw = file.values.browser;
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
      throw new HostConfigError(`Invalid value for browser`, "config_invalid", "browser");
    }
    for (const sub of Object.keys(raw)) {
      if (sub !== "blocked_sites" && sub !== "launch_args" && sub !== "executable_path" && sub !== "dialog_timeout_seconds" && sub !== "host" && sub !== "container" && sub !== "owner_hosts" && sub !== "attach" && sub !== "login_host" && sub !== "profile_hosts") {
        throw new HostConfigError(
          `Unknown key "${sub}" under browser`,
          "config_unknown_key",
          `browser.${sub}`,
        );
      }
    }
    const args = (raw as Record<string, unknown>).launch_args;
    if (args !== undefined && args !== null) {
      if (!Array.isArray(args) || !args.every((a) => typeof a === "string")) {
        throw new HostConfigError(
          "Invalid value for browser.launch_args; expected a list of strings",
          "config_invalid",
          "browser.launch_args",
        );
      }
      for (const arg of args as string[]) {
        if (arg.trim() === "" || /[,\r\n]/.test(arg)) {
          throw new HostConfigError(
            `Invalid item ${JSON.stringify(arg)} in browser.launch_args; each item must be non-empty with no comma or newline`,
            "config_invalid",
            "browser.launch_args",
          );
        }
      }
      browserLaunchArgs = (args as string[]).map((a) => a.trim());
    }
    const exe = (raw as Record<string, unknown>).executable_path;
    if (exe !== undefined && exe !== null) {
      if (
        typeof exe !== "string" ||
        exe.trim() === "" ||
        !(path.posix.isAbsolute(exe.trim()) || path.win32.isAbsolute(exe.trim()))
      ) {
        throw new HostConfigError(
          "Invalid value for browser.executable_path; expected a non-empty absolute path",
          "config_invalid",
          "browser.executable_path",
        );
      }
      browserExecutablePath = exe.trim();
    }
    const dialogTimeout = (raw as Record<string, unknown>).dialog_timeout_seconds;
    if (dialogTimeout !== undefined && dialogTimeout !== null) {
      if (
        typeof dialogTimeout !== "number" ||
        !Number.isInteger(dialogTimeout) ||
        dialogTimeout < 1
      ) {
        throw new HostConfigError(
          "Invalid value for browser.dialog_timeout_seconds; expected a positive integer",
          "config_invalid",
          "browser.dialog_timeout_seconds",
        );
      }
      browserDialogTimeoutSeconds = dialogTimeout;
    }
    const host = (raw as Record<string, unknown>).host;
    if (host !== undefined && host !== null) {
      if (host !== "local" && host !== "container" && host !== "attach" && host !== "platform") {
        throw new HostConfigError(
          'Invalid value for browser.host; expected "local", "container", "attach" or "platform"',
          "config_invalid",
          "browser.host",
        );
      }
      browserHost = host;
    }
    const ownerHosts = (raw as Record<string, unknown>).owner_hosts;
    if (ownerHosts !== undefined && ownerHosts !== null) {
      if (typeof ownerHosts !== "object" || Array.isArray(ownerHosts)) {
        throw new HostConfigError("Invalid value for browser.owner_hosts", "config_invalid", "browser.owner_hosts");
      }
      for (const [scope, value] of Object.entries(ownerHosts)) {
        try {
          validateProfileScope(scope);
        } catch {
          throw new HostConfigError(
            `Invalid owner scope "${scope}" in browser.owner_hosts`,
            "config_invalid",
            "browser.owner_hosts",
          );
        }
        if (value !== "local" && value !== "container" && value !== "attach" && value !== "platform") {
          throw new HostConfigError(
            `Invalid value for browser.owner_hosts.${scope}; expected "local", "container", "attach" or "platform"`,
            "config_invalid",
            `browser.owner_hosts.${scope}`,
          );
        }
        browserOwnerHosts[scope] = value;
      }
    }
    const loginHost = (raw as Record<string, unknown>).login_host;
    if (loginHost !== undefined && loginHost !== null) {
      if (loginHost !== "attach") {
        throw new HostConfigError('Invalid value for browser.login_host; expected "attach"', "config_invalid", "browser.login_host");
      }
      browserLoginHost = "attach";
    }
    const profileHosts = (raw as Record<string, unknown>).profile_hosts;
    if (profileHosts !== undefined && profileHosts !== null) {
      if (typeof profileHosts !== "object" || Array.isArray(profileHosts)) {
        throw new HostConfigError("Invalid value for browser.profile_hosts", "config_invalid", "browser.profile_hosts");
      }
      for (const [name, value] of Object.entries(profileHosts)) {
        try {
          validateProfileName(name);
        } catch {
          throw new HostConfigError(`Invalid profile name "${name}" in browser.profile_hosts`, "config_invalid", "browser.profile_hosts");
        }
        if (value !== "attach") {
          throw new HostConfigError(
            `Invalid value for browser.profile_hosts.${name}; expected "attach"`,
            "config_invalid",
            `browser.profile_hosts.${name}`,
          );
        }
        browserProfileHosts[name] = "attach";
      }
    }
    const attach = (raw as Record<string, unknown>).attach;
    if (attach !== undefined && attach !== null) {
      if (typeof attach !== "object" || Array.isArray(attach)) {
        throw new HostConfigError("Invalid value for browser.attach", "config_invalid", "browser.attach");
      }
      for (const sub of Object.keys(attach)) {
        if (sub !== "cdp_url") {
          throw new HostConfigError(`Unknown key "${sub}" under browser.attach`, "config_unknown_key", `browser.attach.${sub}`);
        }
      }
      const cdpUrl = (attach as Record<string, unknown>).cdp_url;
      if (cdpUrl !== undefined && cdpUrl !== null) {
        let parsed: URL | undefined;
        try {
          parsed = typeof cdpUrl === "string" ? new URL(cdpUrl.trim()) : undefined;
        } catch {
          parsed = undefined;
        }
        if (
          parsed === undefined ||
          !["http:", "https:", "ws:", "wss:"].includes(parsed.protocol) ||
          parsed.hostname === "" ||
          parsed.username !== "" ||
          parsed.password !== ""
        ) {
          throw new HostConfigError(
            "Invalid value for browser.attach.cdp_url; expected an http(s) or ws(s) address with no credentials",
            "config_invalid",
            "browser.attach.cdp_url",
          );
        }
        browserAttach = { cdpUrl: (cdpUrl as string).trim() };
      }
    }
    const container = (raw as Record<string, unknown>).container;
    if (container !== undefined && container !== null) {
      if (typeof container !== "object" || Array.isArray(container)) {
        throw new HostConfigError("Invalid value for browser.container", "config_invalid", "browser.container");
      }
      const fields = container as Record<string, unknown>;
      for (const sub of Object.keys(fields)) {
        if (!["image", "shm_size", "memory", "pids_limit"].includes(sub)) {
          throw new HostConfigError(
            `Unknown key "${sub}" under browser.container`,
            "config_unknown_key",
            `browser.container.${sub}`,
          );
        }
      }
      const text = (key: "image" | "shm_size" | "memory", pattern: RegExp, target: "image" | "shmSize" | "memory") => {
        const value = fields[key];
        if (value === undefined || value === null) return;
        if (typeof value !== "string" || !pattern.test(value.trim())) {
          throw new HostConfigError(
            `Invalid value for browser.container.${key}`,
            "config_invalid",
            `browser.container.${key}`,
          );
        }
        browserContainer[target] = value.trim();
      };
      text("image", /^[A-Za-z0-9][A-Za-z0-9._\-/:@]*$/, "image");
      text("shm_size", /^[1-9][0-9]*[bkmg]?$/i, "shmSize");
      text("memory", /^[1-9][0-9]*[bkmg]?$/i, "memory");
      const pids = fields.pids_limit;
      if (pids !== undefined && pids !== null) {
        if (typeof pids !== "number" || !Number.isInteger(pids) || pids < 1) {
          throw new HostConfigError(
            "Invalid value for browser.container.pids_limit; expected a positive integer",
            "config_invalid",
            "browser.container.pids_limit",
          );
        }
        browserContainer.pidsLimit = pids;
      }
    }
    const sites = (raw as Record<string, unknown>).blocked_sites;
    if (sites !== undefined) {
      browserBlockedSites = coerceFileStringList(sites, "browser.blocked_sites")
        .map((s) => s.trim().toLowerCase().replace(/^\*\./, "").replace(/^\./, ""))
        .filter((s) => s.length > 0);
      for (const site of browserBlockedSites) {
        if (!/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/.test(site)) {
          throw new HostConfigError(
            `Invalid domain "${site}" in browser.blocked_sites`,
            "config_invalid",
            "browser.blocked_sites",
          );
        }
      }
    }
  }

  if (
    browserAttach === undefined &&
    (browserHost === "attach" ||
      Object.values(browserOwnerHosts).includes("attach") ||
      browserLoginHost !== undefined ||
      Object.keys(browserProfileHosts).length > 0)
  ) {
    throw new HostConfigError(
      'browser.host "attach", browser.login_host and browser.profile_hosts need browser.attach.cdp_url (the debugging address of your Chrome)',
      "config_invalid",
      "browser.attach.cdp_url",
    );
  }

  return {
    maxConcurrentRuns,
    maxConcurrentRunsPerProject,
    maxQueued,
    requireProviders,
    disabledCapabilities,
    trustWorkspaceConfig,
    allowUnknownConfig,
    requireControlToken,
    controlToken,
    readToken,
    callers,
    browserBlockedSites,
    browserLaunchArgs,
    browserExecutablePath,
    browserDialogTimeoutSeconds,
    browserHost,
    browserOwnerHosts,
    browserContainer,
    browserAttach,
    browserLoginHost,
    browserProfileHosts,
    configFilePath:
      configFilePath !== undefined && existsSync(configFilePath)
        ? configFilePath
        : undefined,
    warnings,
    maxConcurrentRunsExplicit,
    openRouterMaxTokens,
  };
}

export function redactHostConfig(config: HostConfig): HostConfigPublicEcho {
  return {
    maxConcurrentRuns: config.maxConcurrentRuns,
    maxConcurrentRunsPerProject: config.maxConcurrentRunsPerProject,
    maxQueued: config.maxQueued,
    requireProviders: [...config.requireProviders],
    trustWorkspaceConfig: [...config.trustWorkspaceConfig],
    allowUnknownConfig: config.allowUnknownConfig,
    requireControlToken: config.requireControlToken,
    callers: { ...config.callers },
    secrets: {
      // A token minted on first start is saved after the config loads; the file variable is set by then.
      controlToken:
        config.controlToken || process.env.STAGEFLOW_CONTROL_TOKEN_FILE?.trim() ? "set" : "unset",
      readToken: config.readToken ? "set" : "unset",
    },
  };
}
