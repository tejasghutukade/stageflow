import path from "node:path";
import { Effect } from "effect";
import { runEffect } from "../effect/runEffect.js";
import {
  type EventBus,
  type ExtensionFactory,
  type InlineExtension,
  createEventBus,
} from "@earendil-works/pi-coding-agent";
import { requestOwnerOrLocal } from "../config/fileHostConfigStore.js";
import {
  hasStoredMcpGrant,
  mcpReconnectNeeded,
  mcpSignInsInStore,
  reconnectNeededMessage,
  ownerHasStoredSignIns,
  readMcpGrantTokens,
  storedMcpSignsIn,
  useHostMcpGrantEnv,
  type McpSignInServer,
} from "../config/mcpOAuth.js";
import { mcpAdapterServerName } from "../config/mcpToolCache.js";
import { runWithOwner } from "../owner/context.js";
import type { OwnerScope } from "../owner/ownerScope.js";
import {
  StageMcpError,
  type ResolvedMcpServers,
} from "../config/resolveStageMcpServers.js";
import { underOwnNames } from "./mcpAdapterNames.js";
import { guardMcpServerRequests, installMcpFetchGuard } from "./mcpWireStrip.js";
import { mcpSignInPlaceholder, underSessionSignIns, type McpSessionSignIns } from "./mcpOAuthWire.js";
import { splitToolRules } from "./mcpToolRules.js";
import { openMcpToolGate } from "./mcpToolGate.js";
import { globalStageflowHome } from "../project/globalHome.js";
import { TOOL_OUTPUT_HARD_CEILING_BYTES } from "./toolOutputBudget.js";

export const STAGEFLOW_PI_MCP_EXTENSION_NAME = "stageflow-mcp";

const MCP_STATUS_EVENT = "pi-mcp-adapter/status/v1";
const DEFAULT_ISOLATED_MCP_CONNECT_TIMEOUT_MS = 30_000;
const STATUS_POLL_MS = 50;
const PI_MCP_ADAPTER_SPEC: string = "pi-mcp-adapter";

export function jitiFsCacheDir(): string {
  return path.join(globalStageflowHome(), "cache", "jiti");
}

export function resetCreateMcpAdapterCacheForTests(): void {
  cachedCreateMcpAdapter = undefined;
}

type IsolatedMcpSettings = {
  /** Host-keyed file store for OAuth tokens; set only when a URL server is attached. */
  oauthCredentialStore?: "encrypted-file";
  directTools: true;
  elicitation: false;
  hostConfigDiscovery: "off";
  scriptMode: false;
  disableProxyTool: true;
  sampling: false;
  outputGuard: {
    maxBytes: number;
    maxLines: number;
    detailsMaxBytes: number;
  };
};

type IsolatedMcpServerEntry = Record<string, unknown> & {
  lifecycle: "eager";
  directTools: true;
};

type IsolatedMcpConfig = {
  mcpServers: Record<string, IsolatedMcpServerEntry>;
  settings: IsolatedMcpSettings;
};

type CreateMcpAdapter = (options: {
  config: IsolatedMcpConfig;
}) => ExtensionFactory;

type IsolatedMcpServerRuntimeStatus =
  | "connected"
  | "cached"
  | "failed"
  | "needs-auth"
  | "not-connected"
  | "disabled";

type IsolatedMcpStatusServer = {
  name: string;
  status: IsolatedMcpServerRuntimeStatus;
};

type IsolatedMcpStatusSnapshot = {
  servers: ReadonlyArray<IsolatedMcpStatusServer>;
};

type IsolatedMcpStatusSource = {
  read?: () => IsolatedMcpStatusSnapshot | undefined;
  subscribe?: (listener: (snapshot: IsolatedMcpStatusSnapshot) => void) => () => void;
};

type IsolatedMcpStatusEvents = {
  on(channel: string, handler: (data: unknown) => void): (() => void) | void;
  off?(channel: string, handler: (data: unknown) => void): void;
};

export type IsolatedMcpAttachOptions = {
  /** Whose servers these are. Default: the request's owner. */
  owner?: OwnerScope;
  timeoutMs?: number;
  /** Whether an Ask tool can be put to a person (an agent session). Otherwise it is refused. */
  canAsk?: boolean;
};

