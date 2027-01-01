import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { Effect } from "effect";
import { probeProjectMcpServer } from "../agent/piIsolatedMcpProbe.js";
import { capabilityDisabledBody, isCapabilityEnabled, isLocalToolServerEntry, localToolServerRefused } from "./hostCapabilities.js";
import {
  assertServerName,
  deleteMcpSecret,
  isMcpHostFailure,
  MCP_HOST_FAILURE_STATUS,
  mcpEnvAllowNames,
  normaliseSnippet,
  parsePastedMcpJson,
  readHostMcpServers,
  readMcpSecretOrigins,
  removeHostMcpServer,
  unreadableMcpSecrets,
  requiredVars,
  saveHostMcpServer,
  setMcpSecret,
  type HostMcpError,
} from "../config/mcpHostCatalog.js";
import {
  hostOwnerOnlyMessage,
  hostOwnerOnlyReason,
  hostOwnerOnlySaveReason,
  noLocalToolsSaveReason,
  unsupportedAuthField,
} from "../config/mcpRemoteOnly.js";
import { maskEntry } from "../config/mcpRedaction.js";
import { listCachedMcpTools } from "../config/mcpToolCache.js";
import { listMcpServerTools, McpToolSettingsError, saveMcpServerTools } from "../config/mcpToolSettings.js";
import {
  completeMcpOAuth,
  forgetMcpSignIn,
  MCP_OAUTH_HTTP_STATUS,
  mcpOAuthStatus,
  McpOAuthError,
  mcpSignInsInStore,
  removeMcpOAuth,
  signOutMcpGrant,
  startMcpOAuth,
} from "../config/mcpOAuth.js";
import { mcpSignInSettings } from "../config/mcpSignInSettings.js";
import {
  listProjectMcpCatalog,
  loadMcpCatalog,
  StageMcpError,
} from "../config/resolveStageMcpServers.js";
import { runEffect } from "../effect/runEffect.js";
import { getRequestOwner, isConfinedOwner } from "../owner/context.js";
import { MCP_GRANT_KEY_PREFIX } from "../runtime/stageEnvironment.js";
import { globalStageflowHome } from "../project/globalHome.js";
import { resolveHostAgentDir } from "../project/hostAgentDir.js";
import { hostSecretSource } from "../secrets/hostSecretSource.js";
import { SecretSourceError } from "../secrets/secretSource.js";
import { SecretSourceService, secretSourceFromInstance } from "../secrets/secretSourceEffect.js";
import { HttpBodyError } from "./routeSupport.js";

export type ProjectMcpRoutesCtx = {
  projectRoot: string;
  readJsonBody: (req: IncomingMessage) => Promise<unknown>;
  json: (res: ServerResponse, status: number, body: unknown) => void;
  secretSource?: import("../secrets/secretSource.js").SecretSource;
};

async function listedMcpSecretNames(
  home: string,
  source: ProjectMcpRoutesCtx["secretSource"],
): Promise<string[]> {
  const resolved = source ?? hostSecretSource(home);
  try {
    const names = await runEffect(
      Effect.gen(function* () {
        const secrets = yield* SecretSourceService;
        return yield* secrets.list(getRequestOwner(), "mcp");
      }).pipe(Effect.provide(secretSourceFromInstance(resolved))),
    );
    return names.filter((name) => !name.startsWith(MCP_GRANT_KEY_PREFIX)).sort();
  } catch (err) {
    if (err instanceof SecretSourceError && err.code === "SECRET_STORAGE_FAILED") {
      throw unreadableMcpSecrets(home);
    }
    throw err;
  }
}

function requestAbortSignal(req: IncomingMessage): AbortSignal {
  const controller = new AbortController();
  const abort = () => {
    if (!controller.signal.aborted) controller.abort();
  };
  if (req.aborted || req.destroyed) {
    abort();
    return controller.signal;
  }
  req.once("aborted", abort);
  req.once("close", abort);
  return controller.signal;
}

/** decodeURIComponent that reports malformed percent-encoding instead of throwing. */
function decodeSegment(raw: string | undefined): string | undefined {
  try {
    return decodeURIComponent(raw ?? "");
  } catch {
    return undefined;
  }
}

export async function handleProjectMcpRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: ProjectMcpRoutesCtx,
): Promise<boolean> {
  try {
    return await handleRoutes(req, res, ctx);
  } catch (err) {
    // Host state that cannot be read is never taken for empty and never overwritten.
    if (isMcpHostFailure(err)) {
      ctx.json(res, MCP_HOST_FAILURE_STATUS[err.code], { error: err.message, code: err.code });
      return true;
    }
    throw err;
  }
}

