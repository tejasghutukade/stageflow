import { Effect } from "effect";
import { runEffect } from "../effect/runEffect.js";
import { stopArtifactSearchRepair } from "../artifacts/search.js";
import { stageflowHomeId } from "../diagnostics/checks.js";
import {
  createServer,
  type IncomingMessage,
  type RequestListener,
  type ServerResponse,
  type Server,
} from "node:http";
import type { RunStore } from "../runstore/port.js";
import type { RunManager } from "../runtime/runManager.js";
import type { RunChangeBus } from "../runtime/runChangeBus.js";
import { logger as rootLogger } from "../logging/logger.js";
import type { StageflowHostBootstrap } from "./bootstrap.js";
import type { DrainableHostHooks } from "./shutdown.js";
import {
  allowListenAddress,
  assertAllowedHttpAccess,
  isLoopbackRemoteAddress,
  resolveAllowedHosts,
  type AllowedHosts,
} from "./allowedHosts.js";
import {
  authHintBody,
  DEFAULT_CALLER_ID,
  enforceBearerAuth,
  hasAnyToken,
  loadControlTokens,
  requiredScopeFor,
  resolveClientBearerToken,
  tokenAccessScope,
  type ControlTokens,
} from "./controlToken.js";
import { runInHost, runWithOwner } from "../owner/context.js";
import { insufficientScopeBody, narrowerScope, runWithAccess, scopeAllows } from "../owner/access.js";
import { resolveRequestOwner } from "./requestOwner.js";
import {
  requestAuthFromBearer,
  runWithRequestAuth,
} from "./requestAuthContext.js";
import { advertisedHost } from "./listenHost.js";
import { handleLivez, handleReadyz } from "./healthSurfaces.js";
import { a2aStatusView } from "../a2a/errorText.js";
import { capabilityDisabledBody, disabledRouteCapability } from "./hostCapabilities.js";

export const DEFAULT_PORT = 3847;
export const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;
export const DEFAULT_MAX_CONNECTIONS = 256;

const log = rootLogger.child({ component: "http" });

function hostHttpCall<A>(run: () => Promise<A>): Promise<A> {
  return runEffect(
    Effect.tryPromise({
      try: run,
      catch: (cause): Error =>
        cause instanceof Error ? cause : new Error(String(cause)),
    }),
  );
}

export function json(
  res: ServerResponse,
  status: number,
  body: unknown,
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

export type HttpHostRouteContext = {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  pathname: string;
  method: string;
  json: typeof json;
  boot: StageflowHostBootstrap;
};

export type BoundHostPort = {
  server: Server;
  setRequestHandler: (handler: RequestListener) => void;
};

export type CreateHttpHostOptions = {
  boot: StageflowHostBootstrap;
  host: string;
  port: number;
  routes: (ctx: HttpHostRouteContext) => Promise<boolean | void>;
  allowedHosts?: AllowedHosts;
  controlTokens?: ControlTokens;
  /** The embedder passed `controlTokens`: the auth hint names no token file. */
  controlTokensInjected?: boolean;
  /** Where `controlTokens` were read from, for the auth hint. Default: `process.env`. */
  env?: NodeJS.ProcessEnv;
  requestTimeoutMs?: number;
  maxConnections?: number;
  /** Already listening. createHttpHost installs the request handler and does not bind again. */
  bound?: BoundHostPort;
};

function listenServer(server: Server, host: string, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (err: Error) => {
      server.off("error", onError);
      reject(err);
    };
    server.once("error", onError);
    server.listen(port, host, () => {
      server.off("error", onError);
      resolve();
    });
  });
}

/**
 * Bind the host port before startup mutates run data. Connections are dropped
 * until {@link createHttpHost} installs the real handler. A failure is the
 * Node listen error (EADDRINUSE when another host already owns the port).
 */
/** The data directory's id, so a probe can tell this booting Host from one using another directory. */
function startingHomeId(): string | undefined {
  try {
    return stageflowHomeId();
  } catch {
    return undefined;
  }
}

function startingResponse(req: IncomingMessage, res: ServerResponse): void {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const method = req.method ?? "GET";
  const live = url.pathname === "/livez" && (method === "GET" || method === "HEAD");
  const body = live
    ? { ok: true, status: "starting", service: "stageflow", home_id: startingHomeId() }
    : { status: "starting" };
  const payload = JSON.stringify(body);
  res.writeHead(live ? 200 : 503, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
    ...(live ? {} : { "Retry-After": "1" }),
  });
  res.end(payload);
}

export async function bindHostPort(host: string, port: number): Promise<BoundHostPort> {
  let requestHandler: RequestListener = (req, res) => {
    req.socket?.on("error", () => undefined);
    startingResponse(req, res);
  };
  const server = createServer((req, res) => {
    requestHandler(req, res);
  });
  try {
    await hostHttpCall(() => listenServer(server, host, port));
  } catch (err) {
    server.close(() => undefined);
    throw err;
  }
  return {
    server,
    setRequestHandler(next) {
      requestHandler = next;
    },
  };
}

