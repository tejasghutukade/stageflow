import { isCursorModelRef } from "../agent/cursorProvider.js";
import { HostConfigError } from "../config/hostConfig.js";
import { noLocalToolsReason } from "../config/mcpRemoteOnly.js";
import { loadMcpCatalog } from "../config/resolveStageMcpServers.js";
import { SANDBOX_CONTAINER_IMAGE_ENV } from "../runtime/sandboxContainer.js";

export const DISABLED_CAPABILITIES_ENV = "STAGEFLOW_DISABLED_CAPABILITIES";

export const HOST_CAPABILITY_IDS = [
  "provider_setup",
  "agent_backend:claude",
  "model_provider:cursor",
  "browser_sessions",
  "inbound_email",
  "local_tool_servers",
  "stage_sandbox",
  "file_choice",
  "host_settings",
  "host_maintenance",
  "usage_data",
  "skill_install",
  "channel_connections",
  "evals",
  "consumer_identity",
  "a2a",
  "public_inbound",
  "github_polling",
] as const;

export type HostCapabilityId = (typeof HOST_CAPABILITY_IDS)[number];

/** The ids a Host operator may list in `STAGEFLOW_DISABLED_CAPABILITIES`. The rest are reported from how the Host is set up. */
export const SWITCHABLE_CAPABILITY_IDS: readonly HostCapabilityId[] = [
  "provider_setup",
  "agent_backend:claude",
  "model_provider:cursor",
  "browser_sessions",
  "inbound_email",
  "local_tool_servers",
  "host_settings",
  "host_maintenance",
  "usage_data",
  "skill_install",
  "channel_connections",
  "evals",
  "consumer_identity",
  "a2a",
  "public_inbound",
  "github_polling",
];

export type HostCapabilityReason = "disabled_by_host" | "not_configured";

export type HostCapability = {
  id: HostCapabilityId;
  available: boolean;
  reason?: HostCapabilityReason;
};

/** What the running Host has wired. Omitted fields count as not wired. */
export type HostCapabilityWiring = {
  browserHost?: boolean;
  /** False when the Host picks folders and file names itself. Omitted counts as offered. */
  fileChoice?: boolean;
};

export const CAPABILITY_DISABLED_CODE = "capability_disabled";
export const CAPABILITY_UNAVAILABLE_FINDING = "stage.capability_unavailable";

function isSwitchable(id: string): id is HostCapabilityId {
  return (SWITCHABLE_CAPABILITY_IDS as readonly string[]).includes(id);
}

/** Parses `STAGEFLOW_DISABLED_CAPABILITIES`. An unknown or non-switchable id is `config_invalid`. */
export function parseDisabledCapabilities(raw: string | undefined): Set<HostCapabilityId> {
  const disabled = new Set<HostCapabilityId>();
  if (raw === undefined) return disabled;
  for (const part of raw.split(",")) {
    const id = part.trim();
    if (id === "") continue;
    if (!isSwitchable(id)) {
      const known = (HOST_CAPABILITY_IDS as readonly string[]).includes(id);
      throw new HostConfigError(
        known
          ? `Invalid value for ${DISABLED_CAPABILITIES_ENV}: "${id}" cannot be switched off`
          : `Invalid value for ${DISABLED_CAPABILITIES_ENV}: unknown capability "${id}"`,
        "config_invalid",
        DISABLED_CAPABILITIES_ENV,
      );
    }
    disabled.add(id);
  }
  return disabled;
}

/** Capabilities whose stages run in the stage worker, a child process that opens local stores and credentials. */
const STAGE_WORKER_CAPABILITIES: readonly HostCapabilityId[] = ["agent_backend:claude", "model_provider:cursor"];

let stageWorkerBlockers = 0;

/**
 * Held while a Host runs on injected stores, blobs, secrets or model access: the stage worker would open the local ones instead,
 * so stages that need it are reported unavailable (`not_configured`). Returns the release; call it once.
 */
export function claimStageWorkerUnavailable(): () => void {
  stageWorkerBlockers += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    stageWorkerBlockers -= 1;
  };
}

/** True while a Host on injected stores or model access holds the stage worker claim. */
export function stageWorkerBlocked(): boolean {
  return stageWorkerBlockers > 0;
}

