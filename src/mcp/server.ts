import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { NodeStreamableHTTPServerTransport } from "@modelcontextprotocol/node";
import { Effect, Exit, Scope } from "effect";
import {
  isInitializeRequest,
  type JSONRPCMessage,
  McpServer,
} from "@modelcontextprotocol/server";
import { runEffect } from "../effect/runEffect.js";
import { getRequestOwner } from "../owner/context.js";
import { sameOwner, type OwnerScope } from "../owner/ownerScope.js";
import type { RunStore } from "../runstore/port.js";
import type { RunChangeBus } from "../runtime/runChangeBus.js";
import type { McpHttpDeps, McpToolDeps } from "./deps.js";
import { callerMay } from "../owner/access.js";
import { mcpToolScope } from "./toolScopes.js";
import { registerRunResources, runResourceUri } from "./resources.js";
import { registerMcpTools } from "./tools.js";
import {
  resolveLoadedToolsetIds,
  resolveToolsets,
  toolsetsQueryFromUrl,
  unknownToolsetsMessage,
} from "./toolsets.js";
import type { ToolsetId } from "../toolkit/meta.js";

export type { McpHttpDeps, McpToolDeps };

export type McpHttpOptions = {
  /** Test/debug escape hatch — per-request create/teardown (no sessions). */
  mcpStateless?: boolean;
};

type SessionEntry = {
  /** The owner that opened the session; requests from another owner do not find it. */
  owner: OwnerScope;
  transport: NodeStreamableHTTPServerTransport;
  server: McpServer;
  scope: Scope.Closeable;
  releaseTransport: boolean;
};

function jsonRpcError(
  res: ServerResponse,
  status: number,
  code: number,
  message: string,
): void {
  const payload = JSON.stringify({
    jsonrpc: "2.0",
    error: { code, message },
    id: null,
  });
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  if (chunks.length === 0) return undefined;
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
}

function sessionIdFromRequest(req: IncomingMessage): string | undefined {
  const raw = req.headers["mcp-session-id"];
  if (typeof raw === "string" && raw.length > 0) return raw;
  if (Array.isArray(raw) && typeof raw[0] === "string" && raw[0].length > 0) {
    return raw[0];
  }
  return undefined;
}

function toolDepsFrom(deps: McpHttpDeps): McpToolDeps {
  return {
    manager: deps.manager,
    store: deps.store,
    cwd: deps.cwd,
    ...(deps.agentDir !== undefined ? { agentDir: deps.agentDir } : {}),
    ...(deps.providerAuthContext !== undefined
      ? { providerAuthContext: deps.providerAuthContext }
      : {}),
    ...(deps.projectRoot !== undefined ? { projectRoot: deps.projectRoot } : {}),
    ...(deps.providerBoot !== undefined ? { providerBoot: deps.providerBoot } : {}),
    ...(deps.agentService !== undefined ? { agentService: deps.agentService } : {}),
    ...(deps.ownerRoots !== undefined ? { ownerRoots: deps.ownerRoots } : {}),
    ...(deps.functionService !== undefined ? { functionService: deps.functionService } : {}),
    ...(deps.catalogDefinitions !== undefined ? { catalogDefinitions: deps.catalogDefinitions } : {}),
    ...(deps.functionInvoker !== undefined ? { functionInvoker: deps.functionInvoker } : {}),
    ...(deps.agentChat !== undefined ? { agentChat: deps.agentChat } : {}),
    ...(deps.agentConversationBackend !== undefined
      ? { agentConversationBackend: deps.agentConversationBackend }
      : {}),
    ...(deps.evalRunManager !== undefined ? { evalRunManager: deps.evalRunManager } : {}),
    ...(deps.evalEngineStatus !== undefined ? { evalEngineStatus: deps.evalEngineStatus } : {}),
    ...(deps.triage !== undefined ? { triage: deps.triage } : {}),
    ...(deps.channels !== undefined ? { channels: deps.channels } : {}),
    ...(deps.memories !== undefined ? { memories: deps.memories } : {}),
    ...(deps.modelCatalog !== undefined ? { modelCatalog: deps.modelCatalog } : {}),
    ...(deps.artifacts !== undefined ? { artifacts: deps.artifacts } : {}),
    ...(deps.cardRate !== undefined ? { cardRate: deps.cardRate } : {}),
    ...(deps.issueFetch !== undefined ? { issueFetch: deps.issueFetch } : {}),
  };
}