export type HttpHostEnvelope = {
  server: Server;
  port: number;
  host: string;
  url: string;
  mcpUrl: string;
  manager?: RunManager;
  store?: RunStore;
  runChangeBus: RunChangeBus;
  mcpStateless: boolean;
  shutdownHooks?: DrainableHostHooks;
};

function resolveRequestTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.STAGEFLOW_REQUEST_TIMEOUT_MS;
  if (raw === undefined || raw.trim() === "") return DEFAULT_REQUEST_TIMEOUT_MS;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return DEFAULT_REQUEST_TIMEOUT_MS;
  return n;
}

function resolveMaxConnections(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.STAGEFLOW_MAX_CONNECTIONS;
  if (raw === undefined || raw.trim() === "") return DEFAULT_MAX_CONNECTIONS;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_MAX_CONNECTIONS;
  return Math.floor(n);
}

export async function createHttpHost(
  options: CreateHttpHostOptions,
): Promise<HttpHostEnvelope> {
  const { boot, host, port, routes } = options;
  const allowedHosts = options.allowedHosts ?? resolveAllowedHosts();
  const controlTokens = options.controlTokens ?? loadControlTokens();
  const requestTimeoutMs =
    options.requestTimeoutMs ?? resolveRequestTimeoutMs();
  const maxConnections = options.maxConnections ?? resolveMaxConnections();

  const handleRequest = (req: IncomingMessage, res: ServerResponse): Promise<void> =>
    runInHost(boot.hostOwner, () => serveRequest(req, res));
  const serveRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const method = req.method ?? "GET";
    const url = new URL(req.url ?? "/", `http://${advertisedHost(host)}:${port}`);
    const pathname = url.pathname;

    if (
      (pathname === "/livez" || pathname === "/readyz" || pathname === "/api/auth-hint") &&
      (method === "GET" || method === "HEAD")
    ) {
      if (!assertAllowedHttpAccess(allowedHosts, req, res)) return;
      if (pathname === "/api/auth-hint") {
        json(res, 200, authHintBody(req.socket?.remoteAddress, options.env ?? process.env, { tokensInjected: options.controlTokensInjected === true }));
        return;
      }
      if (pathname === "/livez") {
        handleLivez(req, res);
        return;
      }
      await hostHttpCall(() => handleReadyz(req, res, boot));
      return;
    }

    if (pathname === "/api/a2a/status" && method === "GET") {
      if (!assertAllowedHttpAccess(allowedHosts, req, res)) return;
      if (boot.serveBlocked !== undefined) {
        json(res, 503, {
          error: boot.serveBlocked.reason,
          code: boot.serveBlocked.code,
        });
        return;
      }
      const a2aAuth = enforceBearerAuth(controlTokens, req, res, "read");
      if (!a2aAuth.ok) return;
      if (disabledRouteCapability(method, pathname) !== undefined) {
        json(res, 403, capabilityDisabledBody("a2a"));
        return;
      }
      json(res, 200, boot.a2a ? a2aStatusView(boot.a2a.status) : { state: "disabled" });
      return;
    }
    if (boot.serveBlocked !== undefined) {
      const a2aOwned =
        pathname === "/a2a" ||
        pathname === "/.well-known/agent-card.json" ||
        pathname.startsWith("/a2a/contracts/") ||
        pathname.startsWith("/a2a/artifacts/") ||
        pathname.startsWith("/a2a-owners/");
      if (a2aOwned) {
        if (!assertAllowedHttpAccess(allowedHosts, req, res)) return;
        json(res, 503, {
          error: boot.serveBlocked.reason,
          code: boot.serveBlocked.code,
        });
        return;
      }
    }
    // A2A's own endpoints sit outside `/api`: refused here, before the protocol handlers.
    if (!pathname.startsWith("/api/") && disabledRouteCapability(method, pathname) === "a2a") {
      if (!assertAllowedHttpAccess(allowedHosts, req, res)) return;
      json(res, 403, capabilityDisabledBody("a2a"));
      return;
    }
    if (boot.a2a && (await hostHttpCall(() => boot.a2a!.handle(req, res, pathname)))) return;
    // Another owner's endpoint authenticates its callers itself and runs as that owner.
    if (boot.a2aEndpoints && (await hostHttpCall(() => boot.a2aEndpoints!.handle(req, res, pathname)))) return;

    if (pathname === "/mcp") {
      if (!assertAllowedHttpAccess(allowedHosts, req, res)) return;
      if (boot.serveBlocked !== undefined) {
        json(res, 503, {
          error: boot.serveBlocked.reason,
          code: boot.serveBlocked.code,
        });
        return;
      }
      const mcpAuth = enforceBearerAuth(controlTokens, req, res, "drive");
      if (!mcpAuth.ok) return;
      res.setTimeout(0);
      try {
        const auth = requestAuthFromBearer(mcpAuth.auth, "mcp");
        const resolved = await resolveRequestOwner(
          boot.ownerResolver,
          { surface: "mcp", callerId: auth?.caller_id ?? null, request: req },
          res,
        );
        if (resolved === undefined) return;
        const { owner, actor } = resolved;
        const tokenScope = mcpAuth.auth ? tokenAccessScope(mcpAuth.auth.scope) : "manage";
        const access = { scope: narrowerScope(tokenScope, actor?.scope ?? "manage"), ...(actor ? { actor } : {}) };
        await hostHttpCall(() =>
          runWithRequestAuth(auth, () =>
            runWithAccess(access, () =>
              runWithOwner(owner, () => hostHttpCall(() => boot.mcpHandler.handle(req, res))),
            ),
          ),
        );
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        log.error("mcp.handler_error", message);
        if (!res.headersSent) {
          res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
          res.end(message);
        }
      }
      return;
    }

    if (pathname === "/api/console-login" && method === "POST") {
      if (!assertAllowedHttpAccess(allowedHosts, req, res)) return;
      await hostHttpCall(() =>
        boot.consoleLogin.handleLogin(req, res, () => resolveClientBearerToken("POST")),
      );
      return;
    }
    if (pathname === "/api/console-login/mint" && method === "POST") {
      if (!assertAllowedHttpAccess(allowedHosts, req, res)) return;
      if (!isLoopbackRemoteAddress(req.socket?.remoteAddress)) {
        json(res, 403, { error: "loopback only" });
        return;
      }
      // Only the main drive token may mint: a named token must not trade up to it, and with no token there is nothing to protect.
      if (!hasAnyToken(controlTokens)) {
        json(res, 403, { error: "no control token configured" });
        return;
      }
      const mintAuth = enforceBearerAuth(controlTokens, req, res, "manage");
      if (!mintAuth.ok) return;
      if (mintAuth.auth?.caller_id !== DEFAULT_CALLER_ID) {
        json(res, 403, { error: "main control token required" });
        return;
      }
      // The code is traded for the full control token, so a narrowed person may not mint one.
      const minter = await resolveRequestOwner(boot.ownerResolver, { surface: "rest", callerId: DEFAULT_CALLER_ID, request: req }, res);
      if (minter === undefined) return;
      if (!scopeAllows(minter.actor?.scope ?? "manage", "manage")) {
        json(res, 403, insufficientScopeBody("manage"));
        return;
      }
      boot.consoleLogin.handleMint(req, res);
      return;
    }

    const handled = await hostHttpCall(() =>
      routes({
        req,
        res,
        url,
        pathname,
        method,
        json,
        boot,
      }),
    );
    if (handled) return;
    json(res, 404, { error: "Not found" });
  };

  const server = options.bound?.server ?? createServer(handleRequest);
  if (options.bound) {
    options.bound.setRequestHandler(handleRequest);
  }

  // requestTimeout bounds receiving the request body (408); idle socket timeout
  // stays 0 so MCP SSE can outlive requestTimeout.
  server.requestTimeout = requestTimeoutMs;
  server.maxConnections = maxConnections;

  let mcpClosed: Promise<void> | undefined;
  const closeMcp = (): Promise<void> => (mcpClosed ??= boot.mcpHandler.close());
  const shutdownHooks: DrainableHostHooks = {
    abortWaits: () => {
      boot.mcpHandler.abortWaits?.();
      boot.a2a?.abortWaits();
      boot.a2aEndpoints?.abortWaits();
    },
    closeMcp,
    stopTimers: () => boot.stopTimerDriver(),
    ...(boot.evalRunManager ? { drainEvals: (timeoutMs: number) => boot.evalRunManager!.drain(timeoutMs) } : {}),
  };

  server.on("close", () => {
    stopArtifactSearchRepair();
    boot.stopGcInterval();
    boot.stopStageHeartbeat();
    boot.stopScheduleSource();
    boot.stopGithubPollSource();
    void boot.stopTimerDriver();
    boot.stopEmailSource();
    void closeMcp();
  });

  if (options.bound === undefined) {
    await hostHttpCall(() => listenServer(server, host, port));
  }

  server.on("error", (err) => {
    log.error("host.server_error", err instanceof Error ? err.message : String(err));
  });

  const address = server.address();
  const boundPort =
    address && typeof address !== "string" ? address.port : port;
  allowListenAddress(allowedHosts, host, boundPort);
  const publicHost = advertisedHost(host);
  const url = `http://${publicHost}:${boundPort}`;
  const mcpUrl = `${url}/mcp`;
  log.info("host.listening", `listening on ${url}`, {
    host,
    port: boundPort,
    mcp_url: mcpUrl,
  });
  return {
    server,
    port: boundPort,
    host,
    url,
    mcpUrl,
    manager: boot.manager,
    store: boot.store,
    runChangeBus: boot.runChangeBus,
    mcpStateless: boot.mcpStateless,
    shutdownHooks,
  };
}

export { requiredScopeFor };
