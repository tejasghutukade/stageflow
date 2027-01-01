import { existsSync, rmSync } from "node:fs";
import path from "node:path";
import { Effect } from "effect";
import { STAGEFLOW_MCP_SERVER_NAME } from "../agent/claudeTools.js";
import { mcpCatalogFile } from "./fileHostConfigStore.js";
import { hostConfigStore, hostConfigStoreInjected } from "./hostConfigSelection.js";
import { isHostConfigConflict } from "./hostConfigStore.js";
import { KeyedMutex } from "../effect/keyedMutex.js";
import { runEffect } from "../effect/runEffect.js";
import {
  bindUnrecordedSecrets,
  clearUnrecordedSecrets,
  isBoundToServerName,
  mcpEntryOrigin,
  mcpSecretReferences,
  originsNaming,
  type McpSecretOrigins,
} from "./mcpSecretOrigins.js";
import { getRequestOwner, isConfinedOwner } from "../owner/context.js";
import type { OwnerScope } from "../owner/ownerScope.js";
import { globalStageflowHome } from "../project/globalHome.js";
import { isForeverDeniedSecret, isProviderOrCloudName, MCP_GRANT_KEY_PREFIX } from "../runtime/stageEnvironment.js";
import {
  mcpSecretsFilePath,
} from "../secrets/fileSecretSource.js";
import { hostSecretSource, secretSourceInjected } from "../secrets/hostSecretSource.js";
import { MAX_MCP_SECRET_BYTES, MCP_SECRET_NAME } from "../secrets/secretRules.js";
import { SecretSourceError, type SecretSource } from "../secrets/secretSource.js";
import { mcpToolPinKey, type McpServerPins, type McpToolPins } from "./mcpToolPins.js";
import {
  assertSafeMcpUrl,
  extractSecrets,
  McpUrlPolicyError,
} from "./mcpRedaction.js";

/**
 * Host-level MCP state:
 * - console servers, one list per owner (the `mcp` key of the Host's configuration; by default the local owner's
 *   `$STAGEFLOW_HOME/mcp/.mcp.json`), merged over the project `.mcp.json`. The same file records the origin each
 *   secret belongs to (`secretOrigins`, see `mcpSecretOrigins.ts`)
 * - the MCP secrets file under `secrets/` (via the secret source) — write-only values that fill `${VAR}` in those configs
 */

export type HostMcpError = Error & {
  code: "invalid_server" | "invalid_secret" | "reserved_name";
};

function hostError(code: HostMcpError["code"], message: string): HostMcpError {
  return Object.assign(new Error(message), { code }) as HostMcpError;
}

/**
 * A host-state file exists but cannot be trusted (unparseable, wrong shape, unreadable). It is
 * never read as empty and never overwritten: the owner has to fix or remove the file.
 */
export class McpHostStateError extends Error {
  readonly code = "host_state_corrupt" as const;
  readonly file: string;
  constructor(file: string, detail: string) {
    super(
      `MCP host state file "${file}" ${detail}. Fix or remove it; nothing was changed.`,
    );
    this.name = "McpHostStateError";
    this.file = file;
  }
}

/** The Host's injected secret source failed. Nothing is wrong on disk, and a retry may work. */
export class McpSecretStoreError extends Error {
  readonly code = "secret_store_unavailable" as const;
  constructor() {
    super("The Host's secret source could not be read. Nothing was changed; try again.");
    this.name = "McpSecretStoreError";
  }
}

/** The console's server list could not be read or saved in the Host's config store. */
export class McpConfigStoreError extends Error {
  constructor(readonly code: "config_store_unavailable" | "config_conflict") {
    super(
      code === "config_conflict"
        ? "The console MCP servers changed while saving. Nothing was changed; try again."
        : "The Host's config store could not be reached. Nothing was changed; try again.",
    );
    this.name = "McpConfigStoreError";
  }
}

export type McpHostFailure = McpHostStateError | McpSecretStoreError | McpConfigStoreError;

/** Host MCP state could not be read, so it must not be taken for empty. */
export function isMcpHostFailure(err: unknown): err is McpHostFailure {
  return err instanceof McpHostStateError || err instanceof McpSecretStoreError || err instanceof McpConfigStoreError;
}

