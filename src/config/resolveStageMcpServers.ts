import { readFile } from "node:fs/promises";
import path from "node:path";
import { STAGEFLOW_MCP_SERVER_NAME } from "../agent/claudeTools.js";
import { getRequestOwner, isConfinedOwner } from "../owner/context.js";
import { requestOwnerOrLocal } from "./fileHostConfigStore.js";
import {
  hostOwnerOnlyMessage,
  hostOwnerOnlyReason,
  noLocalToolsReason,
  remoteOnlyFields,
  withoutCommandAndEnvFields,
} from "./mcpRemoteOnly.js";
import {
  mcpEntryOrigin,
  mcpSecretReferences,
  URL_SECRET_FIELDS,
  urlMatchesBinding,
  type McpSecretOrigins,
} from "./mcpSecretOrigins.js";
import {
  bindMcpSecretOrigins,
  isMcpHostFailure,
  mcpEnvAllowNames,
  readHostMcpServers,
  readMcpSecrets,
} from "./mcpHostCatalog.js";
import type { FrozenHostLoginServer } from "./hostLoginMcp.js";
import { resolveHostAgentDir } from "../project/hostAgentDir.js";
import { listCachedMcpTools } from "./mcpToolCache.js";
import { mcpSignInsInStore, mcpStoredGrantStatus, ownerHasStoredSignIns } from "./mcpOAuth.js";
import { mcpServerAsksForSignIn } from "./mcpHttp.js";
import { assertSafeMcpUrl, McpUrlPolicyError, mcpUrlServerCarriesCredential } from "./mcpRedaction.js";
import { defineErrorTag } from "../effect/errorTag.js";
import { getNamedSecrets } from "../logging/namedSecrets.js";
import { redact } from "../logging/redact.js";
import { sha256Hex } from "../util/canonicalJson.js";
import { isCapabilityEnabled, isLocalToolServerEntry } from "../server/hostCapabilities.js";

export type StageMcpErrorCode =
  | "missing_catalog"
  | "unknown_server"
  | "reserved_name"
  | "unresolved_var"
  | "invalid_config"
  | "untrusted_config_origin"
  | "connect_failed"
  | "host_state_corrupt"
  | "secret_store_unavailable"
  | "config_store_unavailable"
  | "config_conflict"
  | "capability_disabled"
  | "mcp_setup_changed";

export class StageMcpError extends Error {
  declare readonly _tag: "StageMcpError";
  readonly code: StageMcpErrorCode;

  constructor(message: string, code: StageMcpErrorCode) {
    super(message);
    this.name = "StageMcpError";
    this.code = code;
  }
}

defineErrorTag(StageMcpError, "StageMcpError");

export type ResolvedMcpServerConfig = Record<string, unknown>;

export type ResolvedMcpServers = Record<string, ResolvedMcpServerConfig>;

/** The catalog entry each resolved server was filled from. */
const authored = new WeakMap<ResolvedMcpServerConfig, Record<string, unknown>>();

/** `server` as its catalog writes it, before `${VAR}` is filled. */
export function authoredMcpEntry(server: ResolvedMcpServerConfig): Record<string, unknown> {
  return authored.get(server) ?? server;
}

export const MCP_CATALOG_FILENAME = ".mcp.json";

export const STAGEFLOW_STAGE_ARTIFACTS_DIR_ENV = "STAGEFLOW_STAGE_ARTIFACTS_DIR";

const STAGEFLOW_STAGE_ARTIFACTS_DIR_TOKEN = `\${${STAGEFLOW_STAGE_ARTIFACTS_DIR_ENV}}`;

export function stampStagePromptArtifactsDir(
  prompt: string,
  artifactsDir: string,
): string {
  return prompt.replaceAll(STAGEFLOW_STAGE_ARTIFACTS_DIR_TOKEN, artifactsDir);
}

export type McpCatalogServers = Record<string, Record<string, unknown>>;

export type McpServerOrigin = "project" | "console";

export type InspectedMcpCatalog = {
  path: string;
  servers: McpCatalogServers;
  /** Where each server came from; `console` = saved from the UI under $STAGEFLOW_HOME. */
  origins: Record<string, McpServerOrigin>;
};

/**
 * Who is asking. Without a scope only the project `.mcp.json` is visible; with one, servers saved
 * from the console are merged in (console entry wins on a name clash) and secrets are filled by
 * the rules of that scope. A console secret fills only a console entry of the origin it is bound to
 * (`mcpSecretOrigins.ts`).
 * - stage:    console secrets whose names the stage declared in `secrets:`, plus the stage env; a declared
 *             secret that belongs to no console server also fills a project entry
 * - agent:    console secrets plus Host env names listed in STAGEFLOW_MCP_ENV_ALLOW
 * - probe:    same as agent, so a probe and an agent run resolve one config identically
 * - validate: placeholders are checked but no secret value is ever read into the output
 * Console secrets always win over Host env for the same name.
 */
