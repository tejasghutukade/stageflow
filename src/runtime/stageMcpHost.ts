import {
  auth,
  Client,
  InsufficientScopeError,
  OAuthError,
  OAuthErrorCode,
  SdkHttpError,
  StreamableHTTPClientTransport,
  UnauthorizedError,
  type FetchLike,
} from "@modelcontextprotocol/client";
import { formatToolName } from "pi-mcp-adapter/types";
import { Effect } from "effect";
import { runEffect } from "../effect/runEffect.js";
import {
  type FrozenHostLoginServer,
} from "../config/hostLoginMcp.js";
import {
  discardMcpGrantIfRevoked,
  errorCodes,
  insufficientScopeMessage,
  isMcpConnectFailure,
  isMcpReconnectNeeded,
  markMcpReconnectNeeded,
  mcpReconnectNeeded,
  mcpSignInsInStore,
  refreshStoredMcpGrant,
  loadMcpOAuthAdapter,
  mcpGrantRefreshAllowed,
  mcpGrantSecretValues,
  mcpStoredGrantStatus,
  mcpTokenResponse,
  noteMcpInsufficientScope,
  noteMcpRefreshResponse,
  OAUTH_FILE_KEY_ENV,
  prepareMcpOAuth,
  readMcpGrantEpoch,
  readMcpGrantTokens,
  reconnectNeededMessage,
  rememberMcpRefreshToken,
  withMcpGrantLock,
  type McpOAuthStatus,
} from "../config/mcpOAuth.js";
import {
  partitionHostLogin,
  resolveStageMcpServersDetailed,
} from "../config/resolveStageMcpServers.js";
import { originHeaderFetch } from "../config/mcpHttp.js";
import { mcpSecretHeaderNames, scrubText } from "../config/mcpRedaction.js";
import { hostMcpToolPolicy } from "../agent/mcpToolGate.js";
import type { StageMcpTools } from "../types/stage.js";
import type { DerivedBindingKind } from "./stageRoots.js";
import { noteFeatureUsed } from "../telemetry/featureUsage.js";

export const STAGE_MCP_NATIVE_TOOLS_REASON =
  "Cursor models run their own file and shell tools outside this agent's grants and approvals. Choose another provider's model, or set STAGEFLOW_AGENTS_ALLOW_CURSOR_NATIVE_TOOLS=1 on the Host to accept that.";

export type StageMcpAllowlistStage = {
  mcp?: readonly string[];
  mcp_tools?: StageMcpTools;
  secrets?: readonly { name: string }[];
};

export type StageMcpCallView =
  | { ok: true; text: string }
  | { ok: false; code: string; message: string };

export type StageMcpListedTool = {
  server: string;
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
};

export type StageMcpListView =
  | { ok: true; tools: StageMcpListedTool[] }
  | { ok: false; code: string; message: string };

export type StageMcpUpstreamTool = {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  annotations?: Record<string, unknown>;
};

export type StageMcpUpstream = {
  list(
    server: FrozenHostLoginServer,
    signal: AbortSignal,
  ): Promise<{ ok: true; tools: StageMcpUpstreamTool[] } | { ok: false; code: string; message: string }>;
  call(
    server: FrozenHostLoginServer,
    tool: string,
    args: unknown,
    signal: AbortSignal,
  ): Promise<StageMcpCallView>;
};

const NEEDS_AUTH_SENTINEL = "stageflow_grant_needs_auth";
const CONNECT_FAILED_SENTINEL = "stageflow_grant_connect_failed";

class StageMcpGrantError extends Error {
  constructor(readonly grantCode: "needs_auth" | "insufficient_scope" | "connect_failed") {
    super(grantCode);
    this.name = "StageMcpGrantError";
  }
}

function needsAuthSentinel(): OAuthError {
  return new OAuthError(OAuthErrorCode.InvalidScope, NEEDS_AUTH_SENTINEL);
}

function connectFailedSentinel(): OAuthError {
  return new OAuthError(OAuthErrorCode.AccessDenied, CONNECT_FAILED_SENTINEL);
}

function refreshTokenFromBody(body: BodyInit | null | undefined): string | undefined {
  const text = body instanceof URLSearchParams ? body.toString() : typeof body === "string" ? body : undefined;
  if (text === undefined || !text.includes("grant_type=refresh_token")) return undefined;
  return new URLSearchParams(text).get("refresh_token") ?? undefined;
}

