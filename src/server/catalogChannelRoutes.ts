import type { IncomingMessage, ServerResponse } from "node:http";
import type { AgentStorePort } from "../agents/storePort.js";
import { insufficientScopeBody } from "../owner/access.js";
import { getRequestOwner } from "../owner/context.js";
import type { ChannelRevision } from "../catalog/revisionStore.js";
import type { RunStore } from "../runstore/port.js";
import {
  listTargetChannels,
  publishChannel,
  type ChannelFailure,
  type PublishTargetInput,
} from "../runtime/publishChannel.js";
import { HttpBodyError } from "./routeSupport.js";

type Json = (res: ServerResponse, status: number, body: unknown) => void;

export type CatalogChannelRoutesCtx = {
  store: RunStore;
  agents?: AgentStorePort;
  json: Json;
  readJsonBody: (req: IncomingMessage) => Promise<unknown>;
  /** The project a request is about: the Host's own, or a known catalog root named by `project_root`. */
  resolveProjectRoot: (requested: string | undefined, write: boolean) => Promise<string>;
  /** Bring an agent's stored revisions up to date with its file before publishing its newest revision. */
  syncAgent?: (projectRoot: string, agentId: string) => Promise<void>;
};

/** `pipeline:<path inside the project>` or `agent:<id>`. */
function parseTarget(raw: unknown, projectRoot: string): PublishTargetInput | undefined {
  if (typeof raw !== "string") return undefined;
  const separator = raw.indexOf(":");
  if (separator <= 0) return undefined;
  const kind = raw.slice(0, separator);
  const value = raw.slice(separator + 1).trim();
  if (value.length === 0) return undefined;
  if (kind === "pipeline") return { kind: "pipeline", projectRoot, pipelineFile: value };
  if (kind === "agent") return { kind: "agent", projectRoot, agentId: value };
  return undefined;
}

function sendFailure(res: ServerResponse, json: Json, failure: ChannelFailure): void {
  if (failure.code === "insufficient_scope") json(res, failure.status, insufficientScopeBody("manage"));
  else json(res, failure.status, { error: failure.message, code: failure.code });
}

const TARGET_HELP = 'target must be "pipeline:<path inside the project>" or "agent:<id>"';

export async function handleCatalogChannelRoutes(
  req: IncomingMessage,
  method: string,
  pathname: string,
  url: URL,
  res: ServerResponse,
  ctx: CatalogChannelRoutesCtx,
): Promise<boolean> {
  if (pathname !== "/api/channels") return false;
  const { json } = ctx;
  const deps = {
    store: ctx.store,
    ...(ctx.agents ? { agents: ctx.agents } : {}),
    ...(ctx.syncAgent ? { syncAgent: ctx.syncAgent } : {}),
  };

  if (method === "GET") {
    const projectRoot = await ctx.resolveProjectRoot(url.searchParams.get("project_root") ?? undefined, false);
    const target = parseTarget(url.searchParams.get("target"), projectRoot);
    if (!target) {
      json(res, 400, { error: TARGET_HELP, code: "channel.invalid_target" });
      return true;
    }
    const listed = await listTargetChannels(deps, { owner: getRequestOwner(), target });
    if (!listed.ok) sendFailure(res, json, listed);
    else json(res, 200, { target: listed.target, channels: listed.channels });
    return true;
  }

  if (method === "POST") {
    let body: unknown;
    try {
      body = await ctx.readJsonBody(req);
    } catch (err) {
      if (err instanceof HttpBodyError) throw err;
      json(res, 400, { error: "Invalid JSON body", code: "invalid_json" });
      return true;
    }
    const record = body !== null && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
    if (typeof record.channel !== "string" || record.channel.length === 0) {
      json(res, 400, { error: "channel is required", code: "channel.invalid_name" });
      return true;
    }
    const revision = record.revision;
    if (revision !== undefined && typeof revision !== "string" && typeof revision !== "number") {
      json(res, 400, { error: "revision must be a hash or a revision number", code: "revision.not_found" });
      return true;
    }
    const projectRoot = await ctx.resolveProjectRoot(
      typeof record.project_root === "string" ? record.project_root : undefined,
      true,
    );
    const target = parseTarget(record.target, projectRoot);
    if (!target) {
      json(res, 400, { error: TARGET_HELP, code: "channel.invalid_target" });
      return true;
    }
    const published = await publishChannel(deps, {
      owner: getRequestOwner(),
      target,
      channel: record.channel,
      ...(revision !== undefined ? { revision: revision as ChannelRevision } : {}),
    });
    if (!published.ok) sendFailure(res, json, published);
    else {
      const { ok: _ok, ...result } = published;
      json(res, 200, result);
    }
    return true;
  }

  json(res, 405, { error: "Method not allowed" });
  return true;
}
