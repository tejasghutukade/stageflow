import { getRequestOwner, runWithOwner } from "../owner/context.js";
import { LOCAL_OWNER, sameOwner, type OwnerScope } from "../owner/ownerScope.js";
import { requestOwnerOrLocal } from "./fileHostConfigStore.js";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, linkSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import type { OAuthClientProvider } from "@modelcontextprotocol/client";
import { globalStageflowHome } from "../project/globalHome.js";
import {
  canReceiveTokens,
  endpointsMatch,
  errorCodes,
  isMcpConnectFailure,
  issuersMatch,
  LOOPBACK_HOSTS,
  revokeAtServer,
  WIDER_SCOPE_ATTEMPTS,
  words,
  type McpGrantTokens,
  type McpOAuthStatus,
  type McpRevocation,
} from "./mcpSignIns/shared.js";
import { hostSecretSource } from "../secrets/hostSecretSource.js";
import { McpGrantStoreError } from "./mcpGrantStore.js";
import { mcpSignInSettings, withHostSignInSettings } from "./mcpSignInSettings.js";
import { mcpGrantStore } from "./mcpGrantStoreSelection.js";
import { McpGrantUnreadableError } from "./mcpSignIns/envelope.js";
import {
  createStoredSignIns,
  type McpEntryTools,
  type McpRefreshOutcome,
  type McpSignInServer,
  type StoredSignIns,
} from "./mcpSignIns/storedSignIns.js";
import { assertServerName, MCP_HOST_FAILURE_STATUS, readMcpSecrets } from "./mcpHostCatalog.js";
import { discoverMcpAuthorization, type McpAuthorization, type McpDiscoveryOptions } from "./mcpOAuthDiscovery.js";
import { assertSafeMcpUrl, collectSecretValues, McpUrlPolicyError, oauthDefinition, scrubText } from "./mcpRedaction.js";
import {
  loadMcpCatalog,
  resolveStageMcpServers,
  StageMcpError,
} from "./resolveStageMcpServers.js";

/**
 * OAuth sign-in for remote MCP servers.
 *
 * With no grant store it runs through pi-mcp-adapter's own flow. With `stores.mcpGrants` every function here goes to
 * `mcpSignIns/storedSignIns.ts` instead, and none of the files below is read or written.
 *
 * Tokens live in the adapter's encrypted-file store under the Host's Pi agent dir
 * (`$STAGEFLOW_HOME/agent/mcp-oauth-encrypted`) and are keyed by a Host-generated key, so it works
 * in a container with no OS keyring. The adapter refuses a symlinked store. A pipeline stage does
 * not receive that store. The host calls a signed-in console server on the stage's behalf.
 */

export const OAUTH_FILE_KEY_ENV = "PI_MCP_ADAPTER_OAUTH_FILE_KEY";
export const MCP_AUTH_CACHE_DISABLE_ENV = "PI_MCP_ADAPTER_DISABLE_AUTH_CACHE";

export { discoverMcpAuthorization };
export { errorCodes, isMcpConnectFailure, type McpSignInServer, type McpGrantTokens, type McpOAuthStatus, type McpRevocation };

export const CLIENT_NAME = "Stageflow";
const CLIENT_URI = "https://github.com/tejasghutukade/stageflow";

/** What a failed stage or agent call says about a dead grant. */
export function reconnectNeededMessage(name: string): string {
  return `Reconnect needed: the sign-in to MCP server "${name}" no longer works. Sign in again in Settings.`;
}

/** What a call refused for a missing scope says. */
export function insufficientScopeMessage(name: string): string {
  return `MCP server "${name}" asks for wider access. To grant it, sign out of "${name}" in Settings and sign in again.`;
}

export type McpOAuthErrorCode =
  | "not_found"
  | "not_http"
  | "store_unavailable"
  | "flow_failed"
  | "invalid_input"
  | "blocked_url"
  | "host_state_corrupt"
  | "secret_store_unavailable"
  | "config_store_unavailable"
  | "config_conflict"
  | "local_owner_only"
  | "client_required";

/** HTTP status for each OAuth error code; the routes use this one table. */
export const MCP_OAUTH_HTTP_STATUS: Record<McpOAuthErrorCode, number> = {
  not_found: 404,
  not_http: 400,
  flow_failed: 400,
  invalid_input: 400,
  blocked_url: 400,
  store_unavailable: 500,
  local_owner_only: 403,
  client_required: 400,
  ...MCP_HOST_FAILURE_STATUS,
};

/** Whether sign-ins live in an injected grant store rather than the adapter's files. */
export function mcpSignInsInStore(): boolean {
  return mcpGrantStore() !== undefined;
}

/**
 * A grant store keeps each owner's sign-ins apart. The files are kept by server name on this Host's disk, and each owner
 * names its own servers, so there only the local owner signs in or uses a stored sign-in. Another owner gives its server
 * a secret in a header.
 */
export function ownerHasStoredSignIns(owner: OwnerScope): boolean {
  return mcpSignInsInStore() || sameOwner(owner, LOCAL_OWNER);
}

const ownsSignIns = (): boolean => ownerHasStoredSignIns(getRequestOwner());

function assertOwnsSignIns(): void {
  if (!ownsSignIns()) {
    throw new McpOAuthError("Only the local owner can sign in to an MCP server on this Host. Send a token in a header instead.", "local_owner_only");
  }
}

export class McpOAuthError extends Error {
  readonly code: McpOAuthErrorCode;
  /** With `client_required`: the address to register with the provider. */
  readonly returnAddress: string | undefined;
  constructor(message: string, code: McpOAuthErrorCode, returnAddress?: string) {
    super(message);
    this.name = "McpOAuthError";
    this.code = code;
    this.returnAddress = returnAddress;
  }
}