export type IsolatedMcpAttach = {
  extensionFactories: InlineExtension[] | undefined;
  eventBus: EventBus | undefined;
  connecting: Promise<void> | undefined;
  cancel?: () => void;
  /** Credentials the connections have sent so far. Grows while the session runs. */
  sent?: ReadonlySet<string>;
  /** The url servers that have answered `401` so far, by declared name. Filled with a grant store only. */
  refused?: ReadonlySet<string>;
  /** Whether the tool registered under this name has to be put to a person before it runs. */
  asks?: (tool: string) => Promise<boolean>;
};

// Stages get only the declared servers' direct tools: no mcpScript sandbox and
// no `mcp` gateway. The adapter's output guard is a backstop; the stage budget
// lives in toolOutputBudgetExtension.
const ISOLATED_MCP_SETTINGS: IsolatedMcpSettings = {
  directTools: true,
  elicitation: false,
  hostConfigDiscovery: "off",
  scriptMode: false,
  disableProxyTool: true,
  // A server may not ask the Host to call a model.
  sampling: false,
  outputGuard: {
    maxBytes: TOOL_OUTPUT_HARD_CEILING_BYTES,
    maxLines: Number.MAX_SAFE_INTEGER,
    detailsMaxBytes: 16 * 1024,
  },
};

export const UNREQUESTED_MCP_ADAPTER_TOOLS: ReadonlySet<string> = new Set([
  "mcpScript",
  "mcp",
]);

const SUCCESS_STATUSES = new Set<IsolatedMcpServerRuntimeStatus>([
  "connected",
  "cached",
]);

const FAILURE_STATUSES = new Set<IsolatedMcpServerRuntimeStatus>([
  "failed",
  "needs-auth",
  "disabled",
]);

const EMPTY_ATTACH: IsolatedMcpAttach = {
  extensionFactories: undefined,
  eventBus: undefined,
  connecting: undefined,
};

let cachedCreateMcpAdapter: CreateMcpAdapter | undefined;

function toIsolatedMcpConfig(
  snapshot: ResolvedMcpServers,
  oauth = false,
): IsolatedMcpConfig {
  const mcpServers: Record<string, IsolatedMcpServerEntry> = {};
  for (const [name, entry] of Object.entries(snapshot)) {
    const isolated: IsolatedMcpServerEntry = {
      ...entry,
      // Always eager: the adapter starts no `lazy` server whose tools it has cached, so it would never report a
      // status and the connect wait would time out.
      lifecycle: "eager",
      directTools: true,
    };
    if (typeof entry.cwd === "string") {
      isolated.cwd = entry.cwd;
    }
    mcpServers[name] = isolated;
  }
  return {
    mcpServers,
    settings: {
      ...ISOLATED_MCP_SETTINGS,
      ...(oauth ? { oauthCredentialStore: "encrypted-file" as const } : {}),
      outputGuard: { ...ISOLATED_MCP_SETTINGS.outputGuard },
    },
  };
}

function asLoadError(cause: unknown): Error {
  return cause instanceof Error ? cause : new Error(String(cause));
}

function loadCreateMcpAdapterEffect(): Effect.Effect<CreateMcpAdapter, Error> {
  return Effect.tryPromise({
    try: async () => {
      if (cachedCreateMcpAdapter !== undefined) {
        return cachedCreateMcpAdapter;
      }
      try {
        const mod = (await import(PI_MCP_ADAPTER_SPEC)) as {
          createMcpAdapter: CreateMcpAdapter;
        };
        if (typeof mod.createMcpAdapter === "function") {
          cachedCreateMcpAdapter = mod.createMcpAdapter;
          return cachedCreateMcpAdapter;
        }
      } catch {
      }
      const { createJiti } = await import("jiti/static");
      const jiti = createJiti(import.meta.url, { fsCache: jitiFsCacheDir() });
      const mod = (await jiti.import(PI_MCP_ADAPTER_SPEC)) as {
        createMcpAdapter: CreateMcpAdapter;
      };
      cachedCreateMcpAdapter = mod.createMcpAdapter;
      return cachedCreateMcpAdapter;
    },
    catch: asLoadError,
  });
}