export type McpResolveScope =
  | { kind: "stage"; secrets: readonly string[] }
  | { kind: "agent" }
  | { kind: "probe" }
  | { kind: "validate" };

export type McpCatalogLoadOptions = { scope?: McpResolveScope };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function mcpCatalogPath(projectRoot: string): string {
  return path.join(projectRoot, MCP_CATALOG_FILENAME);
}

export function parseMcpCatalog(
  raw: string,
  catalogPath: string = MCP_CATALOG_FILENAME,
): McpCatalogServers {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new StageMcpError(
      `MCP catalog "${catalogPath}" is not valid JSON`,
      "invalid_config",
    );
  }
  if (!isPlainObject(parsed)) {
    throw new StageMcpError(
      `MCP catalog "${catalogPath}" must be a JSON object`,
      "invalid_config",
    );
  }
  if (!Object.hasOwn(parsed, "mcpServers")) {
    throw new StageMcpError(
      `MCP catalog "${catalogPath}" is missing mcpServers`,
      "invalid_config",
    );
  }
  const mcpServers = parsed.mcpServers;
  if (!isPlainObject(mcpServers)) {
    throw new StageMcpError(
      `MCP catalog "${catalogPath}" mcpServers must be an object`,
      "invalid_config",
    );
  }
  const servers: McpCatalogServers = {};
  for (const [name, entry] of Object.entries(mcpServers)) {
    if (name === STAGEFLOW_MCP_SERVER_NAME) {
      throw new StageMcpError(
        `MCP catalog must not include reserved name "${STAGEFLOW_MCP_SERVER_NAME}"`,
        "reserved_name",
      );
    }
    if (!isPlainObject(entry)) {
      throw new StageMcpError(
        `MCP catalog server "${name}" must be an object`,
        "invalid_config",
      );
    }
    servers[name] = entry;
  }
  return servers;
}

/** Console servers; a corrupt host file surfaces as a StageMcpError instead of reading as empty. */
async function hostServersOrThrow(scope: McpResolveScope): Promise<Record<string, Record<string, unknown>>> {
  // Each owner has its own console servers. Validation reads names only and also runs with no request (a library
  // caller), which is the local owner's; anything that would use a server needs its owner.
  const owner = scope.kind === "validate" ? requestOwnerOrLocal() : getRequestOwner();
  try {
    return await readHostMcpServers(undefined, owner);
  } catch (err) {
    if (isMcpHostFailure(err)) throw new StageMcpError(err.message, err.code);
    throw err;
  }
}

async function hostSecretsOrThrow(): Promise<Record<string, string>> {
  try {
    return await readMcpSecrets();
  } catch (err) {
    if (isMcpHostFailure(err)) throw new StageMcpError(err.message, err.code);
    throw err;
  }
}

export async function mcpCatalogExists(
  projectRoot: string,
  options: McpCatalogLoadOptions = {},
): Promise<boolean> {
  if (options.scope !== undefined && Object.keys(await hostServersOrThrow(options.scope)).length > 0) {
    return true;
  }
  try {
    await readFile(mcpCatalogPath(projectRoot), "utf8");
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return false;
    throw err;
  }
}

export async function loadMcpCatalog(
  projectRoot: string,
  options: McpCatalogLoadOptions = {},
): Promise<InspectedMcpCatalog> {
  const catalogPath = mcpCatalogPath(projectRoot);
  const hostServers = options.scope !== undefined ? await hostServersOrThrow(options.scope) : {};
  let raw: string | undefined;
  try {
    raw = await readFile(catalogPath, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") {
      throw new StageMcpError(
        `MCP catalog "${MCP_CATALOG_FILENAME}" could not be read`,
        "invalid_config",
      );
    }
    if (Object.keys(hostServers).length === 0) {
      throw new StageMcpError(
        `MCP catalog "${MCP_CATALOG_FILENAME}" is missing`,
        "missing_catalog",
      );
    }
  }
  const servers: McpCatalogServers =
    raw !== undefined ? parseMcpCatalog(raw, catalogPath) : {};
  const origins: Record<string, McpServerOrigin> = {};
  for (const name of Object.keys(servers)) origins[name] = "project";
  for (const [name, entry] of Object.entries(hostServers)) {
    servers[name] = entry;
    origins[name] = "console";
  }
  return { path: catalogPath, servers, origins };
}

export type ProjectMcpCatalogTransport = "stdio" | "http";

export type ProjectMcpAuthStatus = "authenticated" | "expired" | "not_authenticated" | "reconnect_needed";