export function oauthKeyPath(home: string = globalStageflowHome()): string {
  return path.join(home, "secrets", "mcp-oauth.key");
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function readKeyWithRetry(file: string): string {
  for (let i = 0; i < 20; i += 1) {
    const value = readFileSync(file, "utf8").trim();
    if (value !== "") return value;
    sleepSync(25);
  }
  throw new Error(`OAuth key file "${file}" is empty; remove it so a new key can be generated`);
}

/**
 * Make the Host's file key available to the adapter, creating it on first use. The key is written
 * to a private tmp file and linked into place, so a concurrent reader never sees a half-written key.
 */
export function ensureOAuthFileKey(home: string = globalStageflowHome()): void {
  if ((process.env[OAUTH_FILE_KEY_ENV] ?? "").trim() !== "") return;
  const file = oauthKeyPath(home);
  if (!existsSync(file)) {
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    try {
      writeFileSync(tmp, `${randomBytes(32).toString("base64")}\n`, { mode: 0o600, flag: "wx" });
      linkSync(tmp, file);
    } catch (err) {
      // Another process linked its key first; read theirs.
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    } finally {
      try {
        unlinkSync(tmp);
      } catch {
        /* already gone */
      }
    }
  }
  process.env[OAUTH_FILE_KEY_ENV] = readKeyWithRetry(file);
}

/** Everything the adapter needs before it can read or write OAuth tokens in this process. */
export function prepareMcpOAuth(): void {
  process.env[MCP_AUTH_CACHE_DISABLE_ENV] = "1";
  // A grant store needs no key file.
  if (mcpSignInsInStore()) return;
  ensureOAuthFileKey(globalStageflowHome());
}

/** Encrypted-file reads follow `PI_CODING_AGENT_DIR`. Without it the adapter uses the OS keyring. */
export function useHostMcpGrantEnv(): void {
  process.env[MCP_AUTH_CACHE_DISABLE_ENV] = "1";
  if ((process.env.PI_CODING_AGENT_DIR ?? "").trim() === "") {
    process.env.PI_CODING_AGENT_DIR = path.join(globalStageflowHome(), "agent");
  }
  prepareMcpOAuth();
}

type AuthFlowModule = {
  startAuth: (
    serverName: string,
    serverUrl: string,
    definition?: Record<string, unknown>,
    options?: Record<string, unknown>,
  ) => Promise<{ authorizationUrl: string }>;
  completeAuthFromInput: (
    serverName: string,
    input: string,
    options?: Record<string, unknown>,
  ) => Promise<McpOAuthStatus>;
  getAuthStatus: (serverName: string, options?: Record<string, unknown>) => Promise<McpOAuthStatus>;
  removeAuth: (serverName: string, options?: Record<string, unknown>) => Promise<void>;
  extractOAuthConfig: (definition: Record<string, unknown>) => Record<string, unknown>;
};

type StoredGrantTokens = McpGrantTokens & { scope?: string; issuer?: string };

type GrantProvider = OAuthClientProvider & { deactivate: () => void };

type AdapterBundle = {
  flow: AuthFlowModule;
  beginOAuthRevocation: (serverName: string) => () => void;
  getAuthEntry: (
    serverName: string,
    options?: { credentialStore?: "encrypted-file" },
  ) => { serverUrl?: string; clientInfo?: { clientId: string; clientSecret?: string }; tokens?: StoredGrantTokens } | undefined;
  updateTokens: (
    serverName: string,
    tokens: StoredGrantTokens,
    serverUrl: string,
    options: { credentialStore: "encrypted-file" },
  ) => void;
  getAuthForUrl: (
    serverName: string,
    serverUrl: string,
    options?: { credentialStore?: "encrypted-file" },
  ) => { tokens?: McpGrantTokens } | undefined;
  resolveOAuthHeaders: (values: Record<string, string>) => Headers;
  resolveCommandSecret: McpEntryTools["resolveCommandSecret"];
  McpOAuthProvider: new (
    serverName: string,
    serverUrl: string,
    config: Record<string, unknown>,
    callbacks: { onRedirect: (authorizationUrl: URL) => Promise<void> },
    storageOptions: { credentialStore: "encrypted-file" },
  ) => GrantProvider;
};

let cachedBundle: Promise<AdapterBundle> | undefined;

/**
 * The adapter only exports token reads publicly; the interactive flow lives in an internal module.
 * It is loaded by path behind this one function, and `tests/mcp.oauth.flow.test.ts` fails if the
 * names we rely on go away.
 */
async function loadBundle(): Promise<AdapterBundle> {
  cachedBundle ??= (async () => {
    const require = createRequire(import.meta.url);
    const pkgDir = path.dirname(require.resolve("pi-mcp-adapter/oauth"));
    const { createJiti } = await import("jiti/static");
    const jiti = createJiti(import.meta.url, {
      fsCache: path.join(globalStageflowHome(), "cache", "jiti"),
    });
    const [flow, auth, provider, authFetch, utils] = await Promise.all([
      jiti.import(path.join(pkgDir, "mcp-auth-flow.ts")) as Promise<AuthFlowModule>,
      jiti.import(path.join(pkgDir, "mcp-auth.ts")) as Promise<Pick<AdapterBundle, "beginOAuthRevocation" | "getAuthEntry" | "getAuthForUrl" | "updateTokens">>,
      jiti.import(path.join(pkgDir, "mcp-oauth-provider.ts")) as Promise<Pick<AdapterBundle, "McpOAuthProvider">>,
      jiti.import(path.join(pkgDir, "mcp-auth-fetch.ts")) as Promise<Pick<AdapterBundle, "resolveOAuthHeaders">>,
      jiti.import(path.join(pkgDir, "utils.ts")) as Promise<Pick<AdapterBundle, "resolveCommandSecret">>,
    ]);
    return {
      flow,
      beginOAuthRevocation: auth.beginOAuthRevocation,
      getAuthEntry: auth.getAuthEntry,
      getAuthForUrl: auth.getAuthForUrl,
      updateTokens: auth.updateTokens,
      McpOAuthProvider: provider.McpOAuthProvider,
      resolveOAuthHeaders: authFetch.resolveOAuthHeaders,
      resolveCommandSecret: utils.resolveCommandSecret,
    };
  })();
  try {
    return await cachedBundle;
  } catch (err) {
    cachedBundle = undefined;
    throw err;
  }
}

async function loadFlow(): Promise<AuthFlowModule> {
  return (await loadBundle()).flow;
}

export async function loadMcpOAuthAdapter(): Promise<AdapterBundle> {
  useHostMcpGrantEnv();
  return loadBundle();
}

export function resetMcpOAuthFlowCacheForTests(): void {
  cachedBundle = undefined;
}

const DEFAULT_CALLBACK_PORT = 19876;

function callbackPort(): number {
  const port = Number(process.env.MCP_OAUTH_CALLBACK_PORT);
  return Number.isInteger(port) && port > 0 && port <= 65535 ? port : DEFAULT_CALLBACK_PORT;
}

/** Where a sign-in returns unless an entry says otherwise. */
function mcpSignInReturnAddress(): string {
  return mcpSignInSettings().returnAddress ?? `http://localhost:${callbackPort()}/callback`;
}

/** The server offers no way to register: a person has to bring a client id. */
function cannotRegister(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if (/does not support dynamic client registration/i.test(err.message)) return true;
  const status = /Dynamic Client Registration rejected \(HTTP (\d+)\)/.exec(err.message)?.[1];
  return status !== undefined && status.startsWith("4") && status !== "429";
}

function clientRequired(name: string, definition: Record<string, unknown>): McpOAuthError {
  const oauth = (definition.oauth || {}) as { redirectUri?: unknown; grantType?: unknown };
  const returnAddress = oauth.grantType === "client_credentials"
    ? undefined
    : typeof oauth.redirectUri === "string" ? oauth.redirectUri.replace("{port}", String(callbackPort())) : mcpSignInReturnAddress();
  return new McpOAuthError(
    `MCP server "${name}" does not register clients by itself. Register an app at its provider` +
      `${returnAddress === undefined ? "" : ` with the return address ${returnAddress}`}, then save its client id and secret for "${name}" ` +
      `(for a server from .mcp.json, set oauth.clientId and oauth.clientSecret in its entry).`,
    "client_required",
    returnAddress,
  );
}

/** The sign-ins of `owner` in the grant store, or undefined when they are files. */
function storedSignIns(owner: OwnerScope): StoredSignIns | undefined {
  const store = mcpGrantStore();
  if (store === undefined) return undefined;
  return createStoredSignIns({
    store,
    secrets: hostSecretSource(),
    owner,
    clientName: CLIENT_NAME,
    clientUri: CLIENT_URI,
    callbackPort: callbackPort(),
    tools: async () => {
      const bundle = await loadBundle();
      return {
        extractOAuthConfig: bundle.flow.extractOAuthConfig,
        resolveOAuthHeaders: bundle.resolveOAuthHeaders,
        resolveCommandSecret: bundle.resolveCommandSecret,
      };
    },
  });
}

function storeFailure(err: unknown): McpOAuthError | undefined {
  if (err instanceof McpGrantStoreError) return new McpOAuthError(`The MCP sign-in store failed (${err.code})`, "store_unavailable");
  if (err instanceof McpGrantUnreadableError) return new McpOAuthError(err.message, "store_unavailable");
  return undefined;
}

/** A new access token for a sign-in in the grant store, in place of `rejected`. */
export async function refreshStoredMcpGrant(server: McpSignInServer, rejected?: string): Promise<McpRefreshOutcome> {
  return (await storedSignIns(getRequestOwner())?.refresh(server, rejected)) ?? "needs_auth";
}

/** Whether a connection to this server carries a sign-in from the grant store. */
export async function storedMcpSignsIn(server: McpSignInServer): Promise<boolean> {
  return (await storedSignIns(getRequestOwner())?.signsIn(server)) ?? false;
}

/** The token to send to a server whose sign-in is in the grant store. */
export async function storedMcpTokens(server: McpSignInServer): Promise<McpGrantTokens | undefined> {
  return storedSignIns(getRequestOwner())?.tokens(server);
}

const STORAGE = { authStorageOptions: { credentialStore: "encrypted-file" } } as const;

const grantTails = new Map<string, Promise<void>>();

function grantAccount(name: string): string {
  return `sha256-${createHash("sha256").update(name, "utf8").digest("hex")}`;
}

function grantLockRoot(name: string): string {
  return path.join(globalStageflowHome(), "mcp-oauth-locks", grantAccount(name));
}

function grantCredentialsPath(name: string): string {
  const agent = (process.env.PI_CODING_AGENT_DIR ?? "").trim();
  return path.join(agent, "mcp-oauth-encrypted", grantAccount(name), "credentials.json");
}

function signInBindingPath(name: string): string {
  return path.join(grantLockRoot(name), "signin.json");
}

function epochPath(name: string): string {
  return path.join(grantLockRoot(name), "epoch");
}

function reconnectPath(name: string): string {
  return path.join(grantLockRoot(name), "reconnect");
}

/** Scope a server asked for and was not granted, to request at the next sign-in. Kept across a sign-out. */
function widerScopePath(name: string): string {
  return path.join(grantLockRoot(name), "scope");
}

/** Digests of the refresh tokens a grant has had since its sign-in. */
function priorTokensPath(name: string): string {
  return path.join(grantLockRoot(name), "prior-tokens");
}

function writeGrantNote(file: string, text: string): void {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, text, { mode: 0o600 });
}