async function loadCreateMcpAdapter(): Promise<CreateMcpAdapter> {
  return runEffect(loadCreateMcpAdapterEffect());
}

function isRuntimeStatus(value: string): value is IsolatedMcpServerRuntimeStatus {
  return (
    value === "connected" ||
    value === "cached" ||
    value === "failed" ||
    value === "needs-auth" ||
    value === "not-connected" ||
    value === "disabled"
  );
}

function asIsolatedMcpStatusSnapshot(
  data: unknown,
): IsolatedMcpStatusSnapshot | undefined {
  if (data === null || typeof data !== "object") return undefined;
  const servers = (data as { servers?: unknown }).servers;
  if (!Array.isArray(servers)) return undefined;
  const parsed: IsolatedMcpStatusServer[] = [];
  for (const entry of servers) {
    if (entry === null || typeof entry !== "object") continue;
    const name = (entry as { name?: unknown }).name;
    const status = (entry as { status?: unknown }).status;
    if (typeof name !== "string" || typeof status !== "string") continue;
    if (!isRuntimeStatus(status)) continue;
    parsed.push({ name, status });
  }
  return { servers: parsed };
}

function mcpStatusSourceFromEvents(
  events: IsolatedMcpStatusEvents,
): IsolatedMcpStatusSource {
  return {
    subscribe(listener) {
      const handler = (data: unknown) => {
        const snapshot = asIsolatedMcpStatusSnapshot(data);
        if (snapshot) listener(snapshot);
      };
      const unsubscribe = events.on(MCP_STATUS_EVENT, handler);
      if (typeof unsubscribe === "function") return unsubscribe;
      return () => {
        events.off?.(MCP_STATUS_EVENT, handler);
      };
    },
  };
}

/** The owner whose sign-ins a connection uses, and the servers that refused it for want of one. */
type ConnectContext = { owner: OwnerScope; refused: ReadonlySet<string> };

async function connectFailed(name: string, status: string, context: ConnectContext): Promise<StageMcpError> {
  const why = await runWithOwner(context.owner, () => mcpReconnectNeeded(name)).catch(() => false)
    ? ` ${reconnectNeededMessage(name)}`
    : "";
  // With no token of its own the adapter cannot tell that a server wants a sign-in.
  const shown = context.refused.has(name) ? "needs-auth" : status;
  return new StageMcpError(
    `MCP server "${name}" failed to connect (status: ${shown})${why}`,
    "connect_failed",
  );
}

async function timeoutError(pendingNames: readonly string[], context: ConnectContext): Promise<StageMcpError> {
  if (pendingNames.length === 1) {
    return connectFailed(pendingNames[0]!, "timed out", context);
  }
  const listed = pendingNames.map((name) => `"${name}"`).join(", ");
  return new StageMcpError(
    `MCP servers ${listed} failed to connect (status: timed out)`,
    "connect_failed",
  );
}

function evaluateConnectStatus(
  serverNames: readonly string[],
  snapshot: IsolatedMcpStatusSnapshot | undefined,
): { kind: "ok" } | { kind: "wait"; pending: string[] } | { kind: "fail"; name: string; status: string } {
  if (snapshot === undefined) {
    return { kind: "wait", pending: [...serverNames] };
  }
  const byName = new Map(snapshot.servers.map((entry) => [entry.name, entry]));
  const pending: string[] = [];
  for (const name of serverNames) {
    const entry = byName.get(name);
    if (entry === undefined || entry.status === "not-connected") {
      pending.push(name);
      continue;
    }
    if (FAILURE_STATUSES.has(entry.status)) {
      return { kind: "fail", name, status: entry.status };
    }
    if (!SUCCESS_STATUSES.has(entry.status)) {
      pending.push(name);
    }
  }
  if (pending.length > 0) {
    return { kind: "wait", pending };
  }
  return { kind: "ok" };
}