export const MCP_HOST_FAILURE_STATUS: Record<McpHostFailure["code"], number> = {
  host_state_corrupt: 409,
  secret_store_unavailable: 503,
  config_store_unavailable: 503,
  config_conflict: 409,
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The local owner's console servers file. Another owner's is under `owners/<digest>/`. */
export function hostMcpCatalogPath(home: string = globalStageflowHome()): string {
  return path.join(home, "mcp", ".mcp.json");
}

type McpSecretsCall = { secrets: SecretSource; owner: OwnerScope };

function mcpSecrets(home: string, source?: SecretSource, owner?: OwnerScope): McpSecretsCall {
  return {
    secrets: source ?? hostSecretSource(home),
    owner: owner ?? getRequestOwner(),
  };
}

const catalogLocks = new KeyedMutex();

/**
 * One change at a time per home: a server and the secrets it names are saved together. The owner is read before
 * waiting, since a waiter may be resumed in another request's async context.
 */
function withCatalogLock<T>(home: string, work: (owner: OwnerScope) => Promise<T>): Promise<T> {
  const owner = getRequestOwner();
  return runEffect(
    catalogLocks.withLock(path.resolve(home), Effect.tryPromise({ try: () => work(owner), catch: (cause) => cause as Error })),
  );
}

/** The MCP secrets could not be read: the file is corrupt, or an injected secret source failed. */
export function unreadableMcpSecrets(home: string): McpHostFailure {
  if (secretSourceInjected()) return new McpSecretStoreError();
  return new McpHostStateError(
    mcpSecretsFilePath(home),
    "is not a JSON object of secret names to values",
  );
}

/** Reads through the secret source; an unreadable or malformed file is a McpHostStateError, never empty. */
async function readableMcpSecrets<T>(
  home: string,
  read: (call: McpSecretsCall) => Promise<T>,
  source?: SecretSource,
  owner?: OwnerScope,
): Promise<T> {
  try {
    return await read(mcpSecrets(home, source, owner));
  } catch (err) {
    if (err instanceof SecretSourceError && err.code === "SECRET_STORAGE_FAILED") throw unreadableMcpSecrets(home);
    // The secret files keep console secrets for the local owner only, so another owner has none.
    if (err instanceof SecretSourceError && err.code === "SECRET_OWNER_UNSUPPORTED") {
      throw hostError("invalid_secret", "This Host keeps no console secrets for your owner. Use a ${NAME} placeholder or a project .mcp.json.");
    }
    throw err;
  }
}

/** Checks the file can be trusted before any change, so a write failure is not reported as corruption. */
async function changeMcpSecrets<T>(
  home: string,
  change: (call: McpSecretsCall) => Promise<T>,
  source: SecretSource | undefined,
  owner: OwnerScope,
): Promise<T> {
  await readableMcpSecrets(home, (call) => call.secrets.list(call.owner, "mcp"), source, owner);
  return change(mcpSecrets(home, source, owner));
}

type HostMcpCatalog = {
  text: string | undefined;
  servers: Record<string, Record<string, unknown>>;
  secretOrigins: McpSecretOrigins;
  toolPins: McpToolPins;
};

const configOf = (home: string) => hostConfigStore({ cwd: home, home });

async function readCatalog(home: string, owner: OwnerScope): Promise<HostMcpCatalog> {
  const file = hostConfigStoreInjected() ? "mcp" : mcpCatalogFile(home, owner);
  let text: string | undefined;
  try {
    text = await configOf(home).get(owner, "mcp");
  } catch (err) {
    if (hostConfigStoreInjected()) throw new McpConfigStoreError("config_store_unavailable");
    throw new McpHostStateError(file, `could not be read (${(err as NodeJS.ErrnoException).code ?? "error"})`);
  }
  if (text === undefined) return { text, servers: {}, secretOrigins: {}, toolPins: {} };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    throw new McpHostStateError(file, "is not valid JSON");
  }
  if (!isPlainObject(parsed) || !isPlainObject(parsed.mcpServers)) {
    throw new McpHostStateError(file, "does not have an mcpServers object");
  }
  const out: Record<string, Record<string, unknown>> = {};
  for (const [name, entry] of Object.entries(parsed.mcpServers)) {
    if (name === STAGEFLOW_MCP_SERVER_NAME) continue;
    if (!isPlainObject(entry)) {
      throw new McpHostStateError(file, `has a non-object entry for "${name}"`);
    }
    out[name] = entry;
  }
  const records = parsed.secretOrigins ?? {};
  if (!isPlainObject(records) || Object.values(records).some((v) => v !== null && typeof v !== "string")) {
    throw new McpHostStateError(file, "has a secretOrigins that is not a map of secret names to origins");
  }
  const toolPins = parsed.toolPins ?? {};
  if (!isPlainObject(toolPins) || Object.values(toolPins).some((v) => !isPlainObject(v))) {
    throw new McpHostStateError(file, "has a toolPins that is not a map of server names to objects");
  }
  return {
    text,
    servers: out,
    secretOrigins: { ...records } as McpSecretOrigins,
    toolPins: { ...toolPins } as McpToolPins,
  };
}