function isConnRefused(error: unknown): boolean {
  return errorCodes(error).includes("ECONNREFUSED");
}

function isTimeout(error: unknown): boolean {
  const codes = errorCodes(error);
  return codes.some((code) => code === "TimeoutError" || code === "ETIMEDOUT" || code.startsWith("UND_ERR_"));
}

function stageMcpIo<A>(run: () => Promise<A>): Effect.Effect<A, Error> {
  return Effect.tryPromise({
    try: run,
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

function stageMcpAttempt<A>(run: () => Promise<A>): Promise<A> {
  return runEffect(stageMcpIo(run));
}

/** A refresh never registers a client: only a sign-in a person started may. */
function isRegistration(body: BodyInit | null | undefined): boolean {
  return typeof body === "string" && body.includes('"redirect_uris"') && !body.includes('"jsonrpc"');
}

function createGrantFetch(server: FrozenHostLoginServer): FetchLike {
  return async (input, init) => {
    if (isRegistration(init?.body)) {
      // The grant's client is no longer usable.
      markMcpReconnectNeeded(server.name);
      throw new StageMcpGrantError("needs_auth");
    }
    const posted = refreshTokenFromBody(init?.body);
    if (posted === undefined) return fetch(input, init);
    const send = async (): Promise<Response> => {
      const timeout = AbortSignal.timeout(30_000);
      const signal = init?.signal !== undefined && init.signal !== null
        ? AbortSignal.any([init.signal, timeout])
        : timeout;
      try {
        const response = await fetch(input, { ...init, signal });
        await noteMcpRefreshResponse(server.name, server.url, posted, response);
        return response;
      } catch (err) {
        if (init?.signal?.aborted) throw err;
        if (timeout.aborted || isTimeout(err)) {
          const current = await stageMcpAttempt(() => readMcpGrantTokens(server.name, server.url));
          if (current?.refreshToken !== undefined && current.refreshToken !== posted) return mcpTokenResponse(current);
          throw needsAuthSentinel();
        }
        throw err;
      }
    };
    try {
      return await stageMcpAttempt(() => send());
    } catch (err) {
      if (!isConnRefused(err)) throw err;
      try {
        return await stageMcpAttempt(() => send());
      } catch (again) {
        if (isConnRefused(again)) throw connectFailedSentinel();
        throw again;
      }
    }
  };
}

async function refreshHostGrant(server: FrozenHostLoginServer, fetchFn: FetchLike): Promise<void> {
  const rejected = (await stageMcpAttempt(() => readMcpGrantTokens(server.name, server.url)))?.accessToken;
  await stageMcpAttempt(() =>
    withMcpGrantLock(server.name, async () => {
    const epoch = readMcpGrantEpoch(server.name);
    const current = await stageMcpAttempt(() => readMcpGrantTokens(server.name, server.url));
    if (current?.refreshToken === undefined || isMcpReconnectNeeded(server.name)) throw new StageMcpGrantError("needs_auth");
    if (rejected !== undefined && current.accessToken !== rejected) return;
    const allowed = await stageMcpAttempt(() => mcpGrantRefreshAllowed(server.name, server.url, server.headers));
    if (allowed !== "ok") throw new StageMcpGrantError(allowed);
    const bundle = await stageMcpAttempt(() => loadMcpOAuthAdapter());
    const provider = new bundle.McpOAuthProvider(
      server.name,
      server.url,
      // A pre-registered client's id and secret come from the entry, not from the store.
      bundle.flow.extractOAuthConfig({ ...(server.oauth ? { oauth: server.oauth } : {}) }),
      { onRedirect: async () => { throw new StageMcpGrantError("needs_auth"); } },
      { credentialStore: "encrypted-file" },
    );
    await stageMcpAttempt(() => rememberMcpRefreshToken(server.name, server.url));
    try {
      const result = await stageMcpAttempt(() => auth(provider, { serverUrl: server.url, fetchFn }));
      if (result !== "AUTHORIZED") throw new StageMcpGrantError("needs_auth");
    } catch (err) {
      if (err instanceof StageMcpGrantError) throw err;
      if (err instanceof OAuthError && err.message.includes(NEEDS_AUTH_SENTINEL)) {
        throw new StageMcpGrantError("needs_auth");
      }
      if (err instanceof OAuthError && err.message.includes(CONNECT_FAILED_SENTINEL)) {
        throw new StageMcpGrantError("connect_failed");
      }
      if (err instanceof UnauthorizedError) throw new StageMcpGrantError("needs_auth");
      throw err;
    } finally {
      provider.deactivate();
      discardMcpGrantIfRevoked(server.name, epoch);
    }
    if ((await stageMcpAttempt(() => readMcpGrantTokens(server.name, server.url)))?.refreshToken === undefined) {
      throw new StageMcpGrantError("needs_auth");
    }
  }),
  );
}

function findGrantError(error: unknown): StageMcpGrantError | undefined {
  const seen = new Set<unknown>();
  const walk = (value: unknown): StageMcpGrantError | undefined => {
    if (typeof value !== "object" || value === null || seen.has(value)) return undefined;
    seen.add(value);
    if (value instanceof StageMcpGrantError) return value;
    if (value instanceof OAuthError && value.message.includes(NEEDS_AUTH_SENTINEL)) {
      return new StageMcpGrantError("needs_auth");
    }
    if (value instanceof OAuthError && value.message.includes(CONNECT_FAILED_SENTINEL)) {
      return new StageMcpGrantError("connect_failed");
    }
    const record = value as { cause?: unknown; errors?: unknown };
    const cause = walk(record.cause);
    if (cause) return cause;
    if (Array.isArray(record.errors)) {
      for (const item of record.errors) {
        const found = walk(item);
        if (found) return found;
      }
    }
    return undefined;
  };
  return walk(error);
}

function isInsufficientScope(error: unknown): boolean {
  const seen = new Set<unknown>();
  const walk = (value: unknown): boolean => {
    if (typeof value !== "object" || value === null || seen.has(value)) return false;
    seen.add(value);
    if (value instanceof InsufficientScopeError) return true;
    if (value instanceof SdkHttpError && value.status === 403 && /insufficient_scope/.test(value.message)) return true;
    const record = value as { cause?: unknown; errors?: unknown };
    if (walk(record.cause)) return true;
    if (!Array.isArray(record.errors)) return false;
    return record.errors.some((item) => walk(item));
  };
  return walk(error);
}

function isUnauthorized(error: unknown): boolean {
  const seen = new Set<unknown>();
  const walk = (value: unknown): boolean => {
    if (typeof value !== "object" || value === null || seen.has(value)) return false;
    seen.add(value);
    if (value instanceof UnauthorizedError) return true;
    if (value instanceof SdkHttpError && value.status === 401) return true;
    const record = value as { cause?: unknown; errors?: unknown };
    if (walk(record.cause)) return true;
    if (!Array.isArray(record.errors)) return false;
    return record.errors.some((item) => walk(item));
  };
  return walk(error);
}

function failureFrom(error: unknown): { ok: false; code: string; message: string } {
  const grant = findGrantError(error);
  if (grant) return failed(grant.grantCode, grant.grantCode);
  if (isInsufficientScope(error)) return failed("insufficient_scope", "insufficient_scope");
  if (isUnauthorized(error)) return failed("needs_auth", "needs_auth");
  if (isMcpConnectFailure(error) || (error instanceof SdkHttpError && error.status === 403)) {
    return failed("connect_failed", "connect_failed");
  }
  return failed("connect_failed", "connect_failed");
}

function requiredScope(error: unknown): string | undefined {
  for (let value = error; typeof value === "object" && value !== null; value = (value as { cause?: unknown }).cause) {
    if (value instanceof InsufficientScopeError) return value.requiredScope;
  }
  return undefined;
}

/** `failureFrom`, naming what a person has to do about a dead grant or a missing scope. */
async function serverFailure(
  { name, url }: FrozenHostLoginServer,
  error: unknown,
): Promise<{ ok: false; code: string; message: string }> {
  const view = failureFrom(error);
  if (view.code === "insufficient_scope") {
    await stageMcpAttempt(() => noteMcpInsufficientScope(name, url, requiredScope(error)));
    return failed(view.code, insufficientScopeMessage(name));
  }
  return (await stageMcpAttempt(() => mcpReconnectNeeded(name))) ? failed("needs_auth", reconnectNeededMessage(name)) : view;
}

export function refusalForStoredGrant(
  status: McpOAuthStatus | "unavailable",
  name = "",
): { ok: false; code: string; message: string } | undefined {
  if (status === "reconnect_needed") return failed("needs_auth", reconnectNeededMessage(name));
  if (status === "unavailable") return failed("connect_failed", "connect_failed");
  if (status === "not_authenticated") return failed("needs_auth", "needs_auth");
  return undefined;
}

async function requireStoredGrant(
  { name, url }: FrozenHostLoginServer,
): Promise<{ ok: false; code: string; message: string } | undefined> {
  return refusalForStoredGrant(await stageMcpAttempt(() => mcpStoredGrantStatus(name, url)), name);
}

async function withHostClient<T>(
  server: FrozenHostLoginServer,
  signal: AbortSignal,
  run: (client: Client) => Promise<T>,
): Promise<T> {
  // A grant store's refresh makes its own requests, so there is nothing to watch for here.
  const fetchFn: FetchLike = mcpSignInsInStore() ? (input, init) => fetch(input, init) : createGrantFetch(server);
  const client = new Client({ name: "stageflow", version: "0.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(server.url), {
    authProvider: {
      token: async () =>
        (await stageMcpAttempt(() => readMcpGrantTokens(server.name, server.url)))?.accessToken,
      onUnauthorized: async () => {
        if (!mcpSignInsInStore()) return refreshHostGrant(server, fetchFn);
        const rejected = (await stageMcpAttempt(() => readMcpGrantTokens(server.name, server.url)))?.accessToken;
        const outcome = await stageMcpAttempt(() => refreshStoredMcpGrant(server, rejected));
        if (outcome !== "ok") throw new StageMcpGrantError(outcome);
      },
    },
    // `fetchFn` also serves the token endpoint; only requests to the server itself carry the entry's headers.
    fetch: server.headers ? originHeaderFetch(server.url, server.headers, fetchFn) : fetchFn,
    onInsufficientScope: "throw",
  });
  try {
    await stageMcpAttempt(() => client.connect(transport, { signal }));
    return await stageMcpAttempt(() => run(client));
  } finally {
    await stageMcpAttempt(() => client.close().catch(() => undefined));
  }
}

async function hostLoginList(
  server: FrozenHostLoginServer,
  signal: AbortSignal,
): Promise<{ ok: true; tools: StageMcpUpstreamTool[] } | { ok: false; code: string; message: string }> {
  if (signal.aborted) return cancelled();
  const blocked = await stageMcpAttempt(() => requireStoredGrant(server));
  if (blocked) return blocked;
  try {
    return await stageMcpAttempt(() =>
      withHostClient(server, signal, async (client) => {
      const listed = await client.listTools(undefined, { signal });
      return {
        ok: true as const,
        tools: (listed.tools ?? []).map((tool) => ({
          name: tool.name,
          ...(tool.description !== undefined ? { description: tool.description } : {}),
          ...(tool.inputSchema !== undefined ? { inputSchema: tool.inputSchema as Record<string, unknown> } : {}),
          ...(tool.annotations !== undefined ? { annotations: tool.annotations as Record<string, unknown> } : {}),
        })),
      };
    }),
    );
  } catch (err) {
    if (signal.aborted) return cancelled();
    return await stageMcpAttempt(() => serverFailure(server, err));
  }
}

async function hostLoginCall(
  server: FrozenHostLoginServer,
  tool: string,
  args: unknown,
  signal: AbortSignal,
): Promise<StageMcpCallView> {
  if (signal.aborted) return cancelled();
  const blocked = await stageMcpAttempt(() => requireStoredGrant(server));
  if (blocked) return blocked;
  try {
    return await stageMcpAttempt(() =>
      withHostClient(server, signal, async (client) => {
      const result = await client.callTool(
        { name: tool, arguments: args !== null && typeof args === "object" ? args as Record<string, unknown> : {} },
        { signal },
      );
      const text = Array.isArray(result.content)
        ? result.content
          .filter((block): block is { type: "text"; text: string } => (
            typeof block === "object" && block !== null && (block as { type?: unknown }).type === "text" && typeof (block as { text?: unknown }).text === "string"
          ))
          .map((block) => block.text)
          .join("\n")
        : "";
      return { ok: true as const, text };
    }),
    );
  } catch (err) {
    if (signal.aborted) return cancelled();
    return await stageMcpAttempt(() => serverFailure(server, err));
  }
}

const realUpstream: StageMcpUpstream = {
  list: hostLoginList,
  call: hostLoginCall,
};

let upstream: StageMcpUpstream = realUpstream;

export function setStageMcpUpstreamForTests(next: StageMcpUpstream | undefined): void {
  upstream = next ?? realUpstream;
}

export function stageMcpSessionToolName(server: string, tool: string): string {
  return formatToolName(tool, server, "server");
}

function wildcard(names: readonly string[] | undefined): boolean {
  return names !== undefined && names.length === 1 && names[0] === "*";
}

/** A present `mcp_tools` entry that is not `["*"]` is a named allowlist. */
export function stageMcpAllowlistRestricts(stage: { mcp_tools?: StageMcpTools } | undefined): boolean {
  const tools = stage?.mcp_tools;
  if (tools === undefined) return false;
  return Object.values(tools).some((names) => !wildcard(names));
}

export function filterStageWorkerMcpToolNames(
  stage: { mcp?: readonly string[]; mcp_tools?: StageMcpTools } | undefined,
  workerServers: readonly string[],
  names: readonly string[],
): string[] {
  if (!stageMcpAllowlistRestricts(stage)) return [...names];
  const allowed = new Set<string>();
  for (const server of workerServers) {
    if (!stage?.mcp?.includes(server)) continue;
    const named = stage.mcp_tools?.[server];
    if (named === undefined) continue;
    if (wildcard(named)) {
      const sample = stageMcpSessionToolName(server, "zzsentinel");
      const head = sample.endsWith("_zzsentinel") ? sample.slice(0, -"_zzsentinel".length) : sample;
      for (const name of names) {
        if (name.startsWith(`${head}_`)) allowed.add(name);
      }
    } else {
      for (const tool of named) allowed.add(stageMcpSessionToolName(server, tool));
    }
  }
  return names.filter((name) => allowed.has(name));
}

export function stageMcpToolPermitted(
  stage: StageMcpAllowlistStage | undefined,
  server: string,
  tool: string,
): boolean {
  if (!stage?.mcp?.includes(server)) return false;
  if (stage.mcp_tools === undefined) return true;
  const named = stage.mcp_tools[server];
  if (named === undefined) return false;
  if (wildcard(named)) return true;
  return named.includes(tool);
}

function missingNamedTool(
  stage: StageMcpAllowlistStage,
  server: string,
  tools: readonly { name: string }[],
): boolean {
  const named = stage.mcp_tools?.[server];
  if (named === undefined || wildcard(named)) return false;
  const live = new Set(tools.map((tool) => tool.name));
  return named.some((name) => name !== "*" && !live.has(name));
}

function headerSecrets(server: FrozenHostLoginServer): string[] {
  const secret = new Set(mcpSecretHeaderNames(server.headers));
  return Object.entries(server.headers ?? {})
    .filter(([name]) => secret.has(name.toLowerCase()))
    .flatMap(([, value]) => [value, value.replace(/^(?:Bearer|Basic|Token)\s+/i, "")]);
}

async function grantSecrets(server: FrozenHostLoginServer): Promise<string[]> {
  try {
    return [...headerSecrets(server), ...await stageMcpAttempt(() => mcpGrantSecretValues(server.name, server.url))];
  } catch {
    const key = (process.env[OAUTH_FILE_KEY_ENV] ?? "").trim();
    return [...headerSecrets(server), ...(key.length >= 8 ? [key] : [])];
  }
}

function stripText(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret.length >= 8) out = out.split(secret).join("");
  }
  return out;
}

function stripValue(value: unknown, secrets: readonly string[]): unknown {
  if (typeof value === "string") return stripText(value, secrets);
  if (Array.isArray(value)) return value.map((item) => stripValue(item, secrets));
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) out[key] = stripValue(item, secrets);
    return out;
  }
  return value;
}