async function handleRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: ProjectMcpRoutesCtx,
): Promise<boolean> {
  const { projectRoot, json, readJsonBody, secretSource } = ctx;
  const home = globalStageflowHome();

  /** Sends the refusal when `entry` is one only the Host's owner may use and the request's owner is another. */
  const refusedEntry = (name: string, entry: unknown): boolean => {
    if (!isConfinedOwner() || entry === null || typeof entry !== "object") return false;
    const reason = hostOwnerOnlyReason(entry as Record<string, unknown>);
    if (reason === undefined) return false;
    json(res, 403, { error: hostOwnerOnlyMessage(name, reason), code: "host_owner_only" });
    return true;
  };
  /** Sends the refusal when another owner than the Host's saves something this Host would not run or keep for it. */
  const refusedSave = (name: string, raw: unknown): boolean => {
    if (!isConfinedOwner() || raw === null || typeof raw !== "object" || Array.isArray(raw)) return false;
    const entry = normaliseSnippet(raw as Record<string, unknown>);
    const reason = hostOwnerOnlySaveReason(entry);
    if (reason !== undefined) {
      json(res, 403, { error: hostOwnerOnlyMessage(name, reason), code: "host_owner_only" });
      return true;
    }
    const field = unsupportedAuthField(entry, mcpSignInsInStore());
    if (field === undefined) return false;
    json(res, 400, {
      error: `MCP server "${name}" uses "${field}", which this Host does not keep for your owner. Remove it and send the token in headers: {"Authorization": "Bearer <token>"}.`,
      code: "unsupported_auth",
    });
    return true;
  };
  /** Sends the refusal when `local_tool_servers` is off and a URL entry runs a command or reads the environment. */
  const refusedWithoutLocalTools = (name: string, raw: unknown): boolean => {
    if (isCapabilityEnabled("local_tool_servers") || raw === null || typeof raw !== "object" || Array.isArray(raw)) return false;
    const reason = noLocalToolsSaveReason(normaliseSnippet(raw as Record<string, unknown>));
    if (reason === undefined) return false;
    json(res, 403, {
      ...capabilityDisabledBody("local_tool_servers"),
      error: `MCP server "${name}" ${reason}, and this Host does not offer local_tool_servers`,
    });
    return true;
  };
  const hostFailure = (err: unknown): boolean => {
    const code = (err as Partial<HostMcpError> | undefined)?.code;
    if (code === "invalid_server" || code === "invalid_secret" || code === "reserved_name") {
      json(res, 400, { error: (err as Error).message, code });
      return true;
    }
    return false;
  };
  const bodyObject = async (): Promise<Record<string, unknown> | undefined> => {
    try {
      const body = await readJsonBody(req);
      if (body !== null && typeof body === "object" && !Array.isArray(body)) {
        return body as Record<string, unknown>;
      }
    } catch (err) {
      if (err instanceof HttpBodyError && err.status === 413) throw err;
    }
    json(res, 400, { error: "Body must be a JSON object", code: "invalid_body" });
    return undefined;
  };
  /** Decoded `:name` segment, or a 400 has been sent and undefined is returned. */
  const nameParam = (raw: string | undefined): string | undefined => {
    const name = decodeSegment(raw);
    if (name === undefined) {
      json(res, 400, { error: "Malformed percent-encoding in the name", code: "invalid_name" });
    }
    return name;
  };
  const method = req.method ?? "GET";
  const rawUrl = req.url ?? "/";
  const pathname = new URL(rawUrl, "http://localhost").pathname;

  if (method === "GET" && pathname === "/api/project-mcp") {
    const returnAddress = mcpSignInSettings().returnAddress;
    json(res, 200, {
      ...(await listProjectMcpCatalog(projectRoot)),
      ...(returnAddress !== undefined ? { signInReturnAddress: returnAddress } : {}),
    });
    return true;
  }

  if (method === "POST" && pathname === "/api/project-mcp/import") {
    const body = await bodyObject();
    if (!body) return true;
    try {
      const entries = parsePastedMcpJson(body.json ?? body);
      if (!isCapabilityEnabled("local_tool_servers") && Object.values(entries).some(isLocalToolServerEntry)) {
        json(res, 403, capabilityDisabledBody("local_tool_servers"));
        return true;
      }
      if (Object.entries(entries).some(([name, entry]) => refusedWithoutLocalTools(name, entry))) return true;
      if (Object.entries(entries).some(([name, entry]) => refusedSave(name, entry))) return true;
      const added: string[] = [];
      const secretsStored: string[] = [];
      const errors: Array<{ name: string; error: string }> = [];
      for (const [name, entry] of Object.entries(entries)) {
        try {
          const saved = await saveHostMcpServer(name, entry, home, secretSource);
          added.push(name);
          secretsStored.push(...saved.secretsStored);
        } catch (err) {
          if ((err as Partial<HostMcpError>).code === undefined) throw err;
          errors.push({ name, error: (err as Error).message });
        }
      }
      json(res, 200, { added, secretsStored, errors });
    } catch (err) {
      if (!hostFailure(err)) throw err;
    }
    return true;
  }

  if (pathname === "/api/mcp-secrets" && method === "GET") {
    const servers = (await loadMcpCatalog(projectRoot, { scope: { kind: "validate" } }).catch((err) => {
      if (err instanceof StageMcpError && err.code === "host_state_corrupt") throw err;
      return undefined;
    }))?.servers ?? {};
    const usedBy = new Map<string, string[]>();
    for (const [server, entry] of Object.entries(servers)) {
      for (const v of requiredVars(entry)) usedBy.set(v, [...(usedBy.get(v) ?? []), server]);
    }
    const stored = new Set(await listedMcpSecretNames(home, secretSource));
    const allowed = new Set(isConfinedOwner() ? [] : mcpEnvAllowNames());
    const origins = await readMcpSecretOrigins(home);
    json(res, 200, {
      secrets: [...stored].map((name) => ({ name, usedBy: usedBy.get(name) ?? [] })),
      // Placeholders servers reference; `set` = a stored console secret, or an allow-listed
      // (STAGEFLOW_MCP_ENV_ALLOW) Host env var that is present. Other Host env is never consulted.
      // A secret whose server moved to another origin is not set until it is entered again.
      needed: [...usedBy].map(([name, by]) => ({
        name,
        usedBy: by,
        set: (stored.has(name) && origins[name] !== null) || (allowed.has(name) && (process.env[name] ?? "") !== ""),
      })),
    });
    return true;
  }

  const secretMatch = pathname.match(/^\/api\/mcp-secrets\/([^/]+)$/);
  if (secretMatch && (method === "PUT" || method === "DELETE")) {
    const name = nameParam(secretMatch[1]);
    if (name === undefined) return true;
    if (method === "DELETE") {
      if (!(await deleteMcpSecret(name, home, secretSource))) json(res, 404, { error: "Secret not found", code: "not_found" });
      else json(res, 200, { name });
      return true;
    }
    const body = await bodyObject();
    if (!body) return true;
    if (typeof body.value !== "string") {
      json(res, 400, { error: "value must be a string", code: "invalid_secret" });
      return true;
    }
    try {
      await setMcpSecret(name, body.value, home, secretSource);
      json(res, 200, { name });
    } catch (err) {
      if (!hostFailure(err)) throw err;
    }
    return true;
  }

  const toolsMatch = pathname.match(/^\/api\/project-mcp\/([^/]+)\/tools$/);
  if (toolsMatch && (method === "GET" || method === "PUT")) {
    const name = nameParam(toolsMatch[1]);
    if (name === undefined) return true;
    if (method === "GET") {
      json(res, 200, await listMcpServerTools(projectRoot, name, listCachedMcpTools(name, resolveHostAgentDir())));
      return true;
    }
    const body = await bodyObject();
    if (!body) return true;
    try {
      json(res, 200, await saveMcpServerTools(projectRoot, name, body.tools));
    } catch (err) {
      if (!(err instanceof McpToolSettingsError)) throw err;
      json(res, err.code === "not_found" ? 404 : 400, { error: err.message, code: err.code });
    }
    return true;
  }

  const oauthMatch = pathname.match(/^\/api\/project-mcp\/([^/]+)\/oauth(\/start|\/complete)?$/);
  if (oauthMatch) {
    const name = nameParam(oauthMatch[1]);
    if (name === undefined) return true;
    const action = oauthMatch[2];
    try {
      assertServerName(name);
      if (method === "GET" && !action) {
        json(res, 200, { name, status: await mcpOAuthStatus(name, projectRoot) });
        return true;
      }
      if (method === "DELETE" && !action) {
        const outcome = await removeMcpOAuth(name, projectRoot, { keepWiderScope: true });
        json(res, 200, { name, status: "not_authenticated", ...outcome });
        return true;
      }
      if (method === "POST" && action === "/start") {
        json(res, 200, { name, ...(await startMcpOAuth(projectRoot, name)) });
        return true;
      }
      if (method === "POST" && action === "/complete") {
        const body = await bodyObject();
        if (!body) return true;
        if (typeof body.input !== "string" || body.input.trim() === "") {
          json(res, 400, { error: "Paste the full address from the browser", code: "invalid_body" });
          return true;
        }
        json(res, 200, { name, status: await completeMcpOAuth(name, body.input, projectRoot) });
        return true;
      }
    } catch (err) {
      if (err instanceof McpOAuthError) {
        json(res, MCP_OAUTH_HTTP_STATUS[err.code] ?? 500, {
          error: err.message,
          code: err.code,
          ...(err.returnAddress !== undefined ? { returnAddress: err.returnAddress } : {}),
        });
        return true;
      }
      if (hostFailure(err)) return true;
      if (err instanceof StageMcpError) {
        json(res, 400, { error: err.message, code: err.code });
        return true;
      }
      throw err;
    }
  }

  const serverMatch = pathname.match(/^\/api\/project-mcp\/([^/]+)$/);
  if (serverMatch && method === "GET") {
    const name = nameParam(serverMatch[1]);
    if (name === undefined) return true;
    const config = (await readHostMcpServers())[name];
    if (config) json(res, 200, { name, origin: "console", config: maskEntry(config) });
    else json(res, 404, { error: "Only servers saved from the console can be read back", code: "not_found" });
    return true;
  }
  if (serverMatch && method === "PUT") {
    const name = nameParam(serverMatch[1]);
    if (name === undefined) return true;
    const body = await bodyObject();
    if (!body) return true;
    if (!isCapabilityEnabled("local_tool_servers") && isLocalToolServerEntry(body.config)) {
      json(res, 403, capabilityDisabledBody("local_tool_servers"));
      return true;
    }
    try {
      if (refusedWithoutLocalTools(name, body.config) || refusedSave(name, body.config)) return true;
      const tokenHeader = body.tokenHeader;
      if (tokenHeader !== undefined && typeof tokenHeader !== "string") {
        json(res, 400, { error: "tokenHeader must name a header", code: "invalid_body" });
        return true;
      }
      json(res, 200, await saveHostMcpServer(name, body.config, home, secretSource, { tokenHeader }));
    } catch (err) {
      if (!hostFailure(err)) throw err;
    }
    return true;
  }
  if (serverMatch && method === "DELETE") {
    const name = nameParam(serverMatch[1]);
    if (name === undefined) return true;
    if (Object.hasOwn(await readHostMcpServers(), name)) {
      try {
        const { message } = await signOutMcpGrant(name, projectRoot);
        await removeHostMcpServer(name);
        await forgetMcpSignIn(name);
        json(res, 200, { name, ...(message ? { message } : {}) });
      } catch (err) {
        if (!(err instanceof McpOAuthError)) throw err;
        json(res, MCP_OAUTH_HTTP_STATUS[err.code] ?? 500, { error: err.message, code: err.code });
      }
      return true;
    }
    const inProject = (await listProjectMcpCatalog(projectRoot)).servers.some((e) => e.name === name);
    json(
      res,
      inProject ? 409 : 404,
      inProject
        ? { error: "Defined in the project .mcp.json; edit that file to remove it", code: "project_defined" }
        : { error: "Server not found", code: "not_found" },
    );
    return true;
  }

  const probeMatch = pathname.match(/^\/api\/project-mcp\/([^/]+)\/probe$/);
  if (method === "POST" && probeMatch) {
    const name = nameParam(probeMatch[1]);
    if (name === undefined) return true;
    if (await localToolServerRefused(projectRoot, name)) {
      json(res, 403, capabilityDisabledBody("local_tool_servers"));
      return true;
    }
    const catalog = await loadMcpCatalog(projectRoot, { scope: { kind: "validate" } }).catch(() => undefined);
    if (refusedEntry(name, catalog?.servers[name])) return true;
    const result = await probeProjectMcpServer({
      projectRoot,
      name,
      signal: requestAbortSignal(req),
    });
    json(res, 200, result);
    return true;
  }

  return false;
}