/** Tells a session about changes to its owner's runs only; another owner's run ids never reach it. */
function attachBusNotifications(
  server: McpServer,
  bus: RunChangeBus,
  owner: OwnerScope,
  store: Pick<RunStore, "readRunMeta">,
): () => void {
  return bus.on((event) => {
    void (async () => {
      let runOwner: string;
      try {
        runOwner = (await store.readRunMeta(owner, event.runId)).ownerScope;
      } catch {
        return;
      }
      if (runOwner !== owner.id) return;
      const uri = runResourceUri(event.runId);
      await server.server.sendResourceUpdated({ uri }).catch(() => undefined);
      if (event.kind === "created") {
        await server.server.sendResourceListChanged().catch(() => undefined);
      }
    })();
  });
}

function mcpSessionBaseUrlFromRequest(req: IncomingMessage): string | undefined {
  const host = req.headers.host;
  if (typeof host !== "string" || host.length === 0) return undefined;
  const encrypted = (req.socket as { encrypted?: boolean }).encrypted === true;
  return `${encrypted ? "https" : "http"}://${host}`;
}

function toolDepsWithSession(
  deps: McpToolDeps,
  req: IncomingMessage,
  loadedToolsetIds: readonly ToolsetId[],
): McpToolDeps {
  const baseUrl = mcpSessionBaseUrlFromRequest(req);
  if (!baseUrl) return deps;
  return {
    ...deps,
    mcpToolsetSession: { loadedToolsetIds, baseUrl },
  };
}

export function createStageflowMcpServer(
  deps: McpToolDeps,
  selectedTools?: readonly string[],
): McpServer {
  const server = new McpServer(
    {
      name: "stageflow",
      version: "0.2.0",
    },
    {
      capabilities: {
        resources: {
          subscribe: true,
          listChanged: true,
        },
      },
    },
  );
  registerMcpTools(
    server,
    deps,
    selectedTools !== undefined ? { selectedTools } : undefined,
  );
  registerRunResources(server, deps);
  return server;
}

function endCancelledRequests(transport: NodeStreamableHTTPServerTransport): void {
  const inner = transport.onmessage;
  if (inner === undefined) return;
  const cancelled = (requestId: string | number): JSONRPCMessage => ({
    jsonrpc: "2.0",
    method: "notifications/cancelled",
    params: { requestId, reason: "client disconnected" },
  });
  transport.onmessage = (message, extra) => {
    inner(message, extra);
    if ("method" in message && message.method === "notifications/cancelled") {
      const requestId = (message.params as { requestId?: string | number } | undefined)?.requestId;
      if (requestId !== undefined) transport.closeSSEStream(requestId);
      return;
    }
    if ("method" in message && "id" in message && message.id !== undefined) {
      const id = message.id;
      extra?.request?.signal.addEventListener(
        "abort",
        () => {
          inner(cancelled(id), extra);
        },
        { once: true },
      );
    }
  };
}

/** `tools/list` names only what this request may call. A session outlives a request, so it is filtered per answer. */
function listCallableToolsOnly(transport: NodeStreamableHTTPServerTransport): void {
  if (typeof transport.send !== "function") return;
  const send = transport.send.bind(transport);
  transport.send = (message, options) => {
    const result = (message as { result?: { tools?: Array<{ name: string }> } }).result;
    if (!Array.isArray(result?.tools)) return send(message, options);
    const tools = result.tools.filter((tool) => callerMay(mcpToolScope(tool.name)));
    return send({ ...message, result: { ...result, tools } } as JSONRPCMessage, options);
  };
}

async function handleStatelessMcpRequest(
  req: IncomingMessage,
  res: ServerResponse,
  deps: McpToolDeps,
): Promise<void> {
  const rawQuery = toolsetsQueryFromUrl(req.url);
  const resolved = resolveToolsets(rawQuery);
  if (!resolved.ok) {
    jsonRpcError(res, 400, -32000, unknownToolsetsMessage(resolved.unknown));
    return;
  }
  const loaded = resolveLoadedToolsetIds(rawQuery);
  if (!loaded.ok) {
    jsonRpcError(res, 400, -32000, unknownToolsetsMessage(loaded.unknown));
    return;
  }
  const server = createStageflowMcpServer(
    toolDepsWithSession(deps, req, loaded.ids),
    resolved.tools,
  );
  const transport = new NodeStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
  });
  try {
    await server.connect(transport);
    endCancelledRequests(transport);
    listCallableToolsOnly(transport);
    await transport.handleRequest(req, res);
  } finally {
    await transport.close().catch(() => undefined);
    await server.close().catch(() => undefined);
  }
}

export type McpHttpHandler = {
  handle: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
  close: () => Promise<void>;
  abortWaits?: () => void;
};

