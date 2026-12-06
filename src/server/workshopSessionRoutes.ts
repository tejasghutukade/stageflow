import type { IncomingMessage, ServerResponse } from "node:http";
import { parseDraftPackageBody } from "../config/draftPackage.js";
import { acceptWorkshopSessionMutation, undoWorkshopSessionMutation, WorkshopChatSessionRegistry, WorkshopSessionStoreError } from "../workshop/chatTurn.js";
import { createWorkshopSession, getWorkshopSession, listWorkshopSessions, updateWorkshopSessionActiveBuildId } from "../workshop/sessionStore.js";
import { type AgentPort } from "../operatorAgent/index.js";
import { runsGetCall, readJsonBody, isPlainObject, HttpBodyError, type Json, decodePathSegment } from "./routeSupport.js";

export async function handleWorkshopSessionRoutes(
  req: IncomingMessage,
  method: string,
  pathname: string,
  deps: { operatorHost: AgentPort; workshopChatRegistry: WorkshopChatSessionRegistry; workshopSessionStoreRoot: () => string },
  res: ServerResponse,
  json: Json,
): Promise<boolean> {
  const { operatorHost, workshopChatRegistry, workshopSessionStoreRoot } = deps;
  if (
    method === "GET" &&
    pathname === "/api/workshop/sessions"
  ) {
    const sessions = listWorkshopSessions(workshopSessionStoreRoot());
    json(res, 200, { sessions });
    return true;
  }

  if (
    method === "POST" &&
    pathname === "/api/workshop/sessions"
  ) {
    let body: unknown = {};
    try {
      body = await runsGetCall(() => readJsonBody(req));
    } catch (err) {
      if (err instanceof HttpBodyError && err.status === 413) throw err;
      json(res, 400, { error: "Invalid JSON body" });
      return true;
    }
    if (!isPlainObject(body)) {
      json(res, 400, { error: "Invalid JSON body" });
      return true;
    }
    const record = createWorkshopSession(workshopSessionStoreRoot(), {
      ...(typeof body.id === "string" ? { id: body.id } : {}),
    });
    json(res, 201, { session: record });
    return true;
  }

  const workshopSessionGetMatch = pathname.match(
    /^\/api\/workshop\/sessions\/([^/]+)$/,
  );
  if (method === "GET" && workshopSessionGetMatch) {
    const sessionId = decodePathSegment(
      workshopSessionGetMatch[1] ?? "",
    );
    try {
      const session = getWorkshopSession(
        workshopSessionStoreRoot(),
        sessionId,
      );
      json(res, 200, { session });
    } catch (err) {
      if (
        err instanceof WorkshopSessionStoreError &&
        err.code === "workshop_session_not_found"
      ) {
        json(res, 404, {
          error: err.message,
          code: err.code,
          sessionId: err.sessionId,
        });
        return true;
      }
      throw err;
    }
    return true;
  }

  const workshopSessionPatchMatch = pathname.match(
    /^\/api\/workshop\/sessions\/([^/]+)$/,
  );
  if (method === "PATCH" && workshopSessionPatchMatch) {
    const sessionId = decodePathSegment(
      workshopSessionPatchMatch[1] ?? "",
    );
    let body: unknown = {};
    try {
      body = await runsGetCall(() => readJsonBody(req));
    } catch (err) {
      if (err instanceof HttpBodyError && err.status === 413) throw err;
      json(res, 400, { error: "Invalid JSON body" });
      return true;
    }
    if (!isPlainObject(body)) {
      json(res, 400, { error: "Invalid JSON body" });
      return true;
    }
    if (!Object.prototype.hasOwnProperty.call(body, "activeBuildId")) {
      json(res, 400, { error: "activeBuildId is required" });
      return true;
    }
    const activeBuildId = body.activeBuildId;
    if (activeBuildId !== null && typeof activeBuildId !== "string") {
      json(res, 400, { error: "activeBuildId must be a string or null" });
      return true;
    }
    try {
      const session = updateWorkshopSessionActiveBuildId(
        workshopSessionStoreRoot(),
        sessionId,
        activeBuildId,
      );
      json(res, 200, { session });
    } catch (err) {
      if (
        err instanceof WorkshopSessionStoreError &&
        err.code === "workshop_session_not_found"
      ) {
        json(res, 404, {
          error: err.message,
          code: err.code,
          sessionId: err.sessionId,
        });
        return true;
      }
      throw err;
    }
    return true;
  }

  const workshopSessionUndoMatch = pathname.match(
    /^\/api\/workshop\/sessions\/([^/]+)\/undo$/,
  );
  if (method === "POST" && workshopSessionUndoMatch) {
    const sessionId = decodePathSegment(
      workshopSessionUndoMatch[1] ?? "",
    );
    let body: unknown = {};
    try {
      body = await runsGetCall(() => readJsonBody(req));
    } catch (err) {
      if (err instanceof HttpBodyError && err.status === 413) throw err;
      json(res, 400, { error: "Invalid JSON body" });
      return true;
    }
    if (!isPlainObject(body)) {
      json(res, 400, { error: "Invalid JSON body" });
      return true;
    }
    const draftParsed = parseDraftPackageBody(body);
    if ("ok" in draftParsed) {
      json(res, draftParsed.status, { error: draftParsed.error });
      return true;
    }
    try {
      const result = await runsGetCall(() => undoWorkshopSessionMutation({
        sessionId,
        draft: draftParsed,
        host: operatorHost,
        ...(typeof body.mutationId === "string"
          ? { mutationId: body.mutationId }
          : {}),
        registry: workshopChatRegistry,
        storeRoot: workshopSessionStoreRoot(),
      }));
      json(res, result.ok ? 200 : 409, result);
    } catch (err) {
      if (
        err instanceof WorkshopSessionStoreError &&
        err.code === "workshop_session_not_found"
      ) {
        json(res, 404, {
          error: err.message,
          code: err.code,
          sessionId: err.sessionId,
        });
        return true;
      }
      json(res, 400, {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return true;
  }

  const workshopSessionAcceptMatch = pathname.match(
    /^\/api\/workshop\/sessions\/([^/]+)\/accept$/,
  );
  if (method === "POST" && workshopSessionAcceptMatch) {
    const sessionId = decodePathSegment(
      workshopSessionAcceptMatch[1] ?? "",
    );
    let body: unknown = {};
    try {
      body = await runsGetCall(() => readJsonBody(req));
    } catch (err) {
      if (err instanceof HttpBodyError && err.status === 413) throw err;
      json(res, 400, { error: "Invalid JSON body" });
      return true;
    }
    if (!isPlainObject(body)) {
      json(res, 400, { error: "Invalid JSON body" });
      return true;
    }
    const draftParsed = parseDraftPackageBody(body);
    if ("ok" in draftParsed) {
      json(res, draftParsed.status, { error: draftParsed.error });
      return true;
    }
    try {
      const result = await runsGetCall(() => acceptWorkshopSessionMutation({
        sessionId,
        draft: draftParsed,
        host: operatorHost,
        ...(typeof body.mutationId === "string"
          ? { mutationId: body.mutationId }
          : {}),
        registry: workshopChatRegistry,
        storeRoot: workshopSessionStoreRoot(),
      }));
      json(res, result.ok ? 200 : 409, result);
    } catch (err) {
      if (
        err instanceof WorkshopSessionStoreError &&
        err.code === "workshop_session_not_found"
      ) {
        json(res, 404, {
          error: err.message,
          code: err.code,
          sessionId: err.sessionId,
        });
        return true;
      }
      json(res, 400, {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return true;
  }

  return false;
}
