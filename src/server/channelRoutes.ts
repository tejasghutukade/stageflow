import type { IncomingMessage, ServerResponse } from "node:http";
import { Effect } from "effect";
import { ChannelError } from "../channels/errors.js";
import { channelErrorStatus } from "../channels/errorInfo.js";
import type { ChannelService } from "../channels/service.js";
import { runEffect } from "../effect/runEffect.js";
import { CapabilityDisabledError, capabilityDisabledBody } from "./hostCapabilities.js";
import { decodePathSegment } from "./routeSupport.js";

type Json = (res: ServerResponse, status: number, body: unknown) => void;

function channelCall<A>(run: () => Promise<A>): Promise<A> {
  return runEffect(
    Effect.tryPromise({
      try: run,
      catch: (cause): Error =>
        cause instanceof ChannelError ? cause : cause instanceof Error ? cause : new Error(String(cause)),
    }),
  );
}

const MAX_BODY_BYTES = 65536;

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer);
    size += buffer.length;
    if (size > MAX_BODY_BYTES) throw new ChannelError("CHANNEL_RESOURCE_LIMIT");
    chunks.push(buffer);
  }
  if (chunks.length === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new ChannelError("CHANNEL_INVALID_INPUT");
  }
}

/**
 * Listing, live checks and edits. Request bodies carry secret values on the way in only; nothing
 * the API returns contains one, and failures answer with a code, never the request or its values.
 */
export async function handleChannelRoutes(
  req: IncomingMessage, method: string, pathname: string, service: ChannelService, res: ServerResponse, json: Json,
): Promise<boolean> {
  const idMatch = pathname.match(/^\/api\/connections\/([^/]+)(?:\/(check|validate-target))?$/);
  const isCollection = pathname === "/api/connections";
  const isTest = pathname === "/api/connections/test";
  const isMeta = pathname === "/api/connections/meta";
  if (!isCollection && !isTest && !isMeta && !idMatch) return false;

  try {
    if (isMeta && method === "GET") { json(res, 200, service.meta()); return true; }
    if (isCollection && method === "GET") { json(res, 200, await channelCall(() => service.list())); return true; }
    if (isCollection && method === "POST") {
      const body = await readBody(req);
      json(res, 201, await channelCall(() => service.create(body)));
      return true;
    }
    if (isTest && method === "POST") {
      const body = await readBody(req);
      json(res, 200, await channelCall(() => service.test(body)));
      return true;
    }
    if (idMatch) {
      let id: string;
      try {
        id = decodePathSegment(idMatch[1]!);
      } catch {
        throw new ChannelError("CHANNEL_INVALID_INPUT");
      }
      if (idMatch[2] === "check" && method === "POST") {
        const health = await channelCall(() => service.checkNow(id));
        if (health) json(res, 200, health); else json(res, 404, { code: "CHANNEL_NOT_FOUND" });
        return true;
      }
      if (idMatch[2] === "validate-target" && method === "POST") {
        const body = await readBody(req);
        json(res, 200, await channelCall(() => service.validateTarget(id, body)));
        return true;
      }
      if (!idMatch[2] && method === "PATCH") {
        const body = await readBody(req);
        json(res, 200, await channelCall(() => service.update(id, body)));
        return true;
      }
      if (!idMatch[2] && method === "DELETE") {
        await channelCall(() => service.remove(id));
        json(res, 200, { removed: true });
        return true;
      }
    }
  } catch (error) {
    if (error instanceof CapabilityDisabledError) { json(res, 403, capabilityDisabledBody(error.capability)); return true; }
    const code = error instanceof ChannelError ? error.code : "CHANNEL_STORAGE_FAILED";
    json(res, channelErrorStatus(code), { code });
    return true;
  }
  return false;
}