export type ProjectMcpCatalogEntry = {
  name: string;
  transport: ProjectMcpCatalogTransport;
  origin: McpServerOrigin;
  /** Stored sign-in for a URL server. Omitted for a local command, and when the store cannot be read. */
  authStatus?: ProjectMcpAuthStatus;
  /** Names from the last successful connect. Empty when nothing is cached. */
  tools: string[];
  /** True only for a console-origin server whose stored status is authenticated. */
  usableByStages: boolean;
  /** Tools that are new or changed and so off. Absent when there are none. */
  needsApproval?: number;
};

export type ProjectMcpCatalogListStatus = "ok" | "missing_catalog" | "invalid_config";

export type ProjectMcpCatalogList = {
  status: ProjectMcpCatalogListStatus;
  servers: ProjectMcpCatalogEntry[];
};

function coarseMcpTransport(
  entry: Record<string, unknown>,
): ProjectMcpCatalogTransport | undefined {
  if (Object.hasOwn(entry, "command")) {
    return "stdio";
  }
  if (Object.hasOwn(entry, "url")) {
    return "http";
  }
  return undefined;
}

function cachedToolNames(name: string): string[] {
  try {
    return listCachedMcpTools(name, resolveHostAgentDir())?.tools.map((tool) => tool.name) ?? [];
  } catch {
    return [];
  }
}

export async function listProjectMcpCatalog(
  projectRoot: string,
): Promise<ProjectMcpCatalogList> {
  try {
    const catalog = await loadMcpCatalog(projectRoot, {
      scope: { kind: "validate" },
    });
    const servers: ProjectMcpCatalogEntry[] = [];
    for (const [name, entry] of Object.entries(catalog.servers)) {
      const transport = coarseMcpTransport(entry);
      if (transport === undefined) {
        return { status: "invalid_config", servers: [] };
      }
      servers.push({
        name,
        transport,
        origin: catalog.origins[name] ?? "project",
        tools: [],
        usableByStages: false,
      });
    }
    for (const row of servers) {
      row.tools = cachedToolNames(row.name);
      // Imported here: the tool settings resolve entries with this module.
      const { mcpToolsNeedingApproval } = await import("./mcpToolSettings.js");
      const waiting = await mcpToolsNeedingApproval(projectRoot, row.name).catch(() => 0);
      if (waiting > 0) row.needsApproval = waiting;
      if (row.transport === "http") {
        const stored = await mcpStoredGrantStatus(row.name);
        if (stored !== "unavailable") row.authStatus = stored;
      }
      row.usableByStages = row.origin === "console" && row.authStatus === "authenticated";
    }
    return { status: "ok", servers };
  } catch (err) {
    if (err instanceof StageMcpError) {
      if (err.code === "missing_catalog") {
        return { status: "missing_catalog", servers: [] };
      }
      return { status: "invalid_config", servers: [] };
    }
    throw err;
  }
}

export function assertMcpAllowlistKnown(
  servers: McpCatalogServers,
  allowlist: readonly string[],
): void {
  for (const name of allowlist) {
    if (!Object.hasOwn(servers, name)) {
      throw new StageMcpError(`Unknown MCP server "${name}"`, "unknown_server");
    }
  }
}

const INTERPOLATION_TOKEN = /\$\{([^}]*)\}/g;
const ENV_VAR_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ENV_VAR_WITH_DEFAULT = /^([A-Za-z_][A-Za-z0-9_]*):-(.*)$/;

function interpolateString(
  value: string,
  env: NodeJS.ProcessEnv,
  serverName: string,
  stageId?: string,
  refused?: ReadonlySet<string>,
): string {
  return value.replace(INTERPOLATION_TOKEN, (_match, inner: string) => {
    const withDefault = ENV_VAR_WITH_DEFAULT.exec(inner);
    if (withDefault) {
      const found = env[withDefault[1]];
      return found !== undefined ? found : withDefault[2];
    }
    if (ENV_VAR_NAME.test(inner)) {
      const found = env[inner];
      if (found !== undefined) {
        return found;
      }
      const stagePart =
        stageId !== undefined ? ` (stage "${stageId}")` : "";
      if (refused?.has(inner)) {
        throw new StageMcpError(
          `Unresolved MCP catalog variable "${inner}" for server "${serverName}"${stagePart}. The console secret of that name is not filled into this entry: it belongs to another server, or must be entered again. To fix it, paste the token into this server and save it, or enter the secret again once no server on another origin names it. A project .mcp.json entry cannot use a console server's secret.`,
          "unresolved_var",
        );
      }
      throw new StageMcpError(
        `Unresolved MCP catalog variable "${inner}" for server "${serverName}"${stagePart}. Declare it in secrets: (use as: env for tokens needed in MCP env) or use \${${inner}:-default}.`,
        "unresolved_var",
      );
    }
    throw new StageMcpError(
      `MCP catalog server "${serverName}" has an invalid interpolation form`,
      "invalid_config",
    );
  });
}