function denied(): { ok: false; code: string; message: string } {
  return { ok: false, code: "permission_denied", message: "permission_denied" };
}

function cancelled(): { ok: false; code: string; message: string } {
  return { ok: false, code: "cancelled", message: "cancelled" };
}

function failed(code: string, message: string): { ok: false; code: string; message: string } {
  return { ok: false, code, message };
}

/**
 * Host-login names for the stage this process forked. The child writes
 * `freezeHostLoginServers` in its own process; that map is not the authority here.
 */
export async function classifyParentHostLogin(input: {
  stage?: StageMcpAllowlistStage;
  bindingKind?: DerivedBindingKind;
  factoryCwd?: string;
  rootDir: string;
  env?: Record<string, string>;
}): Promise<readonly FrozenHostLoginServer[]> {
  const names = input.stage?.mcp ?? [];
  if (names.length === 0) return [];
  const repository = input.bindingKind === "repository";
  const resolution = await runEffect(
    Effect.tryPromise({
      try: () =>
        resolveStageMcpServersDetailed({
          projectRoot: input.factoryCwd ?? input.rootDir,
          allowlist: [...names],
          env: input.env ?? {},
          bindingKind: repository ? "repository" : input.bindingKind === "checkout" ? "checkout" : "none",
          ...(repository
            ? {}
            : {
                scope: {
                  kind: "stage" as const,
                  secrets: (input.stage?.secrets ?? []).map((secret) => secret.name),
                },
              }),
        }),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    }),
  );
  const split = await stageMcpAttempt(() =>
    partitionHostLogin(resolution, {
      bindingKind: repository ? "repository" : input.bindingKind === "checkout" ? "checkout" : "none",
    }));
  return split.hostLogin;
}