/** The one source of truth for what this Host offers. Every capability check goes through here. */
export function resolveHostCapabilities(
  env: NodeJS.ProcessEnv = process.env,
  wiring: HostCapabilityWiring = {},
): HostCapability[] {
  const disabled = parseDisabledCapabilities(env[DISABLED_CAPABILITIES_ENV]);
  return HOST_CAPABILITY_IDS.map((id): HostCapability => {
    if (disabled.has(id)) return { id, available: false, reason: "disabled_by_host" };
    if (stageWorkerBlockers > 0 && STAGE_WORKER_CAPABILITIES.includes(id)) {
      return { id, available: false, reason: "not_configured" };
    }
    if (id === "file_choice" && wiring.fileChoice === false) {
      return { id, available: false, reason: "disabled_by_host" };
    }
    if (id === "browser_sessions" && wiring.browserHost !== true) {
      return { id, available: false, reason: "not_configured" };
    }
    if (id === "stage_sandbox" && (env[SANDBOX_CONTAINER_IMAGE_ENV] ?? "").trim() === "") {
      return { id, available: false, reason: "not_configured" };
    }
    return { id, available: true };
  });
}

/** True unless the Host operator switched this capability off or the Host cannot offer it. Use for switchable ids. */
export function isCapabilityEnabled(
  id: HostCapabilityId,
  env: NodeJS.ProcessEnv = process.env,
  wiring: HostCapabilityWiring = {},
): boolean {
  return resolveHostCapabilities(env, wiring).find((c) => c.id === id)?.available === true;
}

export type CapabilityDisabledBody = {
  error: string;
  code: typeof CAPABILITY_DISABLED_CODE;
  capability: HostCapabilityId;
};

export function capabilityDisabledBody(capability: HostCapabilityId): CapabilityDisabledBody {
  return {
    error: `This Host does not offer ${capability}`,
    code: CAPABILITY_DISABLED_CODE,
    capability,
  };
}

/** Thrown below the HTTP and MCP layers, which answer it with `capabilityDisabledBody`. */
export class CapabilityDisabledError extends Error {
  constructor(readonly capability: HostCapabilityId) {
    super(capabilityDisabledBody(capability).error);
    this.name = "CapabilityDisabledError";
  }
}