function interpolateField(key: string, value: unknown, fill: (text: string) => string): unknown {
  if ((key === "command" || key === "url" || key === "cwd") && typeof value === "string") {
    return fill(value);
  }
  if (key === "args" && Array.isArray(value)) {
    return value.map((item) => (typeof item === "string" ? fill(item) : item));
  }
  if ((key === "env" || key === "headers") && isPlainObject(value)) {
    const copied: Record<string, unknown> = {};
    for (const [field, fieldValue] of Object.entries(value)) {
      copied[field] = typeof fieldValue === "string" ? fill(fieldValue) : fieldValue;
    }
    return copied;
  }
  return value;
}

/** Settings the adapter would otherwise fill itself, from the whole Host environment. */
const ADAPTER_FILLED_FIELDS = ["bearerToken", "oauth", "caFile"] as const;

function interpolateDeep(value: unknown, fill: (text: string) => string): unknown {
  if (typeof value === "string") return fill(value);
  if (Array.isArray(value)) return value.map((item) => interpolateDeep(item, fill));
  if (!isPlainObject(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, interpolateDeep(v, fill)]));
}

function hasPathSeparator(value: string): boolean {
  return value.includes("/") || value.includes("\\");
}

function isRelativeFsPath(value: string): boolean {
  if (value.length === 0 || path.isAbsolute(value) || value.startsWith("-") || value.startsWith("@")) {
    return false;
  }
  return hasPathSeparator(value) || value.startsWith(".");
}