export async function serveStageMcpList(input: {
  frozen: readonly FrozenHostLoginServer[];
  stage: StageMcpAllowlistStage;
  signal: AbortSignal;
}): Promise<StageMcpListView> {
  if (input.signal.aborted) return cancelled();
  const tools: StageMcpListedTool[] = [];
  let opened = false;
  for (const server of input.frozen) {
    if (!input.stage.mcp?.includes(server.name)) continue;
    if (input.signal.aborted) return cancelled();
    if (!opened) {
      prepareMcpOAuth();
      opened = true;
    }
    let listed: Awaited<ReturnType<StageMcpUpstream["list"]>>;
    try {
      listed = await stageMcpAttempt(() => upstream.list(server, input.signal));
    } catch {
      if (input.signal.aborted) return cancelled();
      return failed("connect_failed", "connect_failed");
    }
    if (!listed.ok) return failed(listed.code, listed.message);
    if (missingNamedTool(input.stage, server.name, listed.tools)) {
      return failed("mcp_tool_missing", "mcp_tool_missing");
    }
    const secrets = await grantSecrets(server);
    const policy = await stageMcpAttempt(() =>
      hostMcpToolPolicy(server.name, listed.tools.map((tool) => ({
        ...tool,
        ...(tool.description !== undefined ? { description: scrubText(tool.description, secrets) } : {}),
      }))));
    for (const tool of listed.tools) {
      if (!stageMcpToolPermitted(input.stage, server.name, tool.name)) continue;
      if (policy(tool.name).verdict.state === "off") continue;
      const description = tool.description !== undefined ? stripText(tool.description, secrets) : undefined;
      tools.push({
        server: server.name,
        name: stripText(tool.name, secrets),
        ...(description !== undefined ? { description } : {}),
        ...(tool.inputSchema !== undefined
          ? { inputSchema: stripValue(tool.inputSchema, secrets) as Record<string, unknown> }
          : {}),
      });
    }
  }
  return { ok: true, tools };
}

export async function serveStageMcpCall(input: {
  frozen: readonly FrozenHostLoginServer[];
  stage: StageMcpAllowlistStage;
  server: string;
  tool: string;
  arguments: unknown;
  signal: AbortSignal;
}): Promise<StageMcpCallView> {
  if (input.signal.aborted) return cancelled();
  const server = input.frozen.find((item) => item.name === input.server);
  if (!server || !stageMcpToolPermitted(input.stage, input.server, input.tool)) return denied();
  const { refusal } = (await stageMcpAttempt(() => hostMcpToolPolicy(server.name)))(input.tool);
  if (refusal) return failed(refusal.error, refusal.message);
  noteFeatureUsed("mcp");
  prepareMcpOAuth();
  if (input.signal.aborted) return cancelled();
  const secrets = [...await grantSecrets(server)];
  try {
    const result = await stageMcpAttempt(() =>
      upstream.call(server, input.tool, input.arguments, input.signal),
    );
    if (result.ok) {
      secrets.push(...await grantSecrets(server));
      return { ok: true, text: stripText(result.text, secrets) };
    }
    return failed(result.code, result.message);
  } catch {
    if (input.signal.aborted) return cancelled();
    return failed("connect_failed", "connect_failed");
  }
}