/** Servers the console saved for `owner` (default: the request's). None = empty; a corrupt list throws McpHostStateError. */
export async function readHostMcpServers(
  home: string = globalStageflowHome(),
  owner: OwnerScope = getRequestOwner(),
): Promise<Record<string, Record<string, unknown>>> {
  return (await readCatalog(home, owner)).servers;
}

/**
 * Reads the list, applies `change` and saves it over what was read. A list that changed in between is read again, so
 * a save and a removal that cross do not undo each other. `change` returns false to leave the file alone.
 */
async function changeHostMcpServers(
  home: string,
  owner: OwnerScope,
  change: (
    servers: Record<string, Record<string, unknown>>,
    secretOrigins: McpSecretOrigins,
    toolPins: McpToolPins,
  ) => boolean,
): Promise<boolean> {
  for (let attempt = 1; ; attempt += 1) {
    const { text, servers, secretOrigins, toolPins } = await readCatalog(home, owner);
    if (!change(servers, secretOrigins, toolPins)) return false;
    const body = {
      mcpServers: servers,
      ...(Object.keys(secretOrigins).length > 0 ? { secretOrigins } : {}),
      ...(Object.keys(toolPins).length > 0 ? { toolPins } : {}),
    };
    try {
      await configOf(home).put(owner, "mcp", `${JSON.stringify(body, null, 2)}\n`, { expected: text });
      return true;
    } catch (err) {
      if (isHostConfigConflict(err)) {
        if (attempt < 5) continue;
        throw new McpConfigStoreError("config_conflict");
      }
      if (hostConfigStoreInjected()) throw new McpConfigStoreError("config_store_unavailable");
      throw err;
    }
  }
}

/** `owner`'s console servers and the tool records kept beside them. */
export async function readMcpToolState(
  home: string = globalStageflowHome(),
  owner: OwnerScope = getRequestOwner(),
): Promise<{ servers: Record<string, Record<string, unknown>>; toolPins: McpToolPins }> {
  const { servers, toolPins } = await readCatalog(home, owner);
  return { servers, toolPins };
}

/** Saves `change`'s record for one server. It gets the record as saved now; returning it unchanged writes nothing. */
export async function changeMcpToolPins(
  key: string,
  change: (current: McpServerPins | undefined) => McpServerPins,
  home: string = globalStageflowHome(),
): Promise<McpServerPins> {
  return withCatalogLock(home, async (owner) => {
    let saved: McpServerPins = {};
    await changeHostMcpServers(home, owner, (_servers, _origins, toolPins) => {
      const current = Object.hasOwn(toolPins, key) ? toolPins[key] : undefined;
      saved = change(current);
      if (JSON.stringify(current) === JSON.stringify(saved)) return false;
      toolPins[key] = saved;
      return true;
    });
    return saved;
  });
}

/** The key the tool records of server `name` are kept under. `entry` is the server as it is connected. */
export function mcpServerPinKey(
  name: string,
  entry: Record<string, unknown> | undefined,
  consoleServers: Record<string, unknown>,
): string {
  return mcpToolPinKey(name, entry, Object.hasOwn(consoleServers, name));
}

/**
 * The origin each console secret of `owner` belongs to. A secret without a record (one saved before origins were
 * recorded, or set before its server was saved) is bound here, on first use, to the console entries that name it.
 * `env` fills the url variables that are not secrets.
 */
export async function bindMcpSecretOrigins(
  secrets: Readonly<Record<string, string>>,
  env: NodeJS.ProcessEnv,
  home: string = globalStageflowHome(),
): Promise<McpSecretOrigins> {
  return withCatalogLock(home, async (owner) => {
    let { secretOrigins } = await readCatalog(home, owner);
    await changeHostMcpServers(home, owner, (servers, records) => {
      secretOrigins = records;
      return bindUnrecordedSecrets(servers, records, secrets, env);
    });
    return secretOrigins;
  });
}

/** The recorded origins as they are; binds nothing. */
export async function readMcpSecretOrigins(home: string = globalStageflowHome()): Promise<McpSecretOrigins> {
  return (await readCatalog(home, getRequestOwner())).secretOrigins;
}

/** What fills the url variables of an entry at save time: only what the Host owner's agents could read. */
function bindingEnv(owner: OwnerScope): NodeJS.ProcessEnv {
  if (isConfinedOwner(owner)) return {};
  return Object.fromEntries(mcpEnvAllowNames().map((name) => [name, process.env[name]]));
}

/** Host env names an owner explicitly lets agents and probes use to fill `${NAME}`. */
export const MCP_ENV_ALLOW = "STAGEFLOW_MCP_ENV_ALLOW";