function removeIfPresent(file: string): void {
  try {
    unlinkSync(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
}

function readIfPresent(file: string): string {
  try {
    return readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw err;
  }
}

export function isMcpReconnectNeeded(name: string): boolean {
  return existsSync(reconnectPath(name));
}

export function markMcpReconnectNeeded(name: string): void {
  writeGrantNote(reconnectPath(name), new Date().toISOString());
}

type WiderScope = { url: string; scope: string; asked: number };

/** The note for the server at `url`. One written for another address is no longer wanted. */
function readWiderScope(name: string, url: string): WiderScope | undefined {
  try {
    const note = JSON.parse(readIfPresent(widerScopePath(name))) as Partial<WiderScope>;
    if (typeof note.url !== "string" || typeof note.scope !== "string" || !endpointsMatch(note.url, url)) return undefined;
    return { url, scope: note.scope, asked: Number(note.asked) || 0 };
  } catch {
    return undefined;
  }
}

/** Remember what a `403 insufficient_scope` asked for, beside what the grant already has. */
export async function noteMcpInsufficientScope(name: string, url: string, required: string | undefined): Promise<void> {
  if (words(required).length === 0) return;
  const stored = storedSignIns(getRequestOwner());
  if (stored) return stored.noteInsufficientScope(name, url, required);
  let granted: string | undefined;
  try {
    const entry = (await loadBundle()).getAuthEntry(name, STORAGE.authStorageOptions);
    if (entry?.serverUrl !== undefined && endpointsMatch(entry.serverUrl, url)) granted = entry.tokens?.scope;
  } catch {
    granted = undefined;
  }
  const scope = new Set([...words(readWiderScope(name, url)?.scope), ...words(granted), ...words(required)]);
  writeGrantNote(widerScopePath(name), JSON.stringify({ url, scope: [...scope].join(" "), asked: 0 }));
}

/** The noted scope for one more sign-in attempt. */
function takeWiderScope(name: string, url: string): string[] {
  const note = readWiderScope(name, url);
  if (note === undefined || note.asked >= WIDER_SCOPE_ATTEMPTS) {
    removeIfPresent(widerScopePath(name));
    return [];
  }
  writeGrantNote(widerScopePath(name), JSON.stringify({ ...note, asked: note.asked + 1 }));
  return words(note.scope);
}

const tokenDigest = (token: string): string => createHash("sha256").update(token, "utf8").digest("hex");

function priorTokenDigests(name: string): string[] {
  return readIfPresent(priorTokensPath(name)).split("\n").filter(Boolean);
}

/**
 * Record the refresh token a grant holds, before a request that may replace it: a caller that read it earlier is then
 * still known to be this grant's. Call under the grant lock.
 */
export async function rememberMcpRefreshToken(name: string, url: string): Promise<void> {
  const token = (await readMcpGrantTokens(name, url))?.refreshToken;
  if (token === undefined) return;
  // The grant being refreshed is this server's; a record left from another one goes.
  if (readSignInBinding(name, url) === undefined) removeIfPresent(signInBindingPath(name));
  const digest = tokenDigest(token);
  const prior = priorTokenDigests(name).filter((item) => item !== digest);
  writeGrantNote(priorTokensPath(name), [...prior, digest].slice(-5).join("\n"));
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function acquireGrantFileLock(name: string): Promise<void> {
  const root = grantLockRoot(name);
  await mkdir(root, { recursive: true, mode: 0o700 });
  const lock = path.join(root, "lock");
  // Longer than the 30 s a holder's token request may take.
  const deadline = Date.now() + 45_000;
  for (;;) {
    try {
      await mkdir(lock, { mode: 0o700 });
      await writeFile(path.join(lock, "pid"), String(process.pid), { mode: 0o600 });
      return;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      let holder = 0;
      try {
        holder = Number.parseInt(await readFile(path.join(lock, "pid"), "utf8"), 10);
      } catch {
        holder = 0;
      }
      if (holder > 0 && holder !== process.pid && !pidAlive(holder)) {
        await rm(lock, { recursive: true, force: true });
        continue;
      }
      if (Date.now() >= deadline) throw new Error(`timed out waiting for the MCP grant lock for ${name}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
}

async function releaseGrantFileLock(name: string): Promise<void> {
  await rm(path.join(grantLockRoot(name), "lock"), { recursive: true, force: true });
}

/** One lock per server, shared by every host process on this data directory. */
export async function withMcpGrantLock<T>(serverName: string, fn: () => Promise<T>): Promise<T> {
  const key = grantLockRoot(serverName);
  const prev = grantTails.get(key) ?? Promise.resolve();
  const run = prev.then(async () => {
    await acquireGrantFileLock(serverName);
    try {
      return await fn();
    } finally {
      await releaseGrantFileLock(serverName);
    }
  });
  grantTails.set(key, run.then(() => undefined, () => undefined));
  return run;
}

export function resetMcpGrantLocksForTests(): void {
  grantTails.clear();
}

function unlinkGrantFiles(name: string): void {
  unlinkSync(grantCredentialsPath(name));
}

function unlinkGrantFilesSafe(name: string): void {
  try {
    unlinkGrantFiles(name);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  removeIfPresent(signInBindingPath(name));
  removeIfPresent(reconnectPath(name));
  removeIfPresent(priorTokensPath(name));
}

function bumpGrantEpoch(name: string): void {
  const root = grantLockRoot(name);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  writeFileSync(epochPath(name), randomBytes(8).toString("hex"), { mode: 0o600 });
}

export function readMcpGrantEpoch(name: string): string {
  try {
    return readFileSync(epochPath(name), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw err;
  }
}

/** A refresh that wrote after sign-out started drops that write. */
export function discardMcpGrantIfRevoked(name: string, epoch: string): void {
  if (readMcpGrantEpoch(name) === epoch) return;
  unlinkGrantFilesSafe(name);
}

export async function readMcpGrantTokens(name: string, url: string): Promise<McpGrantTokens | undefined> {
  if (!ownsSignIns()) return undefined;
  if (mcpSignInsInStore()) return storedMcpTokens({ name, url });
  useHostMcpGrantEnv();
  const entry = (await loadBundle()).getAuthForUrl(name, url, STORAGE.authStorageOptions);
  return entry?.tokens;
}

export async function mcpGrantSecretValues(name: string, url: string): Promise<string[]> {
  const values: string[] = [];
  const key = (process.env[OAUTH_FILE_KEY_ENV] ?? "").trim();
  if (key.length >= 8) values.push(key);
  try {
    const tokens = await readMcpGrantTokens(name, url);
    if (tokens?.accessToken && tokens.accessToken.length >= 8) values.push(tokens.accessToken);
    if (tokens?.refreshToken && tokens.refreshToken.length >= 8) values.push(tokens.refreshToken);
  } catch {
    return values;
  }
  return values;
}

/** Whether a credential file is kept under this server name. Reads no key and opens no connection. */
export function hasStoredMcpGrant(name: string): boolean {
  if (!ownerHasStoredSignIns(requestOwnerOrLocal())) return false;
  if ((process.env.PI_CODING_AGENT_DIR ?? "").trim() === "") {
    process.env.PI_CODING_AGENT_DIR = path.join(globalStageflowHome(), "agent");
  }
  return existsSync(grantCredentialsPath(name));
}

/** `hasStoredMcpGrant` for either kind of store. */
export async function hasStoredMcpSignIn(name: string, url?: string): Promise<boolean> {
  const stored = storedSignIns(requestOwnerOrLocal());
  return stored ? stored.hasGrant(name, url) : hasStoredMcpGrant(name);
}

/** Whether the server's grant was refused, so that a person has to sign in again. */
export async function mcpReconnectNeeded(name: string): Promise<boolean> {
  const stored = storedSignIns(requestOwnerOrLocal());
  if (stored) return (await stored.status(name)) === "reconnect_needed";
  return hasStoredMcpGrant(name) && isMcpReconnectNeeded(name);
}

/** `url` is the entry's, when the caller has it: a grant made for another server does not count. */
export async function mcpStoredGrantStatus(name: string, url?: string): Promise<McpOAuthStatus | "unavailable"> {
  const stored = storedSignIns(requestOwnerOrLocal());
  if (stored) return stored.status(name, url);
  // A status read also runs with no request (a library caller listing a catalog).
  if (!ownerHasStoredSignIns(requestOwnerOrLocal())) return "not_authenticated";
  if ((process.env.PI_CODING_AGENT_DIR ?? "").trim() === "") {
    process.env.PI_CODING_AGENT_DIR = path.join(globalStageflowHome(), "agent");
  }
  // No credential file means signed out. Do not create a key, refresh, or open a connection.
  if (!existsSync(grantCredentialsPath(name))) return "not_authenticated";
  if (isMcpReconnectNeeded(name)) return "reconnect_needed";
  useHostMcpGrantEnv();
  try {
    return await runWithOwner(requestOwnerOrLocal(), () => mcpOAuthStatus(name));
  } catch (err) {
    if (err instanceof McpOAuthError && err.code === "store_unavailable") return "unavailable";
    throw err;
  }
}

type SignInBinding = McpAuthorization & {
  /** The server the sign-in was made for. A record from an earlier release has none. */
  serverUrl?: string;
  /** The configured metadata address the sign-in used. */
  metadataUrl?: string;
  /** The configured `oauth.clientId` the sign-in used. */
  clientId?: string;
};

/**
 * The record of the sign-in to the server at `url`. One made for another server is not used. One with no server address
 * only restricts a refresh: nothing is sent to an address it names.
 */
function readSignInBinding(name: string, url: string): SignInBinding | undefined {
  try {
    const parsed = JSON.parse(readFileSync(signInBindingPath(name), "utf8")) as Partial<SignInBinding>;
    if (typeof parsed.issuer !== "string" || typeof parsed.tokenEndpoint !== "string") return undefined;
    if (parsed.serverUrl === undefined) return { issuer: parsed.issuer, tokenEndpoint: parsed.tokenEndpoint };
    return endpointsMatch(parsed.serverUrl, url) ? (parsed as SignInBinding) : undefined;
  } catch {
    return undefined;
  }
}

export async function mcpGrantRefreshAllowed(
  name: string,
  url: string,
  headers?: Readonly<Record<string, string>>,
): Promise<"ok" | "needs_auth" | "connect_failed"> {
  const binding = readSignInBinding(name, url);
  if (!binding) return "needs_auth";
  let discovered: McpAuthorization | undefined;
  try {
    discovered = await discoverMcpAuthorization(url, {
      ...(headers ? { headers } : {}),
      ...(binding.metadataUrl ? { metadataUrl: binding.metadataUrl } : {}),
    });
  } catch (err) {
    if (isMcpConnectFailure(err) || (err instanceof Error && err.name === "TimeoutError")) return "connect_failed";
    discovered = undefined;
  }
  if (!discovered) return "connect_failed";
  if (!issuersMatch(binding.issuer, discovered.issuer) || !endpointsMatch(binding.tokenEndpoint, discovered.tokenEndpoint)) {
    return "needs_auth";
  }
  return "ok";
}

async function rememberMcpGrantSignIn(
  name: string,
  url: string,
  options: McpDiscoveryOptions,
  clientId: string | undefined,
): Promise<boolean> {
  return withMcpGrantLock(name, async () => {
    if (!existsSync(grantCredentialsPath(name))) return false;
    let discovered: McpAuthorization | undefined;
    try {
      discovered = await discoverMcpAuthorization(url, options);
    } catch {
      discovered = undefined;
    }
    if (!discovered) return false;
    const { scopes: _scopes, ...bound } = discovered;
    writeGrantNote(
      signInBindingPath(name),
      JSON.stringify({
        ...bound,
        serverUrl: url,
        ...(options.metadataUrl ? { metadataUrl: options.metadataUrl } : {}),
        ...(clientId !== undefined ? { clientId } : {}),
      }),
    );
    removeIfPresent(priorTokensPath(name));
    removeIfPresent(reconnectPath(name));
    removeIfPresent(widerScopePath(name));
    return true;
  });
}

/** The token response the adapter is given for tokens another call has already fetched. */
export function mcpTokenResponse(tokens: McpGrantTokens): Response {
  const expiresIn = tokens.expiresAt !== undefined
    ? Math.max(1, Math.floor(tokens.expiresAt - Date.now() / 1000))
    : 3600;
  return new Response(JSON.stringify({
    access_token: tokens.accessToken,
    token_type: "Bearer",
    expires_in: expiresIn,
    ...(tokens.refreshToken !== undefined ? { refresh_token: tokens.refreshToken } : {}),
  }), { status: 200, headers: { "content-type": "application/json" } });
}

/** Errors after which the authorization server will not honour the grant again. */
const DEAD_GRANT_ERRORS = new Set(["invalid_grant", "invalid_client", "unauthorized_client"]);

/**
 * Mark the grant dead when the answer to a refresh says it is, unless a newer token has replaced the one posted.
 * Leaves the response readable.
 */
export async function noteMcpRefreshResponse(name: string, url: string, posted: string, response: Response): Promise<void> {
  if (response.status < 400 || response.status >= 500) return;
  let error: unknown;
  try {
    error = ((await response.clone().json()) as { error?: unknown }).error;
  } catch {
    return;
  }
  if (typeof error !== "string" || !DEAD_GRANT_ERRORS.has(error)) return;
  if ((await readMcpGrantTokens(name, url))?.refreshToken === posted) markMcpReconnectNeeded(name);
}

/**
 * The refresh of a grant the adapter runs itself, one at a time: under the grant lock, answered from the store when
 * another call has already replaced `posted`, and stored before the lock is released.
 */
export async function refreshMcpGrantOnce(
  name: string,
  url: string,
  posted: string,
  send: () => Promise<Response>,
): Promise<Response> {
  return withMcpGrantLock(name, async () => {
    const bundle = await loadMcpOAuthAdapter();
    const epoch = readMcpGrantEpoch(name);
    const current = bundle.getAuthForUrl(name, url, STORAGE.authStorageOptions)?.tokens;
    if (current?.refreshToken !== undefined && current.refreshToken !== posted) {
      // A token this grant never had gets the server's own answer, and nothing is stored.
      return priorTokenDigests(name).includes(tokenDigest(posted)) ? mcpTokenResponse(current) : send();
    }
    if (isMcpReconnectNeeded(name)) {
      return new Response(JSON.stringify({ error: "invalid_grant" }), {
        status: 400,
        headers: { "content-type": "application/json" },
      });
    }
    await rememberMcpRefreshToken(name, url);
    const response = await send();
    await noteMcpRefreshResponse(name, url, posted, response);
    if (response.ok && current !== undefined && readMcpGrantEpoch(name) === epoch) {
      const body = (await response.clone().json()) as {
        access_token?: unknown;
        refresh_token?: unknown;
        expires_in?: unknown;
        scope?: unknown;
      };
      if (typeof body.access_token === "string") {
        const stored = current as StoredGrantTokens;
        const expiresIn = Number(body.expires_in);
        bundle.updateTokens(name, {
          accessToken: body.access_token,
          refreshToken: typeof body.refresh_token === "string" ? body.refresh_token : posted,
          ...(Number.isFinite(expiresIn) ? { expiresAt: Date.now() / 1000 + expiresIn } : {}),
          ...(typeof body.scope === "string" ? { scope: body.scope } : stored.scope !== undefined ? { scope: stored.scope } : {}),
          ...(stored.issuer !== undefined ? { issuer: stored.issuer } : {}),
        }, url, STORAGE.authStorageOptions);
      }
    }
    return response;
  });
}

/**
 * The grant among `servers` that a refresh request is for: the one that holds, or held, the posted refresh token. Where
 * the request goes and what else it says are the server's own choice, so neither picks a grant. A request to another
 * token endpoint than the one the grant was signed in with is not that grant's.
 */
export async function findMcpGrantForRefresh(
  servers: readonly { name: string; url: string }[],
  endpoint: string,
  form: URLSearchParams,
): Promise<{ name: string; url: string } | undefined> {
  const posted = form.get("refresh_token");
  if (posted === null) return undefined;
  for (const server of servers) {
    const current = (await readMcpGrantTokens(server.name, server.url))?.refreshToken;
    if (current === undefined) continue;
    if (current !== posted && !priorTokenDigests(server.name).includes(tokenDigest(posted))) continue;
    const binding = readSignInBinding(server.name, server.url);
    if (binding === undefined || endpointsMatch(binding.tokenEndpoint, endpoint)) return server;
  }
  return undefined;
}

/** Sign-out and connection removal. A write that lost the race is removed again. */
export async function revokeMcpOAuthGrant(name: string): Promise<void> {
  if (!ownsSignIns() || mcpSignInsInStore()) return;
  useHostMcpGrantEnv();
  let release = (): void => {};
  try {
    release = (await loadBundle()).beginOAuthRevocation(name);
  } catch {
    release = () => {};
  }
  try {
    bumpGrantEpoch(name);
    await withMcpGrantLock(name, async () => {
      unlinkGrantFilesSafe(name);
    });
    await withMcpGrantLock(name, async () => {
      unlinkGrantFilesSafe(name);
    });
  } finally {
    release();
  }
}

/** `ownDocument`: the entry itself names a client id metadata document. */
type RemoteServer = { url: string; definition: Record<string, unknown>; secrets: string[]; ownDocument: boolean };

async function consoleSecretValues(): Promise<string[]> {
  try {
    return Object.values(await readMcpSecrets());
  } catch {
    return [];
  }
}

function isHostFailureCode(code: string): code is keyof typeof MCP_HOST_FAILURE_STATUS {
  return Object.hasOwn(MCP_HOST_FAILURE_STATUS, code);
}

/** Confirm `name` is a known URL server; no secrets are resolved. */
async function requireRemoteEntry(projectRoot: string, name: string): Promise<Record<string, unknown>> {
  try {
    assertServerName(name);
  } catch {
    throw new McpOAuthError(`Server "${name}" not found`, "not_found");
  }
  let catalog;
  try {
    catalog = await loadMcpCatalog(projectRoot, { scope: { kind: "validate" } });
  } catch (err) {
    if (err instanceof StageMcpError) {
      if (isHostFailureCode(err.code)) throw new McpOAuthError(err.message, err.code);
      throw new McpOAuthError(`Server "${name}" not found`, "not_found");
    }
    throw err;
  }
  if (!Object.hasOwn(catalog.servers, name)) {
    throw new McpOAuthError(`Server "${name}" not found`, "not_found");
  }
  const entry = catalog.servers[name]!;
  if (typeof entry.url !== "string") {
    throw new McpOAuthError(`Server "${name}" is a local command; OAuth applies to URL servers`, "not_http");
  }
  return entry;
}

/** Name must be a known URL server when a project root is given (the routes always give one). */
async function checkKnown(name: string, projectRoot: string | undefined): Promise<void> {
  if (projectRoot !== undefined) await requireRemoteEntry(projectRoot, name);
}

async function remoteServer(projectRoot: string, name: string): Promise<RemoteServer> {
  await requireRemoteEntry(projectRoot, name);
  let resolved;
  try {
    resolved = await resolveStageMcpServers({
      projectRoot,
      allowlist: [name],
      env: {},
      scope: { kind: "agent" },
    });
  } catch (err) {
    if (err instanceof StageMcpError && isHostFailureCode(err.code)) {
      throw new McpOAuthError(err.message, err.code);
    }
    if (err instanceof StageMcpError && err.code === "invalid_config") {
      throw new McpOAuthError(err.message, "blocked_url");
    }
    throw err;
  }
  const entry = resolved[name] ?? {};
  const url = String(entry.url);
  try {
    assertSafeMcpUrl(url);
  } catch (err) {
    if (err instanceof McpUrlPolicyError) throw new McpOAuthError(err.message, "blocked_url");
    throw err;
  }
  const definition: Record<string, unknown> = { ...oauthDefinition(entry), auth: "oauth" };
  const ownDocument = typeof (definition.oauth as { clientMetadataUrl?: unknown } | undefined)?.clientMetadataUrl === "string";
  if (definition.oauth !== false) {
    definition.oauth = {
      clientName: CLIENT_NAME,
      clientUri: CLIENT_URI,
      ...(withHostSignInSettings(definition.oauth) as object | undefined),
    };
  }
  return { url, definition, secrets: collectSecretValues(entry), ownDocument };
}

async function wrapFlowError(err: unknown, extraSecrets: readonly string[] = []): Promise<never> {
  if (err instanceof McpOAuthError) throw err;
  const failure = storeFailure(err);
  if (failure) throw failure;
  const raw = err instanceof Error ? err.message : String(err);
  const message = scrubText(raw, [...extraSecrets, ...(await consoleSecretValues())]);
  if (/OAUTH_FILE_KEY|credential store/i.test(message)) {
    throw new McpOAuthError(message, "store_unavailable");
  }
  throw new McpOAuthError(message, "flow_failed");
}

/** The headers as the adapter sends them: a `!command` value is run. One that cannot be made is left out. */
async function resolvedHeaders(headers: Record<string, string>): Promise<Record<string, string>> {
  try {
    return Object.fromEntries((await loadBundle()).resolveOAuthHeaders(headers));
  } catch {
    return Object.fromEntries(Object.entries(headers).filter(([, value]) => !value.startsWith("!")));
  }
}

/** Where the entry says its sign-in is looked up. */
async function discoveryOptions(definition: Record<string, unknown>): Promise<McpDiscoveryOptions> {
  const oauth = (definition.oauth || {}) as { authServerMetadataUrl?: unknown };
  const configured = definition.headers as Record<string, string> | undefined;
  const headers = configured === undefined ? undefined : await resolvedHeaders(configured);
  return {
    ...(headers ? { headers } : {}),
    ...(typeof oauth.authServerMetadataUrl === "string" ? { metadataUrl: oauth.authServerMetadataUrl } : {}),
  };
}

function prepare(): void {
  try {
    prepareMcpOAuth();
  } catch (err) {
    throw new McpOAuthError(
      `Could not prepare the OAuth store: ${err instanceof Error ? err.message : String(err)}`,
      "store_unavailable",
    );
  }
}

function signInServer(name: string, remote: RemoteServer): McpSignInServer {
  const headers = remote.definition.headers as Record<string, string> | undefined;
  return { name, url: remote.url, oauth: remote.definition.oauth, ...(headers ? { headers } : {}) };
}

/** Begin sign-in; returns the link to open in a browser. */
export async function startMcpOAuth(
  projectRoot: string,
  name: string,
): Promise<{ authorizationUrl: string }> {
  assertOwnsSignIns();
  const stored = storedSignIns(getRequestOwner());
  if (stored) {
    const remote = await remoteServer(projectRoot, name);
    try {
      return await stored.start(signInServer(name, remote));
    } catch (err) {
      if (cannotRegister(err)) throw clientRequired(name, remote.definition);
      return await wrapFlowError(err, remote.secrets);
    }
  }
  prepare();
  const { url, definition, secrets } = await remoteServer(projectRoot, name);
  const oauth = (definition.oauth || {}) as Record<string, unknown>;
  const wider = definition.oauth === false ? [] : takeWiderScope(name, url);
  if (wider.length > 0) {
    let base = words(typeof oauth.scope === "string" ? oauth.scope : undefined);
    if (base.length === 0) base = (await discoverMcpAuthorization(url, await discoveryOptions(definition)).catch(() => undefined))?.scopes ?? [];
    definition.oauth = { ...oauth, scope: [...new Set([...base, ...wider])].join(" ") };
  }
  // A dead grant would be tried again before the browser is offered, and is worth nothing.
  if (isMcpReconnectNeeded(name)) await revokeMcpOAuthGrant(name);
  try {
    const flow = await loadFlow();
    // The adapter refreshes a stored grant before it offers the browser.
    return await withMcpGrantLock(name, async () => {
      await rememberMcpRefreshToken(name, url);
      const started = await flow.startAuth(name, url, definition, STORAGE);
      // Client credentials make a new grant with no sign-in, so any record is of an older one. No address to open
      // also means a silent refresh of a sign-in, whose record stays.
      if (oauth.grantType === "client_credentials") removeIfPresent(signInBindingPath(name));
      return started;
    });
  } catch (err) {
    if (cannotRegister(err)) throw clientRequired(name, definition);
    return await wrapFlowError(err, secrets);
  }
}

/**
 * Whether the server shares its client id or return address with others: a configured client id metadata document, or
 * a return address that is not this computer's. A mix-up between authorization servers needs that, so the callback must
 * then name its issuer. The adapter matches a returned `iss` with the discovered issuer.
 */
export function requiresCallbackIssuer(oauth: Record<string, unknown>): boolean {
  if (typeof oauth.clientMetadataUrl === "string") return true;
  const redirect = typeof oauth.redirectUri === "string" ? oauth.redirectUri.replace("{port}", "1") : undefined;
  return redirect !== undefined && URL.canParse(redirect) && !LOOPBACK_HOSTS.has(new URL(redirect).hostname);
}

const MAX_OAUTH_INPUT = 4096;

/** The pasted redirect address, or a bare authorization code of sane length. */
export function assertOAuthInput(input: string): void {
  const value = input.trim();
  const looksLikeUrl = /^https?:\/\/\S+$/i.test(value);
  const looksLikeCode = /^[A-Za-z0-9._~+/=-]{4,512}$/.test(value);
  if (value.length > MAX_OAUTH_INPUT || !(looksLikeUrl || looksLikeCode)) {
    throw new McpOAuthError(
      "Paste the full address from the browser (or the authorization code)",
      "invalid_input",
    );
  }
}

/** The authorization server refused the scope asked for: forget it, and the pending attempt that carries it. */
async function dropRejectedScope(name: string): Promise<void> {
  if (!existsSync(widerScopePath(name))) return;
  removeIfPresent(widerScopePath(name));
  const bundle = await loadBundle();
  // The adapter keeps the attempt, and would hand out its address again. Only cancel where there is no grant to lose.
  if (bundle.getAuthEntry(name, STORAGE.authStorageOptions)?.tokens === undefined) {
    await bundle.flow.removeAuth(name, STORAGE);
  }
}

/** Finish sign-in from the redirect URL the browser landed on (or a bare code). */
export async function completeMcpOAuth(
  name: string,
  input: string,
  projectRoot?: string,
): Promise<McpOAuthStatus> {
  assertOwnsSignIns();
  await checkKnown(name, projectRoot);
  assertOAuthInput(input);
  const stored = storedSignIns(getRequestOwner());
  if (!stored) prepare();
  const remote = projectRoot === undefined ? undefined : await remoteServer(projectRoot, name);
  const definition: Record<string, unknown> = remote?.definition ?? {};
  const value = input.trim();
  if (!stored && URL.canParse(value) && new URL(value).searchParams.get("error") === "invalid_scope") await dropRejectedScope(name);
  let shared = (definition.oauth ?? withHostSignInSettings(undefined) ?? {}) as Record<string, unknown>;
  // The Host's document is on every entry; only a server that was presented it shares that identity.
  if (!remote?.ownDocument && typeof shared.clientMetadataUrl === "string") {
    const presented = stored
      ? await stored.pendingClientId(name).catch((err) => wrapFlowError(err, remote?.secrets))
      : (await loadBundle()).getAuthEntry(name, STORAGE.authStorageOptions)?.clientInfo?.clientId;
    if (presented !== undefined && presented !== shared.clientMetadataUrl) shared = { ...shared, clientMetadataUrl: undefined };
  }
  if (requiresCallbackIssuer(shared) && !(URL.canParse(value) && (new URL(value).searchParams.has("iss") || new URL(value).searchParams.has("error")))) {
    throw new McpOAuthError(
      `The sign-in to "${name}" returned no "iss", which is required because its client id or return address is shared ` +
        `with other servers. Paste the full return address. If it has no "iss", use a token in a header instead.`,
      "flow_failed",
    );
  }
  if (stored) {
    try {
      return await stored.complete(name, remote && signInServer(name, remote), input);
    } catch (err) {
      return await wrapFlowError(err, remote?.secrets);
    }
  }
  try {
    const flow = await loadFlow();
    const status = await flow.completeAuthFromInput(name, input, STORAGE);
    const entry = (await loadBundle()).getAuthEntry(name, STORAGE.authStorageOptions);
    if (entry?.serverUrl) {
      const { clientId } = (definition.oauth || {}) as { clientId?: unknown };
      const remembered = await rememberMcpGrantSignIn(
        name,
        entry.serverUrl,
        await discoveryOptions(definition),
        typeof clientId === "string" ? clientId : undefined,
      );
      if (!remembered) {
        await revokeMcpOAuthGrant(name);
        return "not_authenticated";
      }
    }
    return status;
  } catch (err) {
    return await wrapFlowError(err);
  }
}

export async function mcpOAuthStatus(name: string, projectRoot?: string): Promise<McpOAuthStatus> {
  if (!ownsSignIns()) {
    await checkKnown(name, projectRoot);
    return "not_authenticated";
  }
  await checkKnown(name, projectRoot);
  const stored = storedSignIns(getRequestOwner());
  if (stored) {
    const status = await stored.status(name);
    if (status === "unavailable") throw new McpOAuthError("The stored sign-in could not be read", "store_unavailable");
    return status;
  }
  prepare();
  try {
    const flow = await loadFlow();
    if (isMcpReconnectNeeded(name) && existsSync(grantCredentialsPath(name))) return "reconnect_needed";
    return await flow.getAuthStatus(name, STORAGE);
  } catch (err) {
    return await wrapFlowError(err);
  }
}

async function signOutStored(name: string, projectRoot: string | undefined, forget: boolean): Promise<McpRevocation> {
  const server = projectRoot === undefined
    ? undefined
    : await remoteServer(projectRoot, name).then((remote) => signInServer(name, remote)).catch(() => undefined);
  try {
    return await storedSignIns(getRequestOwner())!.signOut(name, server, forget);
  } catch (err) {
    throw storeFailure(err) ?? err;
  }
}

/** Drops everything a grant store keeps under the name, for a server that is removed. */
export async function forgetMcpSignIn(name: string): Promise<void> {
  try {
    await storedSignIns(getRequestOwner())?.forget(name);
  } catch (err) {
    throw storeFailure(err) ?? err;
  }
}

/**
 * Delete the stored grant, then revoke it where the authorization server has an endpoint for that. The grant is gone
 * from this Host whatever the server answers.
 */
export async function signOutMcpGrant(name: string, projectRoot?: string): Promise<McpRevocation> {
  if (!ownsSignIns()) return { revocation: "none" };
  if (mcpSignInsInStore()) return signOutStored(name, projectRoot, false);
  useHostMcpGrantEnv();
  let entry: ReturnType<AdapterBundle["getAuthEntry"]>;
  try {
    entry = (await loadBundle()).getAuthEntry(name, STORAGE.authStorageOptions);
  } catch {
    entry = undefined;
  }
  // Matched with the server the tokens are stored for, which is not always the one the name has now.
  const binding = entry?.serverUrl === undefined ? undefined : readSignInBinding(name, entry.serverUrl);
  await revokeMcpOAuthGrant(name);
  if (entry?.tokens === undefined) return { revocation: "none" };

  // Only the address recorded at sign-in: what the server says now may name anyone.
  const endpoint = binding?.revocationEndpoint;
  const atProvider = `Remove Stageflow's access to "${name}" in your account at the provider.`;
  if (endpoint === undefined || !canReceiveTokens(endpoint)) {
    return { revocation: "unsupported", message: `Signed out here. There is no address to revoke the sign-in at. ${atProvider}` };
  }
  const server = projectRoot === undefined ? undefined : await remoteServer(projectRoot, name).catch(() => undefined);
  const oauth = (server?.definition.oauth || {}) as { clientId?: unknown; clientSecret?: unknown };
  // The entry may since name another provider, whose secret the old one must not get.
  const unchanged = server !== undefined && entry.serverUrl !== undefined &&
    endpointsMatch(server.url, entry.serverUrl) && oauth.clientId === binding?.clientId;
  const clientId = binding?.clientId ?? entry.clientInfo?.clientId;
  const configuredSecret = unchanged && typeof oauth.clientSecret === "string" && !oauth.clientSecret.startsWith("!")
    ? oauth.clientSecret
    : undefined;
  const clientSecret = configuredSecret ??
    (clientId === entry.clientInfo?.clientId ? entry.clientInfo?.clientSecret : undefined);
  const revoked = await revokeAtServer(
    endpoint,
    { ...(clientId ? { clientId } : {}), ...(clientSecret ? { clientSecret } : {}) },
    entry.tokens,
  );
  return revoked
    ? { revocation: "revoked" }
    : { revocation: "failed", message: `Signed out here, but the server did not confirm the revocation. ${atProvider}` };
}

export async function removeMcpOAuth(
  name: string,
  projectRoot?: string,
  /** Sign out, with the server staying: the wider access it asked for is asked for at the next sign-in. */
  { keepWiderScope = false }: { keepWiderScope?: boolean } = {},
): Promise<McpRevocation> {
  assertOwnsSignIns();
  await checkKnown(name, projectRoot);
  if (mcpSignInsInStore()) return signOutStored(name, projectRoot, !keepWiderScope);
  prepare();
  const outcome = await signOutMcpGrant(name, projectRoot);
  if (!keepWiderScope) removeIfPresent(widerScopePath(name));
  try {
    const flow = await loadFlow();
    await flow.removeAuth(name, STORAGE);
  } catch (err) {
    await wrapFlowError(err);
  }
  return outcome;
}