function isInsideProjectRoot(projectRoot: string, candidate: string): boolean {
  const root = path.resolve(projectRoot);
  const resolved = path.resolve(candidate);
  const rel = path.relative(root, resolved);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function stampSpawnRoot(
  resolved: ResolvedMcpServerConfig,
  projectRoot: string,
  serverName: string,
): ResolvedMcpServerConfig {
  const command = resolved.command;
  if (typeof command === "string" && hasPathSeparator(command) && !path.isAbsolute(command)) {
    resolved.command = path.resolve(projectRoot, command);
  }
  if (Array.isArray(resolved.args)) {
    resolved.args = resolved.args.map((item) =>
      typeof item === "string" && isRelativeFsPath(item)
        ? path.resolve(projectRoot, item)
        : item,
    );
  }

  const catalogCwd = resolved.cwd;
  if (catalogCwd !== undefined) {
    if (typeof catalogCwd !== "string" || catalogCwd.length === 0 || !path.isAbsolute(catalogCwd)) {
      throw new StageMcpError(
        `MCP catalog server "${serverName}" cwd must be an absolute path inside the project root`,
        "invalid_config",
      );
    }
    const canonical = path.resolve(catalogCwd);
    if (!isInsideProjectRoot(projectRoot, canonical)) {
      throw new StageMcpError(
        `MCP catalog server "${serverName}" cwd is outside the project root`,
        "invalid_config",
      );
    }
    resolved.cwd = canonical;
  } else if (typeof command === "string") {
    resolved.cwd = path.resolve(projectRoot);
  }
  return resolved;
}

/** Fills `${NAME}` in one field of one entry. */
type FieldFill = (key: string) => (text: string) => string;

function interpolateServer(
  entry: Record<string, unknown>,
  fillOf: FieldFill,
  serverName: string,
  projectRoot: string,
): ResolvedMcpServerConfig {
  const resolved: ResolvedMcpServerConfig = {};
  for (const [key, value] of Object.entries(entry)) {
    resolved[key] = interpolateField(key, value, fillOf(key));
  }
  return stampSpawnRoot(resolved, projectRoot, serverName);
}

function bagOfStrings(value: unknown): boolean {
  return isPlainObject(value) && Object.values(value).every((v) => typeof v === "string");
}

/** Shape check for any entry about to be used (project or console). */
function assertEntryShape(name: string, entry: Record<string, unknown>): void {
  const bad = (what: string): never => {
    throw new StageMcpError(`MCP catalog server "${name}" ${what}`, "invalid_config");
  };
  const hasCommand = Object.hasOwn(entry, "command");
  const hasUrl = Object.hasOwn(entry, "url");
  if (hasCommand === hasUrl) bad('needs exactly one of "command" or "url"');
  if (hasCommand && (typeof entry.command !== "string" || entry.command.length === 0)) {
    bad('"command" must be a non-empty string');
  }
  if (hasUrl && (typeof entry.url !== "string" || entry.url.length === 0)) {
    bad('"url" must be a non-empty string');
  }
  if (
    entry.args !== undefined &&
    (!Array.isArray(entry.args) || entry.args.some((a) => typeof a !== "string"))
  ) {
    bad('"args" must be an array of strings');
  }
  for (const key of ["env", "headers"] as const) {
    if (entry[key] !== undefined && !bagOfStrings(entry[key])) bad(`"${key}" must map names to strings`);
  }
  if (entry.cwd !== undefined && typeof entry.cwd !== "string") bad('"cwd" must be a string');
}

function assertResolvedUrlSafe(name: string, resolved: ResolvedMcpServerConfig): void {
  if (typeof resolved.url !== "string") return;
  try {
    assertSafeMcpUrl(resolved.url);
  } catch (err) {
    if (err instanceof McpUrlPolicyError) {
      throw new StageMcpError(`MCP catalog server "${name}": ${err.message}`, "invalid_config");
    }
    throw err;
  }
}

const VALIDATE_PLACEHOLDER = "<redacted>";

/** What the Host itself puts in a stage's environment for a catalog entry to name. */
function stagePaths(stageEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const artifacts = stageEnv[STAGEFLOW_STAGE_ARTIFACTS_DIR_ENV];
  return artifacts === undefined ? {} : { [STAGEFLOW_STAGE_ARTIFACTS_DIR_ENV]: artifacts };
}

/** What `${NAME}` may be filled from, by scope: `env` for any field, `secrets` only where the binding allows. */
type ScopeValues = { env: NodeJS.ProcessEnv; secrets: Record<string, string> };

async function valuesForScope(
  scope: McpResolveScope,
  stageEnv: NodeJS.ProcessEnv,
  hostEnv: NodeJS.ProcessEnv,
): Promise<ScopeValues> {
  const secrets = await hostSecretsOrThrow();
  // An owner other than the Host's owner reads nothing of this Host: its own console secrets fill its placeholders.
  const confined = scope.kind !== "validate" && isConfinedOwner();
  if (scope.kind === "stage") return { env: confined ? stagePaths(stageEnv) : stageEnv, secrets };
  const allowed: NodeJS.ProcessEnv = {};
  for (const n of mcpEnvAllowNames(hostEnv)) {
    if (hostEnv[n] !== undefined) allowed[n] = hostEnv[n];
  }
  if (scope.kind === "validate") {
    const names = new Set([...Object.keys(secrets), ...Object.keys(allowed), ...Object.keys(stageEnv)]);
    return { env: Object.fromEntries([...names].map((n) => [n, VALIDATE_PLACEHOLDER])), secrets: {} };
  }
  // agent and probe: one rule, so the same config resolves the same way in both.
  return { env: confined ? {} : allowed, secrets };
}

type EntrySecrets = {
  /** `env` plus the console secrets this entry may be given. */
  env: NodeJS.ProcessEnv;
  /** Console secrets it names and may not be given. */
  refused: ReadonlySet<string>;
  /** The origin its url must still have once filled, when a secret goes into it. */
  origin?: string;
};

function secretsForEntry(
  server: string,
  entry: Record<string, unknown>,
  origin: McpServerOrigin,
  values: ScopeValues,
  bindings: { records: McpSecretOrigins; consoleNames: ReadonlySet<string> },
  scope: McpResolveScope,
): EntrySecrets {
  const names = new Set(Object.keys(values.secrets));
  const declared = scope.kind === "stage" ? new Set(scope.secrets) : undefined;
  const own = origin === "console" ? mcpEntryOrigin(server, entry, values.secrets, values.env) : undefined;
  const env: NodeJS.ProcessEnv = { ...values.env };
  const refused = new Set<string>();
  let used = false;
  for (const name of mcpSecretReferences(entry)) {
    if (!names.has(name) || (declared !== undefined && !declared.has(name))) continue;
    const record = bindings.records[name];
    // A stage's own grant still fills a secret that is no console server's.
    const allowed = origin === "console"
      ? own !== undefined && record === own
      : declared !== undefined && record === undefined && !bindings.consoleNames.has(name);
    if (allowed) {
      env[name] = values.secrets[name];
      used = true;
    } else {
      refused.add(name);
    }
  }
  return { env, refused, ...(used && own !== undefined ? { origin: own } : {}) };
}

/**
 * A console entry's `oauth` with the console secrets it names filled, by the origin rule alone: the Host itself sends
 * them, so a stage need not list them. Any other `${NAME}` is left as it is.
 */
function fillSignInSecrets(
  oauth: Record<string, unknown>,
  server: string,
  entry: Record<string, unknown>,
  values: ScopeValues,
  records: McpSecretOrigins,
  stageId: string | undefined,
): unknown {
  const own = mcpEntryOrigin(server, entry, values.secrets, values.env);
  return interpolateDeep(oauth, (text) => text.replace(INTERPOLATION_TOKEN, (match, inner: string) => {
    const name = inner.split(":-")[0]!;
    if (!Object.hasOwn(values.secrets, name)) return match;
    const allowed = own !== undefined && records[name] === own;
    return interpolateString(match, allowed ? { [name]: values.secrets[name] } : {}, server, stageId, new Set([name]));
  }));
}

export type ResolveStageMcpOptions = {
  /** Setup an earlier attempt of the run recorded, by server name. */
  pinnedSetups?: Readonly<Record<string, McpSetup>>;
  projectRoot: string;
  allowlist?: readonly string[];
  /** Stage env for the project-only and stage scopes; agent/probe/validate do not read it as a secret source. */
  env: NodeJS.ProcessEnv;
  /** Host env that STAGEFLOW_MCP_ENV_ALLOW may draw from (agent/probe scopes). Defaults to process.env. */
  hostEnv?: NodeJS.ProcessEnv;
  stageId?: string;
  bindingKind?: "repository" | "checkout" | "none";
  trustWorkspaceConfig?: string[];
  /** Host project root used for trust_workspace_config allowlist matching. */
  trustProjectRoot?: string;
  /** When true, .mcp.json is treated as workspace-sourced. */
  workspaceSourced?: boolean;
  /** Merge console-saved servers and fill `${VAR}` by the scope's rules. Omit for project-only. */
  scope?: McpResolveScope;
};

export async function resolveStageMcpServers(
  options: ResolveStageMcpOptions,
): Promise<ResolvedMcpServers> {
  return (await resolveStageMcpServersDetailed(options)).servers;
}

/**
 * How a catalog entry launches or connects, before `${VAR}` interpolation, so a retry can
 * tell whether it still goes to the same place. `env` and `headers` are never part of it.
 */
export type McpSetup = {
  /** Hash of the command, or of the url without userinfo and query. */
  target: string;
  /** Hash of `args` with recognised tokens masked, so rotating one is not a change. */
  argsHash: string;
  cwd?: string;
};

export type StageMcpResolution = {
  servers: ResolvedMcpServers;
  origins: Record<string, McpServerOrigin>;
  setups?: Record<string, McpSetup>;
};

function mcpTarget(entry: Record<string, unknown>): string {
  let target = typeof entry.command === "string" ? entry.command : String(entry.url);
  if (typeof entry.url === "string") {
    try {
      const url = new URL(entry.url);
      target = `${url.origin}${url.pathname}`;
    } catch {
      // A url written as a variable stays as authored.
    }
  }
  return sha256Hex(target);
}

function mcpSetupOf(entry: Record<string, unknown>): McpSetup {
  // Pattern masking only: known secrets differ between processes and would change the hash.
  const { args } = redact({ args: Array.isArray(entry.args) ? entry.args : [] });
  const cwd = typeof entry.cwd === "string" ? { cwd: entry.cwd } : {};
  return {
    target: mcpTarget(entry),
    argsHash: sha256Hex(JSON.stringify(args)),
    ...redact(cwd, { namedSecrets: getNamedSecrets() }),
  };
}

/**
 * Check the server's current entry against what the run recorded. Current credentials are
 * only sent to the command, url and args the run started with.
 */
function applyPinnedSetup(
  name: string,
  entry: Record<string, unknown>,
  pinned: McpSetup,
): Record<string, unknown> {
  const current = mcpSetupOf(entry);
  const changed =
    current.target !== pinned.target
      ? "command or url"
      : current.argsHash !== pinned.argsHash
        ? "args"
        : undefined;
  if (changed !== undefined) {
    throw new StageMcpError(
      `MCP server "${name}" has different ${changed} than when this run started. Restore them and retry, or start a new run.`,
      "mcp_setup_changed",
    );
  }
  const next = { ...entry };
  if (pinned.cwd !== undefined && !pinned.cwd.includes("[redacted")) next.cwd = pinned.cwd;
  else if (pinned.cwd === undefined) delete next.cwd;
  return next;
}

export type { FrozenHostLoginServer } from "./hostLoginMcp.js";

export type HostLoginPartitionOptions = {
  bindingKind?: "repository" | "checkout" | "none";
  workspaceSourced?: boolean;
};

function scopeForResolve(options: ResolveStageMcpOptions): McpResolveScope | undefined {
  if (options.workspaceSourced === true || options.bindingKind === "repository") return undefined;
  return options.scope;
}

function assertRemoteOnly(name: string, entry: Record<string, unknown>, filled: boolean): void {
  const reason = hostOwnerOnlyReason(entry, filled);
  if (reason !== undefined) throw new StageMcpError(hostOwnerOnlyMessage(name, reason), "capability_disabled");
}

function assertNoLocalTools(name: string, entry: Record<string, unknown>, filled: boolean): void {
  const reason = noLocalToolsReason(entry, filled);
  if (reason !== undefined) {
    throw new StageMcpError(`MCP server "${name}" ${reason}, and this Host does not offer local_tool_servers`, "capability_disabled");
  }
}

/** Binds what is still unbound, on this first use. Nothing to bind when no secret can be filled. */
async function secretOriginsOrThrow(values: ScopeValues): Promise<McpSecretOrigins> {
  if (Object.keys(values.secrets).length === 0) return {};
  try {
    return await bindMcpSecretOrigins(values.secrets, values.env);
  } catch (err) {
    if (isMcpHostFailure(err)) throw new StageMcpError(err.message, err.code);
    throw err;
  }
}

export async function resolveStageMcpServersDetailed(
  options: ResolveStageMcpOptions,
): Promise<StageMcpResolution> {
  const allowlist = options.allowlist ?? [];
  if (allowlist.length === 0) return { servers: {}, origins: {} };
  if (options.workspaceSourced === true) {
    const { decideWorkspaceConfigTrust } = await import("./configOrigin.js");
    const decision = decideWorkspaceConfigTrust({
      bindingKind: options.bindingKind ?? "none",
      projectRoot: options.trustProjectRoot ?? options.projectRoot,
      trustWorkspaceConfig: options.trustWorkspaceConfig,
      source: "workspace",
    });
    if (!decision.allow) {
      throw new StageMcpError(
        decision.message ?? "untrusted_config_origin",
        "untrusted_config_origin",
      );
    }
  }
  const scope = scopeForResolve(options);
  const catalog = await loadMcpCatalog(options.projectRoot, scope ? { scope } : {});
  assertMcpAllowlistKnown(catalog.servers, allowlist);
  const values: ScopeValues = scope
    ? await valuesForScope(scope, options.env, options.hostEnv ?? process.env)
    : { env: isConfinedOwner() ? stagePaths(options.env) : options.env, secrets: {} };
  const consoleServers = Object.fromEntries(
    Object.entries(catalog.servers).filter(([name]) => catalog.origins[name] === "console"),
  );
  const bindings = {
    records: await secretOriginsOrThrow(values),
    consoleNames: new Set(Object.values(consoleServers).flatMap((entry) => [...mcpSecretReferences(entry)])),
  };
  const servers: ResolvedMcpServers = {};
  const origins: Record<string, McpServerOrigin> = {};
  const setups: Record<string, McpSetup> = {};
  // An owner other than the Host's owner reaches URL servers only, whoever saved the entry.
  const remoteOnly = scope?.kind !== "validate" && isConfinedOwner();
  const localToolsOff = scope?.kind !== "validate" && !isCapabilityEnabled("local_tool_servers");
  for (const name of allowlist) {
    const current = catalog.servers[name]!;
    origins[name] = catalog.origins[name] ?? "project";
    if (remoteOnly) assertRemoteOnly(name, current, false);
    assertEntryShape(name, current);
    const pinned = options.pinnedSetups?.[name];
    const entry = pinned !== undefined ? applyPinnedSetup(name, current, pinned) : current;
    setups[name] = mcpSetupOf(entry);
    if (localToolsOff) {
      if (isLocalToolServerEntry(entry)) {
        throw new StageMcpError(
          `MCP server "${name}" starts a local command, and this Host does not offer local_tool_servers`,
          "capability_disabled",
        );
      }
      assertNoLocalTools(name, entry, false);
    }
    const passed = remoteOnly
      ? remoteOnlyFields(entry, mcpSignInsInStore())
      : localToolsOff ? withoutCommandAndEnvFields(entry) : entry;
    const own = scope
      ? secretsForEntry(name, passed, origins[name]!, values, bindings, scope)
      : { env: values.env, refused: new Set<string>() };
    const isUrl = typeof passed.url === "string";
    // A URL entry gets its secrets in its url, headers and sign-in fields only.
    const fillOf: FieldFill = (key) => {
      const takesSecrets = !isUrl || (URL_SECRET_FIELDS as readonly string[]).includes(key);
      return (text) =>
        interpolateString(text, takesSecrets ? own.env : values.env, name, options.stageId, own.refused);
    };
    servers[name] = interpolateServer(passed, fillOf, name, options.projectRoot);
    if (scope && scope.kind !== "validate" && isUrl && origins[name] === "console" && isPlainObject(passed.oauth)) {
      servers[name]!.oauth = fillSignInSecrets(passed.oauth, name, passed, values, bindings.records, options.stageId);
    }
    authored.set(servers[name]!, entry);
    if (localToolsOff && !remoteOnly) {
      // With local tools off the adapter gets no `${NAME}` to fill, so the scope's rules hold for these too.
      for (const field of ADAPTER_FILLED_FIELDS) {
        const value = servers[name]![field];
        if (value !== undefined) servers[name]![field] = interpolateDeep(value, fillOf(field));
      }
    }
    if (isUrl && own.origin !== undefined && !urlMatchesBinding(String(servers[name]!.url), own.origin)) {
      throw new StageMcpError(
        `Unresolved MCP catalog variable in "url" for server "${name}": the filled url leaves the server its console secrets belong to`,
        "unresolved_var",
      );
    }
    // Again on the filled values: a secret may hold what the entry did not.
    if (remoteOnly) assertRemoteOnly(name, servers[name]!, true);
    if (localToolsOff) assertNoLocalTools(name, servers[name]!, true);
    if (scope?.kind !== "validate") assertResolvedUrlSafe(name, servers[name]!);
  }
  return { servers, origins, setups };
}

function hasResolvedAuthorization(entry: ResolvedMcpServerConfig): boolean {
  const headers = entry.headers;
  if (headers === null || typeof headers !== "object" || Array.isArray(headers)) return false;
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === "authorization" && typeof value === "string" && value.trim() !== "") {
      return true;
    }
  }
  return false;
}