export function mcpEnvAllowNames(env: NodeJS.ProcessEnv = process.env): string[] {
  const raw = env[MCP_ENV_ALLOW];
  if (raw === undefined || raw.trim() === "") return [];
  return raw
    .split(",")
    .map((n) => n.trim())
    .filter((n) => n.length > 0 && !isForeverDeniedSecret(n));
}

const SERVER_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const PLACEHOLDER = /\$\{([^}]*)\}/g;

export function assertServerName(name: string): void {
  if (name === STAGEFLOW_MCP_SERVER_NAME) {
    throw hostError("reserved_name", `"${name}" is reserved`);
  }
  if (!SERVER_NAME.test(name)) {
    throw hostError(
      "invalid_server",
      "Server name must be 1-64 letters, digits, '.', '_' or '-'",
    );
  }
}

/**
 * Other tools write remote servers as `serverUrl` / `httpUrl` and mark the transport with `type`.
 * Map those onto our shape: `url`, plus `httpTransport: "sse"` only when SSE is asked for
 * (streamable HTTP is the default and falls back to SSE by itself).
 */
export function normaliseSnippet(entry: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...entry };
  for (const alias of ["serverUrl", "httpUrl"]) {
    if (out.url === undefined && typeof out[alias] === "string") out.url = out[alias];
    delete out[alias];
  }
  const kind = out.type ?? out.transport;
  delete out.type;
  delete out.transport;
  if (kind !== undefined) {
    if (kind === "sse") out.httpTransport = "sse";
    else if (kind === "http" || kind === "streamable-http" || kind === "streamableHttp") {
      if (out.httpTransport === undefined) out.httpTransport = "streamable-http";
    } else if (kind !== "stdio") {
      throw hostError("invalid_server", `Unsupported server type "${String(kind)}" (use stdio, http or sse)`);
    }
  }
  return out;
}