function waitForIsolatedMcpConnect(
  snapshot: ResolvedMcpServers,
  source: IsolatedMcpStatusSource,
  context: ConnectContext,
  options?: IsolatedMcpAttachOptions,
): { connecting: Promise<void>; cancel: () => void } {
  const serverNames = Object.keys(snapshot);
  const timeoutMs = options?.timeoutMs ?? DEFAULT_ISOLATED_MCP_CONNECT_TIMEOUT_MS;
  let lastSnapshot = source.read?.();
  let finish: (error?: StageMcpError | Promise<StageMcpError>) => void = () => {};

  const connecting = new Promise<void>((resolve, reject) => {
    let settled = false;
    let unsubscribe: (() => void) | undefined;
    let poll: ReturnType<typeof setInterval> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;

    finish = (error?: StageMcpError | Promise<StageMcpError>) => {
      if (settled) return;
      settled = true;
      unsubscribe?.();
      if (poll !== undefined) clearInterval(poll);
      if (timer !== undefined) clearTimeout(timer);
      if (error) void Promise.resolve(error).then(reject, reject);
      else resolve();
    };

    const consider = (next: IsolatedMcpStatusSnapshot | undefined) => {
      if (next !== undefined) lastSnapshot = next;
      const result = evaluateConnectStatus(serverNames, lastSnapshot);
      if (result.kind === "ok") {
        finish();
        return;
      }
      if (result.kind === "fail") {
        finish(connectFailed(result.name, result.status, context));
      }
    };

    consider(lastSnapshot);
    if (settled) return;

    unsubscribe = source.subscribe?.((next) => consider(next));
    consider(source.read?.());
    if (settled) return;

    if (source.read) {
      poll = setInterval(() => consider(source.read?.()), STATUS_POLL_MS);
    }

    timer = setTimeout(() => {
      const pending = evaluateConnectStatus(serverNames, lastSnapshot);
      finish(
        timeoutError(pending.kind === "wait" ? pending.pending : serverNames, context),
      );
    }, timeoutMs);
  });

  return {
    connecting,
    cancel() {
      void connecting.then(() => undefined, () => undefined);
      finish(new StageMcpError("MCP connect wait cancelled", "connect_failed"));
    },
  };
}

export function emitIsolatedMcpStatus(
  eventBus: EventBus,
  servers: ReadonlyArray<{ name: string; status: string }>,
): void {
  eventBus.emit(MCP_STATUS_EVENT, { servers });
}

/** An entry that connects with what it declares and no sign-in kept on this Host. */
function withoutStoredSignIn(entry: Record<string, unknown>): Record<string, unknown> {
  const { bearerTokenStore: _store, ...rest } = entry;
  return { ...rest, oauth: false, ...(rest.auth === "bearer" ? {} : { auth: false }) };
}

/**
 * Whether a connection to `entry` could carry a sign-in from a grant store: a url server that brings no credential of
 * its own and does not switch sign-in off.
 */
function takesStoredSignIn(entry: Record<string, unknown>): entry is Record<string, unknown> & { url: string } {
  const { url, headers, auth, oauth, bearerToken, bearerTokenEnv, bearerTokenStore } = entry;
  if (typeof url !== "string" || oauth === false || (auth !== undefined && auth !== "oauth")) return false;
  if (bearerToken !== undefined || bearerTokenEnv !== undefined || bearerTokenStore !== undefined) return false;
  const names = headers !== null && typeof headers === "object" ? Object.keys(headers) : [];
  return !names.some((header) => header.toLowerCase() === "authorization");
}

/**
 * The adapter uses no stored sign-in for an entry with headers of its own unless the entry says `auth: "oauth"`.
 * Say it for a server this Host holds a sign-in for.
 */
async function withStoredSignIn(name: string, entry: Record<string, unknown>): Promise<Record<string, unknown>> {
  const { url, headers, auth, oauth, bearerToken, bearerTokenEnv } = entry;
  if (typeof url !== "string" || auth !== undefined || oauth === false) return entry;
  if (bearerToken !== undefined || bearerTokenEnv !== undefined) return entry;
  const names = headers !== null && typeof headers === "object" ? Object.keys(headers) : [];
  if (names.length === 0 || names.some((header) => header.toLowerCase() === "authorization")) return entry;
  if (!hasStoredMcpGrant(name)) return entry;
  try {
    return (await readMcpGrantTokens(name, url)) === undefined ? entry : { ...entry, auth: "oauth" };
  } catch {
    return entry;
  }
}