/** Stateful Streamable HTTP session host (product default) or stateless escape hatch. */
export function createMcpHttpHandler(
  deps: McpHttpDeps,
  options: McpHttpOptions = {},
): McpHttpHandler {
  const stateless = options.mcpStateless === true;
  const sessions = new Map<string, SessionEntry>();
  let sessionsScope = Scope.makeUnsafe("parallel");
  const shutdown = new AbortController();
  const tools = { ...toolDepsFrom(deps), waitSignal: shutdown.signal };

  function acquireSession(
    id: string,
    transport: NodeStreamableHTTPServerTransport,
    server: McpServer,
  ): void {
    const scope = Effect.runSync(Scope.fork(sessionsScope, "sequential"));
    const owner = getRequestOwner();
    const entry: SessionEntry = { owner, transport, server, scope, releaseTransport: true };
    const unsubscribeBus = attachBusNotifications(server, deps.runChangeBus, owner, deps.store);
    Effect.runSync(
      Scope.addFinalizer(
        scope,
        Effect.promise(async () => {
          if (sessions.get(id) === entry) sessions.delete(id);
          unsubscribeBus();
          if (entry.releaseTransport) {
            await transport.close().catch(() => undefined);
          }
          await server.close().catch(() => undefined);
        }),
      ),
    );
    sessions.set(id, entry);
  }

  async function disposeSession(
    sessionId: string,
    opts: { closeTransport: boolean },
  ): Promise<void> {
    const entry = sessions.get(sessionId);
    if (!entry) return;
    sessions.delete(sessionId);
    entry.releaseTransport = opts.closeTransport;
    await runEffect(Scope.close(entry.scope, Exit.void));
  }

  async function handleStateful(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const sessionId = sessionIdFromRequest(req);
    const method = req.method ?? "GET";

    const existing = sessionId ? sessions.get(sessionId) : undefined;
    if (existing && sameOwner(existing.owner, getRequestOwner())) {
      await existing.transport.handleRequest(req, res);
      return;
    }

    if (sessionId) {
      jsonRpcError(res, 404, -32001, "Session not found");
      return;
    }

    if (method === "POST") {
      let body: unknown;
      try {
        body = await readJsonBody(req);
      } catch {
        jsonRpcError(res, 400, -32700, "Parse error");
        return;
      }
      if (!isInitializeRequest(body)) {
        jsonRpcError(res, 400, -32000, "Bad Request: Session ID required");
        return;
      }

      const rawQuery = toolsetsQueryFromUrl(req.url);
      const resolved = resolveToolsets(rawQuery);
      if (!resolved.ok) {
        jsonRpcError(res, 400, -32000, unknownToolsetsMessage(resolved.unknown));
        return;
      }
      const loaded = resolveLoadedToolsetIds(rawQuery);
      if (!loaded.ok) {
        jsonRpcError(res, 400, -32000, unknownToolsetsMessage(loaded.unknown));
        return;
      }

      const server = createStageflowMcpServer(
        toolDepsWithSession(tools, req, loaded.ids),
        resolved.tools,
      );
      let sessionRegistered = false;
      const transport = new NodeStreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (id) => {
          acquireSession(id, transport, server);
          sessionRegistered = true;
        },
        onsessionclosed: (id) => {
          void disposeSession(id, { closeTransport: false });
        },
      });
      transport.onclose = () => {
        const id = transport.sessionId;
        if (!id) return;
        void disposeSession(id, { closeTransport: false });
      };

      try {
        await server.connect(transport);
        endCancelledRequests(transport);
        listCallableToolsOnly(transport);
        await transport.handleRequest(req, res, body);
      } finally {
        if (!sessionRegistered) {
          await transport.close().catch(() => undefined);
          await server.close().catch(() => undefined);
        }
      }
      return;
    }

    jsonRpcError(res, 400, -32000, "Bad Request: Session ID required");
  }

  return {
    handle: async (req, res) => {
      if (stateless) {
        await handleStatelessMcpRequest(req, res, tools);
        return;
      }
      await handleStateful(req, res);
    },
    abortWaits: () => shutdown.abort(),
    close: async () => {
      shutdown.abort();
      const closing = sessionsScope;
      sessionsScope = Scope.makeUnsafe("parallel");
      await runEffect(Scope.close(closing, Exit.void));
    },
  };
}

export async function handleMcpHttpRequest(
  req: IncomingMessage,
  res: ServerResponse,
  deps: McpToolDeps,
): Promise<void> {
  await handleStatelessMcpRequest(req, res, deps);
}

export function resolveMcpStateless(options?: {
  mcpStateless?: boolean;
  env?: NodeJS.ProcessEnv;
}): boolean {
  if (options?.mcpStateless === true) return true;
  const env = options?.env ?? process.env;
  return env.STAGEFLOW_MCP_STATELESS === "1";
}