function isHttpMcpUrl(url: string): boolean {
  try {
    const protocol = new URL(url).protocol;
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}

/** A "!command" value is the worker's to run: sent from here, the server would receive the command line itself. */
const isCommandValue = (value: unknown): boolean =>
  typeof value === "string" && value.startsWith("!") && !value.startsWith("!!");

function stringHeaders(entry: ResolvedMcpServerConfig): Record<string, string> {
  if (!isPlainObject(entry.headers)) return {};
  return Object.fromEntries(
    Object.entries(entry.headers).filter(
      (header): header is [string, string] =>
        typeof header[1] === "string" && !isCommandValue(header[1]) && header[0].toLowerCase() !== "authorization",
    ),
  );
}

/**
 * Whether a console URL server with no `Authorization` header is one to sign in to. A stored sign-in says so;
 * otherwise the server is asked once, without a sign-in, and a 401 means it is. With no answer, an entry with no headers of its own is taken for one to sign in to,
 * so a server never signed in to is not reported ready.
 */
async function signsIn(name: string, url: string, entry: ResolvedMcpServerConfig): Promise<boolean> {
  if ((await mcpStoredGrantStatus(name, url)) !== "not_authenticated") return true;
  const headers = stringHeaders(entry);
  // The server cannot be asked without the header a command makes, so only a declared sign-in counts.
  if (isPlainObject(entry.headers) && Object.values(entry.headers).some(isCommandValue)) {
    return entry.auth === "oauth" || isPlainObject(entry.oauth);
  }
  return (await mcpServerAsksForSignIn(url, headers)) ?? Object.keys(headers).length === 0;
}

export type HostLoginPartition = {
  hostLogin: readonly FrozenHostLoginServer[];
  worker: ResolvedMcpServers;
  /**
   * Worker servers with a credential that would be the Host's to call if they signed in. The Claude backend cannot
   * remove that credential from tool results, so it refuses them.
   */
  claudeRefused: readonly string[];
};

/** The worker signs in to nothing, so a client secret the console keeps does not go to it. */
async function withoutClientSecret(entry: ResolvedMcpServerConfig): Promise<ResolvedMcpServerConfig> {
  if (!isPlainObject(entry.oauth) || typeof entry.oauth.clientSecret !== "string") return entry;
  if (!Object.values(await hostSecretsOrThrow()).includes(entry.oauth.clientSecret)) return entry;
  const { clientSecret: _secret, ...oauth } = entry.oauth;
  return { ...entry, oauth };
}

/**
 * Which servers the Host calls for a stage (those to sign in to) and which the stage worker connects to itself. A
 * stage, the parent that forked it and preflight all ask here, so they agree.
 */
export async function partitionHostLogin(
  resolution: StageMcpResolution,
  options: HostLoginPartitionOptions = {},
): Promise<HostLoginPartition> {
  const claudeRefused: string[] = [];
  const hostLogin: FrozenHostLoginServer[] = [];
  const worker: ResolvedMcpServers = {};
  // An owner with no stored sign-in connects like any server that needs none, with the headers it declares.
  const blocked =
    options.workspaceSourced === true ||
    options.bindingKind === "repository" ||
    !ownerHasStoredSignIns(requestOwnerOrLocal());
  for (const [name, entry] of Object.entries(resolution.servers)) {
    const url = typeof entry.url === "string" ? entry.url : undefined;
    const hostLoginServer =
      !blocked &&
      resolution.origins[name] === "console" &&
      url !== undefined &&
      isHttpMcpUrl(url) &&
      !hasResolvedAuthorization(entry);
    if (hostLoginServer && url !== undefined && (await signsIn(name, url, entry))) {
      const headers = stringHeaders(entry);
      hostLogin.push(Object.freeze({
        name,
        url,
        ...(Object.keys(headers).length > 0 ? { headers } : {}),
        ...(isPlainObject(entry.oauth) ? { oauth: entry.oauth } : {}),
      }));
    } else {
      worker[name] = resolution.origins[name] === "console" ? await withoutClientSecret(entry) : entry;
      if (hostLoginServer && mcpUrlServerCarriesCredential(entry, Object.values(await hostSecretsOrThrow()))) {
        claudeRefused.push(name);
      }
    }
  }
  return { hostLogin: Object.freeze(hostLogin), worker, claudeRefused: Object.freeze(claudeRefused) };
}