export async function attachIsolatedMcp(
  snapshot?: ResolvedMcpServers,
  options?: IsolatedMcpAttachOptions,
): Promise<IsolatedMcpAttach> {
  if (snapshot === undefined || Object.keys(snapshot).length === 0) {
    return EMPTY_ATTACH;
  }
  const createMcpAdapter = await runEffect(loadCreateMcpAdapterEffect());
  const owner = options?.owner ?? requestOwnerOrLocal();
  const signsIn = ownerHasStoredSignIns(owner);
  const names = new Map(Object.keys(snapshot).map((name) => [name, mcpAdapterServerName(name, owner)]));
  const servers: ResolvedMcpServers = {};
  const inStore = mcpSignInsInStore();
  const stored = new Map<string, McpSignInServer>();
  const urls = new Map<string, string>();
  for (const [name, declared] of Object.entries(snapshot)) {
    const own = names.get(name)!;
    // The tool rules are applied by the gate, which can also ask.
    const entry = splitToolRules(declared).entry;
    if (inStore && takesStoredSignIn(entry)) {
      const headers = entry.headers as Record<string, string> | undefined;
      const server: McpSignInServer = { name, url: entry.url, oauth: entry.oauth, ...(headers ? { headers } : {}) };
      // A sign-in that cannot be read must not stop servers that need none. Its server is then not taken for one to
      // sign in to: it fails to connect.
      const signedIn = await runWithOwner(owner, () => storedMcpSignsIn(server)).catch(() => undefined);
      if (signedIn !== undefined) urls.set(name, entry.url);
      if (signedIn) {
        const placeholder = mcpSignInPlaceholder(owner, name);
        stored.set(placeholder, server);
        servers[own] = { ...withoutStoredSignIn(entry), headers: { ...headers, Authorization: placeholder } };
      } else {
        servers[own] = withoutStoredSignIn(entry);
      }
    } else if (inStore) {
      // The adapter is to keep no sign-in of its own. A local owner's command server, or the bearer token it saved with
      // the adapter, is left as declared.
      const asDeclared = own === name && (typeof entry.url !== "string" || entry.bearerTokenStore !== undefined);
      servers[own] = asDeclared ? entry : withoutStoredSignIn(entry);
    } else {
      servers[own] = signsIn
        ? await runWithOwner(owner, () => withStoredSignIn(own, entry))
        : withoutStoredSignIn(entry);
    }
  }
  let oauth = false;
  if (!inStore && signsIn && Object.values(snapshot).some((entry) => typeof entry.url === "string")) {
    try {
      useHostMcpGrantEnv();
      oauth = true;
    } catch {
      // Sign-in is optional; a store that cannot be prepared must not stop servers that need none.
    }
  }
  const sent = new Set<string>();
  for (const entry of Object.values(servers)) guardMcpServerRequests(entry, sent);
  installMcpFetchGuard();
  const refused = new Set<string>();
  const session: McpSessionSignIns = {
    owner,
    ...(inStore ? { stored, refused: { urls, names: refused } } : {}),
    servers: signsIn && !inStore
      ? Object.entries(servers).flatMap(([name, entry]) => (typeof entry.url === "string" ? [{ name, url: entry.url }] : []))
      : [],
  };
  const gate = await openMcpToolGate({ servers: snapshot, names, owner, canAsk: options?.canAsk === true });
  const adapter = createMcpAdapter({
    config: toIsolatedMcpConfig(servers, oauth),
  });
  const entries = Object.fromEntries([...names].map(([name, own]) => [name, servers[own]!]));
  const tools = underOwnNames(underSessionSignIns(adapter, session), names, gate, entries);
  const extensionFactories: InlineExtension[] = [
    {
      name: STAGEFLOW_PI_MCP_EXTENSION_NAME,
      factory: tools.factory,
    },
  ];
  const eventBus = createEventBus();
  const wait = waitForIsolatedMcpConnect(
    snapshot,
    mcpStatusSourceFromEvents(eventBus),
    { owner, refused },
    options,
  );
  const connecting = wait.connecting.then(() => gate.save(), (error: unknown) => gate.save().then(() => { throw error; }));
  const { cancel } = wait;
  // A caller may await it long after it failed; until then the rejection is not an unhandled one.
  void connecting.catch(() => undefined);
  return { extensionFactories, eventBus, connecting, cancel, sent, asks: tools.asks, ...(inStore ? { refused } : {}) };
}