/** API and protocol routes by the capability that switches them off. The first match names the refusal. */
const HOST_ROUTES: ReadonlyArray<{ capability: HostCapabilityId; method?: string; path: RegExp }> = [
  { capability: "host_settings", method: "POST", path: /^\/api\/settings$/ },
  { capability: "host_maintenance", path: /^\/api\/(update|backup|archive|restore)(\/|$)/ },
  { capability: "usage_data", path: /^\/api\/telemetry(\/|$)/ },
  { capability: "skill_install", method: "POST", path: /^\/api\/skills\/(install|[^/]+\/doctor)$/ },
  { capability: "channel_connections", path: /^\/api\/(connections|agent-inbound)(\/|$)/ },
  { capability: "evals", path: /^\/api\/(evals|datasets|eval-runs|eval-compare|eval-engine)(\/|$)/ },
  { capability: "consumer_identity", path: /^\/api\/identity(\/|$)/ },
  { capability: "consumer_identity", path: /^\/api\/public\/chat\/[^/]+\/(admission|step-up|oidc\/[^/]+)\/*$/ },
  { capability: "a2a", path: /^(\/api\/a2a|\/a2a|\/a2a-owners)(\/|$)/ },
  { capability: "a2a", path: /^\/\.well-known\/agent-card\.json$/ },
  { capability: "public_inbound", path: /^\/api\/(agent-inbound|public\/chat)(\/|$)/ },
  { capability: "public_inbound", path: /^\/api\/triggers\/[^/]+\/webhook$/ },
];

/** The switched-off capability that refuses this API route, if any. */
export function disabledRouteCapability(
  method: string,
  pathname: string,
  env: NodeJS.ProcessEnv = process.env,
): HostCapabilityId | undefined {
  const disabled = parseDisabledCapabilities(env[DISABLED_CAPABILITIES_ENV]);
  return HOST_ROUTES.find(
    (route) => disabled.has(route.capability) && (route.method === undefined || route.method === method) && route.path.test(pathname),
  )?.capability;
}

/** True when the Host operator switched `id` off (`STAGEFLOW_DISABLED_CAPABILITIES`), whatever the Host has wired. */
export function isCapabilityDisabledByHost(id: HostCapabilityId, env: NodeJS.ProcessEnv = process.env): boolean {
  return parseDisabledCapabilities(env[DISABLED_CAPABILITIES_ENV]).has(id);
}

/** The capability a trigger needs to be saved, listed as active and fired: by its event source. */
export function triggerCapability(trigger: { kind?: string; event?: { source?: string } }): HostCapabilityId | undefined {
  if (trigger.kind !== "event") return undefined;
  const source = trigger.event?.source ?? "";
  if (source === "webhook") return "public_inbound";
  if (source.startsWith("github.")) return "github_polling";
  if (source === "email.message") return "inbound_email";
  return undefined;
}

/** The switched-off capability that keeps this trigger inactive, if any. */
export function disabledTriggerCapability(
  trigger: { kind?: string; event?: { source?: string } },
  env: NodeJS.ProcessEnv = process.env,
): HostCapabilityId | undefined {
  const capability = triggerCapability(trigger);
  return capability !== undefined && isCapabilityDisabledByHost(capability, env) ? capability : undefined;
}

/** Throws when saving or enabling this trigger needs a switched-off capability. */
export function assertTriggerOffered(trigger: { kind?: string; event?: { source?: string } }): void {
  const capability = disabledTriggerCapability(trigger);
  if (capability !== undefined) throw new CapabilityDisabledError(capability);
}

/** The capability a stage's model, agent backend, browser or channels need, when that one is switched off. */
export function unavailableStageCapability(
  input: { model: string | undefined; backend: string | undefined; browser?: unknown; channels?: readonly unknown[] | undefined },
  env: NodeJS.ProcessEnv = process.env,
): HostCapabilityId | undefined {
  if (input.browser !== undefined && isCapabilityDisabledByHost("browser_sessions", env)) {
    return "browser_sessions";
  }
  if ((input.channels?.length ?? 0) > 0 && isCapabilityDisabledByHost("channel_connections", env)) {
    return "channel_connections";
  }
  if (input.backend === "claude" && !isCapabilityEnabled("agent_backend:claude", env)) {
    return "agent_backend:claude";
  }
  if (isCursorModelRef(input.model ?? "") && !isCapabilityEnabled("model_provider:cursor", env)) {
    return "model_provider:cursor";
  }
  return undefined;
}

export function capabilityUnavailableMessage(capability: HostCapabilityId, stageId: string): string {
  const message = `Stage "${stageId}" needs ${capability}, which this Host does not offer`;
  return stageWorkerBlocked() && STAGE_WORKER_CAPABILITIES.includes(capability)
    ? `${message}: it runs in the stage worker, which a Host on injected stores, blobs, secrets or modelAccess does not use`
    : message;
}

/** A `.mcp.json` entry that starts a local process (`stdio` transport) rather than calling a URL. */
export function isLocalToolServerEntry(entry: unknown): boolean {
  return entry !== null && typeof entry === "object" && !Array.isArray(entry) && Object.hasOwn(entry, "command");
}

/** What a catalog entry does that needs `local_tool_servers`, or undefined. */
export function localToolServerUse(entry: unknown): string | undefined {
  if (isLocalToolServerEntry(entry)) return "starts a local command";
  if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return undefined;
  return noLocalToolsReason(entry as Record<string, unknown>);
}

/** When `local_tool_servers` is off, what the named catalog server does that needs it. */
export async function refusedLocalToolUse(projectRoot: string, name: string): Promise<string | undefined> {
  if (isCapabilityEnabled("local_tool_servers")) return undefined;
  const catalog = await loadMcpCatalog(projectRoot, { scope: { kind: "validate" } }).catch(() => undefined);
  return localToolServerUse(catalog?.servers[name]);
}

export async function localToolServerRefused(projectRoot: string, name: string): Promise<boolean> {
  return (await refusedLocalToolUse(projectRoot, name)) !== undefined;
}