export function validateServerEntry(name: string, rawEntry: unknown): Record<string, unknown> {
  assertServerName(name);
  if (!isPlainObject(rawEntry)) {
    throw hostError("invalid_server", `Server "${name}" must be an object`);
  }
  const entry = normaliseSnippet(rawEntry);
  const hasCommand = Object.hasOwn(entry, "command");
  const hasUrl = Object.hasOwn(entry, "url");
  if (hasCommand === hasUrl) {
    throw hostError(
      "invalid_server",
      `Server "${name}" needs exactly one of "command" (stdio) or "url" (http)`,
    );
  }
  const text = (key: string): string | undefined => {
    const v = entry[key];
    if (v === undefined) return undefined;
    if (typeof v !== "string" || v.trim().length === 0) {
      throw hostError("invalid_server", `"${key}" must be a non-empty string`);
    }
    return v;
  };
  const out: Record<string, unknown> = {};
  if (hasCommand) out.command = text("command");
  if (hasUrl) {
    const url = text("url")!;
    if (!/^(?:https?:\/\/|\$\{)/i.test(url)) {
      throw hostError("invalid_server", `"url" must start with http:// or https://`);
    }
    try {
      assertSafeMcpUrl(url);
    } catch (err) {
      if (err instanceof McpUrlPolicyError) throw hostError("invalid_server", err.message);
      throw err;
    }
    out.url = url;
    const transport = entry.httpTransport;
    if (transport !== undefined) {
      if (transport !== "sse" && transport !== "streamable-http") {
        throw hostError("invalid_server", `"httpTransport" must be "sse" or "streamable-http"`);
      }
      // Streamable HTTP is the default; only SSE needs to be spelled out.
      if (transport === "sse") out.httpTransport = "sse";
    }
  } else if (entry.httpTransport !== undefined) {
    throw hostError("invalid_server", `"httpTransport" only applies to url servers`);
  }
  if (entry.args !== undefined) {
    if (!Array.isArray(entry.args) || entry.args.some((a) => typeof a !== "string")) {
      throw hostError("invalid_server", `"args" must be an array of strings`);
    }
    out.args = entry.args;
  }
  for (const key of ["env", "headers"] as const) {
    const bag = entry[key];
    if (bag === undefined) continue;
    if (!isPlainObject(bag) || Object.values(bag).some((v) => typeof v !== "string")) {
      throw hostError("invalid_server", `"${key}" must map names to strings`);
    }
    if (key === "env" && hasUrl) {
      throw hostError("invalid_server", `"env" only applies to stdio servers`);
    }
    if (key === "headers" && hasCommand) {
      throw hostError("invalid_server", `"headers" only applies to http servers`);
    }
    out[key] = { ...bag };
  }
  const cwd = text("cwd");
  if (cwd !== undefined) out.cwd = cwd;
  if (hasUrl && entry.oauth !== undefined) out.oauth = validateOAuth(name, entry.oauth);
  const names = (value: unknown): value is string[] => Array.isArray(value) && value.every((v) => typeof v === "string");
  for (const key of ["includeTools", "excludeTools"] as const) {
    if (entry[key] === undefined) continue;
    if (!names(entry[key])) throw hostError("invalid_server", `"${key}" must be an array of tool names`);
    out[key] = entry[key];
  }
  if (entry.approveTools !== undefined) {
    if (typeof entry.approveTools !== "boolean" && !names(entry.approveTools)) {
      throw hostError("invalid_server", `"approveTools" must be true, false or an array of tool names`);
    }
    out.approveTools = entry.approveTools;
  }
  if (entry.exposeResources !== undefined) {
    if (typeof entry.exposeResources !== "boolean") {
      throw hostError("invalid_server", `"exposeResources" must be true or false`);
    }
    out.exposeResources = entry.exposeResources;
  }
  assertPlaceholderNamesAllowed(name, out);
  return out;
}

const OAUTH_TEXT_FIELDS = [
  "clientId", "clientSecret", "clientMetadataUrl", "scope", "redirectUri", "clientName", "clientUri", "logoUri",
  "authServerMetadataUrl",
] as const;

/** An entry's `oauth` block: the settings the MCP adapter reads. An empty value is none. */
function validateOAuth(name: string, raw: unknown): false | Record<string, unknown> | undefined {
  if (raw === false) return false;
  if (!isPlainObject(raw)) throw hostError("invalid_server", `"oauth" must be an object or false`);
  const out: Record<string, unknown> = {};
  for (const key of OAUTH_TEXT_FIELDS) {
    const value = raw[key];
    if (value === undefined || value === "") continue;
    if (typeof value !== "string") throw hostError("invalid_server", `"oauth.${key}" must be a string`);
    out[key] = key === "clientSecret" ? value : value.trim();
  }
  if (raw.grantType !== undefined) {
    if (raw.grantType !== "authorization_code" && raw.grantType !== "client_credentials") {
      throw hostError("invalid_server", `"oauth.grantType" must be "authorization_code" or "client_credentials"`);
    }
    out.grantType = raw.grantType;
  }
  if (raw.authorizationParams !== undefined) {
    const params = raw.authorizationParams;
    if (!isPlainObject(params) || Object.values(params).some((value) => typeof value !== "string")) {
      throw hostError("invalid_server", `"oauth.authorizationParams" must map names to strings`);
    }
    out.authorizationParams = { ...params };
  }
  if (typeof raw.skipIssuerMetadataValidation === "boolean") {
    out.skipIssuerMetadataValidation = raw.skipIssuerMetadataValidation;
  }
  if (out.clientSecret !== undefined && out.clientId === undefined) {
    throw hostError("invalid_server", `Server "${name}" has a client secret and no client id`);
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Every `${NAME}` / `${NAME:-x}` name in an entry, in order of appearance. */
function placeholderNames(entry: Record<string, unknown>): string[] {
  const found = new Set<string>();
  const scan = (value: unknown): void => {
    if (typeof value !== "string") return;
    for (const m of value.matchAll(PLACEHOLDER)) {
      const inner = (m[1] ?? "").split(":-")[0] ?? "";
      if (MCP_SECRET_NAME.test(inner)) found.add(inner);
    }
  };
  scan(entry.command);
  scan(entry.url);
  scan(entry.cwd);
  if (Array.isArray(entry.args)) entry.args.forEach(scan);
  for (const key of ["env", "headers", "oauth"]) {
    const bag = entry[key];
    if (isPlainObject(bag)) Object.values(bag).forEach(scan);
  }
  const params = isPlainObject(entry.oauth) ? entry.oauth.authorizationParams : undefined;
  if (isPlainObject(params)) Object.values(params).forEach(scan);
  return [...found];
}

/**
 * A server entry may not ask for the Host's own credentials: control tokens (forever denied) or
 * provider/cloud credentials, unless the owner put the name in STAGEFLOW_MCP_ENV_ALLOW.
 */
function assertPlaceholderNamesAllowed(server: string, entry: Record<string, unknown>): void {
  const allowed = new Set(mcpEnvAllowNames());
  for (const name of placeholderNames(entry)) {
    if (isForeverDeniedSecret(name)) {
      throw hostError("invalid_server", `Server "${server}" uses \${${name}}, which can never be provided to an MCP server`);
    }
    if (isProviderOrCloudName(name) && !allowed.has(name)) {
      throw hostError(
        "invalid_server",
        `Server "${server}" uses \${${name}}, a provider or cloud credential name. Use a different variable name, or list it in ${MCP_ENV_ALLOW} to allow it.`,
      );
    }
  }
}

function secretNameFor(
  key: string,
  server: string,
  value: string,
  existing: Record<string, string>,
): string {
  const serverPart = server.toUpperCase().replace(/[^A-Z0-9]/g, "_");
  // `Authorization` says nothing about which service the token is for.
  const base =
    key.toLowerCase() === "authorization"
      ? `${serverPart}_TOKEN`
      : key === "clientSecret"
      ? `${serverPart}_CLIENT_SECRET`
      : key.toUpperCase().replace(/[^A-Z0-9_]/g, "_").replace(/^(\d)/, "_$1") || "SECRET";
  const prefixed = `${server.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_${base}`;
  const free = (candidate: string): boolean => existing[candidate] === undefined || existing[candidate] === value;
  for (const candidate of [base, prefixed]) {
    if (isForeverDeniedSecret(candidate) || isProviderOrCloudName(candidate)) continue;
    if (free(candidate)) return candidate;
  }
  let n = 2;
  while (!free(`${prefixed}_${n}`)) n += 1;
  return `${prefixed}_${n}`;
}

/** Placeholders (`${NAME}`) without a `:-default`, in the order they appear. */
export function requiredVars(entry: Record<string, unknown>): string[] {
  const found = new Set<string>();
  const scan = (value: unknown): void => {
    if (typeof value !== "string") return;
    for (const m of value.matchAll(PLACEHOLDER)) {
      const inner = m[1] ?? "";
      if (MCP_SECRET_NAME.test(inner)) found.add(inner);
    }
  };
  scan(entry.command);
  scan(entry.url);
  scan(entry.cwd);
  if (Array.isArray(entry.args)) entry.args.forEach(scan);
  for (const key of ["env", "headers"]) {
    const bag = entry[key];
    if (isPlainObject(bag)) Object.values(bag).forEach(scan);
  }
  return [...found];
}

export type SaveServerResult = {
  name: string;
  /** Names of secrets created from literal tokens in the pasted config. */
  secretsStored: string[];
};

/**
 * Save one server. Literal tokens in env, headers, url (query/userinfo) and args are moved into the
 * secrets store and replaced with `${NAME}`, so the catalog file never holds a secret.
 *
 * Both files are read first (a corrupt one aborts before anything is written). The secrets file is
 * written before the catalog and put back if the catalog write fails.
 */
export async function saveHostMcpServer(
  name: string,
  entry: unknown,
  home: string = globalStageflowHome(),
  source?: SecretSource,
  /** `tokenHeader`: a header of the entry whose value is a token, whatever it looks like. */
  options: { tokenHeader?: string } = {},
): Promise<SaveServerResult> {
  const validated = validateServerEntry(name, entry);
  return withCatalogLock(home, (owner) => saveServerLocked(name, validated, home, source, owner, options.tokenHeader));
}

async function saveServerLocked(
  name: string,
  validated: Record<string, unknown>,
  home: string,
  source: SecretSource | undefined,
  owner: OwnerScope,
  tokenHeader: string | undefined,
): Promise<SaveServerResult> {
  const secrets = await readMcpSecrets(home, source, owner);
  const env = bindingEnv(owner);
  /** Records what was saved before, then unbinds what this save moves to another origin. */
  const rebind = (servers: Record<string, Record<string, unknown>>, records: McpSecretOrigins, entry: Record<string, unknown>) => {
    bindUnrecordedSecrets(servers, records, secrets, env);
    const previous = servers[name];
    if (previous === undefined) return;
    const before = mcpEntryOrigin(name, previous, secrets, env);
    if (before === undefined) {
      // Saved again with the same url, what it still names can be bound once that url can be told.
      const kept = entry.url === previous.url ? mcpSecretReferences(entry) : new Set<string>();
      clearUnrecordedSecrets([...mcpSecretReferences(previous)].filter((n) => !kept.has(n)), records, secrets);
      return;
    }
    if (before === mcpEntryOrigin(name, entry, secrets, env)) return;
    const others = Object.fromEntries(Object.entries(servers).filter(([other]) => other !== name));
    for (const secretName of mcpSecretReferences(previous)) {
      if (records[secretName] !== before || originsNaming(secretName, others, secrets, env).has(before)) continue;
      records[secretName] = null;
    }
  };
  // Fails before anything is written when the catalog is corrupt.
  const current = await readCatalog(home, owner);
  rebind(current.servers, current.secretOrigins, validated);
  const origin = mcpEntryOrigin(name, validated, secrets, env);
  // A name that belongs to another origin is taken, even for the same value.
  const taken = { ...secrets };
  for (const [secretName, record] of Object.entries(current.secretOrigins)) {
    if (record !== null && record !== origin && Object.hasOwn(secrets, secretName)) taken[secretName] = "";
  }
  const { entry: stored, secrets: pending } = extractSecrets(
    validated,
    (key, value, used) => secretNameFor(key, name, value, used),
    taken,
    tokenHeader,
  );
  for (const secretName of Object.keys(pending)) assertUsableSecret(secretName, pending[secretName]!);
  // Read again right before writing: a server removed while the secrets were stored stays removed.
  const writeServer = () => changeHostMcpServers(home, owner, (servers, records, toolPins) => {
    rebind(servers, records, stored);
    const previous = Object.hasOwn(servers, name) ? servers[name] : undefined;
    if (previous === undefined) {
      // A server added now: its tools are asked about until someone allows them, and it offers no resources.
      toolPins[name] = { initial: "ask" };
      servers[name] = { exposeResources: false, ...stored };
    } else {
      // A save that says nothing of the tool rules keeps them.
      const kept = ["includeTools", "excludeTools", "approveTools", "exposeResources"]
        .filter((key) => previous[key] !== undefined)
        .map((key) => [key, previous[key]]);
      servers[name] = { ...Object.fromEntries(kept), ...stored };
    }
    // A literal value was entered for this server.
    const bound = mcpEntryOrigin(name, stored, { ...secrets, ...pending }, env);
    for (const secretName of Object.keys(pending)) {
      if (bound !== undefined) records[secretName] = bound;
    }
    return true;
  });
  const names = Object.keys(pending);
  if (names.length === 0) {
    await writeServer();
    return { name, secretsStored: [] };
  }
  const secretsFile = mcpSecretsFilePath(home);
  const hadSecretsFile = existsSync(secretsFile);
  await changeMcpSecrets(
    home,
    ({ secrets: store }) =>
      store.setMany(owner, "mcp", names.map((secretName) => ({ name: secretName, value: pending[secretName]! }))),
    source,
    owner,
  );
  try {
    await writeServer();
  } catch (err) {
    try {
      // No file even now means the secrets went to an injected source, which is undone like a file that was there.
      if (!hadSecretsFile && existsSync(secretsFile)) {
        rmSync(secretsFile, { force: true });
      } else {
        await changeMcpSecrets(
          home,
          ({ secrets: store }) =>
            store.setMany(
              owner,
              "mcp",
              names.map((secretName) => ({ name: secretName, value: secrets[secretName] ?? null })),
            ),
          source,
          owner,
        );
      }
    } catch {
      /* best effort: the original error is the one to report */
    }
    throw err;
  }
  return { name, secretsStored: names };
}

export async function removeHostMcpServer(
  name: string,
  home: string = globalStageflowHome(),
): Promise<boolean> {
  const owner = getRequestOwner();
  // Bound before the entry goes, so a server saved later cannot take its secrets over. An unreadable secret
  // source fails the removal: nothing could be bound.
  const secrets = await readMcpSecrets(home, undefined, owner);
  return changeHostMcpServers(home, owner, (servers, records, toolPins) => {
    if (!Object.hasOwn(servers, name)) return false;
    delete toolPins[name];
    bindUnrecordedSecrets(servers, records, secrets, bindingEnv(owner));
    clearUnrecordedSecrets(mcpSecretReferences(servers[name]!), records, secrets);
    delete servers[name];
    for (const [secretName, record] of Object.entries(records)) {
      if (record !== null && isBoundToServerName(record, name)) records[secretName] = null;
    }
    return true;
  });
}

/** Pull `{ name: entry }` out of pasted JSON: a full `.mcp.json`, a bare map, or `{ mcpServers }`. */
export function parsePastedMcpJson(raw: unknown): Record<string, unknown> {
  if (!isPlainObject(raw)) {
    throw hostError("invalid_server", "Pasted JSON must be an object");
  }
  const inner = isPlainObject(raw.mcpServers) ? raw.mcpServers : raw;
  if (Object.hasOwn(inner, "command") || Object.hasOwn(inner, "url")) {
    throw hostError(
      "invalid_server",
      'Wrap a single server as { "mcpServers": { "name": { … } } } so it has a name',
    );
  }
  if (Object.keys(inner).length === 0) {
    throw hostError("invalid_server", "No servers found in the pasted JSON");
  }
  return inner;
}

export async function readMcpSecrets(
  home: string = globalStageflowHome(),
  source?: SecretSource,
  owner?: OwnerScope,
): Promise<Record<string, string>> {
  const none: Record<string, string> = {};
  return readableMcpSecrets(
    home,
    async (call) => {
      const out: Record<string, string> = {};
      for (const name of await call.secrets.list(call.owner, "mcp")) {
        if (name.startsWith(MCP_GRANT_KEY_PREFIX)) continue;
        const value = await call.secrets.get(call.owner, "mcp", name);
        // Deleted between the list and the read.
        if (value !== undefined) out[name] = value;
      }
      return out;
    },
    source,
    owner,
  ).catch((err: unknown) => {
    if ((err as Partial<HostMcpError>).code === "invalid_secret") return none;
    throw err;
  });
}

function assertUsableSecret(name: string, value: string): void {
  if (!MCP_SECRET_NAME.test(name) || isForeverDeniedSecret(name)) {
    throw hostError("invalid_secret", `"${name}" is not a usable secret name`);
  }
  if (value.length === 0 || Buffer.byteLength(value) > MAX_MCP_SECRET_BYTES) {
    throw hostError("invalid_secret", "Secret value must be 1 byte to 16 KB");
  }
}

export async function setMcpSecret(
  name: string,
  value: string,
  home: string = globalStageflowHome(),
  source?: SecretSource,
): Promise<void> {
  assertUsableSecret(name, value);
  await withCatalogLock(home, async (owner) => {
    await bindBeforeSecretChange(home, owner, source);
    await changeMcpSecrets(home, ({ secrets }) => secrets.set(owner, "mcp", name, value), source, owner);
    const secrets = await readMcpSecrets(home, source, owner);
    const env = bindingEnv(owner);
    await changeHostMcpServers(home, owner, (servers, records) => {
      const entered = enterSecretAgain(name, servers, records, secrets, env);
      const cleared = clearMovedUrlBindings(name, servers, records, secrets, env);
      return entered || cleared;
    });
  });
}

/** A secret may be a server's url: what is not bound yet is bound to where its server is before the value changes. */
async function bindBeforeSecretChange(home: string, owner: OwnerScope, source: SecretSource | undefined): Promise<void> {
  const secrets = await readMcpSecrets(home, source, owner);
  await changeHostMcpServers(home, owner, (servers, records) =>
    bindUnrecordedSecrets(servers, records, secrets, bindingEnv(owner)),
  );
}

/** The new value of `name` may be a url on another origin: the other secrets bound through it must be entered again. */
function clearMovedUrlBindings(
  name: string,
  servers: Record<string, Record<string, unknown>>,
  records: McpSecretOrigins,
  secrets: Record<string, string>,
  env: NodeJS.ProcessEnv,
): boolean {
  let changed = false;
  for (const [other, record] of Object.entries(records)) {
    if (other === name || !record?.startsWith("url:")) continue;
    if (originsNaming(other, servers, secrets, env).has(record)) continue;
    records[other] = null;
    changed = true;
  }
  return changed;
}

/** A value was entered by hand: bind it to the entries that name it now, keeping a binding one of them still has. */
function enterSecretAgain(
  name: string,
  servers: Record<string, Record<string, unknown>>,
  records: McpSecretOrigins,
  secrets: Record<string, string>,
  env: NodeJS.ProcessEnv,
): boolean {
  const record = records[name];
  const naming = originsNaming(name, servers, secrets, env);
  if (typeof record === "string" && (naming.size === 0 || naming.has(record))) return false;
  const [origin, ...others] = naming;
  // Servers that disagree: it stays to be entered again, once only one origin names it.
  if (others.length > 0) records[name] = null;
  else if (origin !== undefined) records[name] = origin;
  // No server names it: one did, so it does not become a plain stage secret.
  else if (record === null && naming.size > 0) delete records[name];
  else return false;
  return true;
}

export async function deleteMcpSecret(
  name: string,
  home: string = globalStageflowHome(),
  source?: SecretSource,
): Promise<boolean> {
  if (name.startsWith(MCP_GRANT_KEY_PREFIX)) return false;
  return withCatalogLock(home, async (owner) => {
    await bindBeforeSecretChange(home, owner, source);
    const deleted = await changeMcpSecrets(
      home,
      async ({ secrets }) => {
        if (!(await secrets.has(owner, "mcp", name))) return false;
        await secrets.delete(owner, "mcp", name);
        return true;
      },
      source,
      owner,
    );
    if (deleted) {
      await changeHostMcpServers(home, owner, (_servers, records) => {
        if (!Object.hasOwn(records, name)) return false;
        delete records[name];
        return true;
      });
    }
    return deleted;
  });
}

/** Secret names only; values never leave the store through the API. */
export async function listMcpSecretNames(
  home: string = globalStageflowHome(),
  source?: SecretSource,
): Promise<string[]> {
  const names = await readableMcpSecrets(home, ({ secrets, owner }) => secrets.list(owner, "mcp"), source);
  return names.filter((name) => !name.startsWith(MCP_GRANT_KEY_PREFIX)).sort();
}
