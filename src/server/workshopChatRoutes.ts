import { tieWorkshopBuilds } from "../owner/context.js";
import type { IncomingMessage, ServerResponse } from "node:http";
import { parseDraftPackageBody } from "../config/draftPackage.js";
import { detectDiskChange, draftPackageDiskRelativePaths, fingerprintPackageFiles } from "../workshop/autosave.js";
import { iterateWorkshopChatStreamFrames, runWorkshopChatTurn, stopWorkshopChatTurn, WorkshopChatSessionRegistry, WorkshopSessionStoreError } from "../workshop/chatTurn.js";
import { parseWorkshopChatAttachments, parseWorkshopChatContext } from "../workshop/chatAttachments.js";
import { resolveWorkshopModel } from "../workshop/modelSettings.js";
import { getWorkshopSession } from "../workshop/sessionStore.js";
import { type AgentPort } from "../operatorAgent/index.js";
import { catalogPathErrorBody, CatalogPathError, resolveCatalogStartInput, resolveWritableCatalogRoot } from "../config/catalogRelativePath.js";
import { resolveStageflowContext } from "../project/resolveStageflowContext.js";
import type { RunStore } from "../runstore/port.js";
import type { ModelCatalog } from "../models/catalog.js";
import type { Drafts } from "../drafts/drafts.js";
import { readOwnerWorkshopModel } from "../workshop/ownerPreference.js";
import { runsGetCall, readJsonBody, isPlainObject, HttpBodyError, type Json } from "./routeSupport.js";

export async function handleWorkshopChatRoutes(
  req: IncomingMessage,
  method: string,
  pathname: string,
  deps: { store: RunStore; cwd: string; operatorHost: AgentPort; workshopChatRegistry: WorkshopChatSessionRegistry; drafts: () => Drafts; modelCatalog: ModelCatalog },
  res: ServerResponse,
  json: Json,
): Promise<boolean> {
  const { store, cwd, operatorHost, workshopChatRegistry, drafts, modelCatalog } = deps;
  if (method === "POST" && pathname === "/api/workshop/chat/stop") {
    let body: unknown;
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
    if (typeof body.sessionId !== "string" || !body.sessionId.trim()) {
      json(res, 400, { error: "sessionId is required" });
      return true;
    }
    const sessionId = body.sessionId;
    const stopped = await runsGetCall(() =>
      stopWorkshopChatTurn(workshopChatRegistry, sessionId),
    );
    json(res, 200, { ok: true, ...stopped });
    return true;
  }

  if (method === "POST" && pathname === "/api/workshop/chat") {
    let body: unknown;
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
    if (typeof body.sessionId !== "string" || !body.sessionId.trim()) {
      json(res, 400, { error: "sessionId is required" });
      return true;
    }
    if (typeof body.message !== "string" || !body.message.trim()) {
      json(res, 400, { error: "message is required" });
      return true;
    }
    const sessionId = body.sessionId;
    const draftParsed = parseDraftPackageBody(body);
    if ("ok" in draftParsed) {
      json(res, draftParsed.status, { error: draftParsed.error });
      return true;
    }
    const attachmentsParsed = parseWorkshopChatAttachments(body.attachments);
    if (!attachmentsParsed.ok) {
      json(res, 400, {
        error: attachmentsParsed.error,
        code: "workshop_attachment_invalid",
      });
      return true;
    }
    const settingsDefault = await runsGetCall(() => readOwnerWorkshopModel(modelCatalog, drafts()));
    const accept = String(req.headers.accept ?? "");
    const wantsStream =
      body.stream === true ||
      accept.includes("application/x-ndjson") ||
      accept.includes("text/event-stream");
    const projectRootWire =
      typeof body.project_root === "string"
        ? body.project_root.trim()
        : typeof body.projectRoot === "string"
          ? body.projectRoot.trim()
          : "";
    let chatProjectRoot: string | undefined;
    if (projectRootWire) {
      try {
        const { wireRoot } = await runsGetCall(() => resolveWritableCatalogRoot(
          { store, bootCwd: cwd },
          projectRootWire,
        ));
        chatProjectRoot = wireRoot.path;
        tieWorkshopBuilds(wireRoot.path);
      } catch (err) {
        if (err instanceof CatalogPathError) {
          json(
            res,
            err.code === "catalog_root_read_only" ? 403 : 400,
            catalogPathErrorBody(err),
          );
          return true;
        }
        throw err;
      }
    }
    const chatTurnBase = {
      host: operatorHost,
      sessionId: body.sessionId,
      draft: draftParsed,
      message: body.message,
      autoApply: body.autoApply === true,
      attachments: attachmentsParsed.attachments,
      context: parseWorkshopChatContext(body.context),
      model:
        typeof body.model === "string" || body.model === null
          ? body.model
          : undefined,
      settingsDefault: settingsDefault ?? null,
      registry: workshopChatRegistry,
      drafts: drafts(),
      ...(chatProjectRoot ? { projectRoot: chatProjectRoot } : {}),
    };

    // Fail closed on missing sessions before opening an NDJSON body.
    try {
      await getWorkshopSession(drafts(), body.sessionId);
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

    if (wantsStream) {
      res.writeHead(200, {
        "Content-Type": "application/x-ndjson; charset=utf-8",
        "Cache-Control": "no-store",
      });
      const resolvedModel = resolveWorkshopModel({
        sessionOverride:
          typeof body.model === "string" || body.model === null
            ? body.model
            : undefined,
        settingsDefault: settingsDefault ?? null,
        catalog: modelCatalog,
      });
      const writeFrame = async (frame: unknown): Promise<void> => {
        if (req.aborted || res.writableEnded || res.destroyed) return;
        const line = `${JSON.stringify(frame)}\n`;
        if (!res.write(line)) {
          await new Promise<void>((resolve) => {
            const onDrain = () => {
              cleanup();
              resolve();
            };
            const onAbort = () => {
              cleanup();
              if (!res.writableEnded && !res.destroyed) {
                res.destroy();
              }
              resolve();
            };
            const cleanup = () => {
              res.off("drain", onDrain);
              req.off("aborted", onAbort);
              req.off("close", onAbort);
              res.off("close", onAbort);
              res.off("error", onAbort);
            };
            res.once("drain", onDrain);
            req.once("aborted", onAbort);
            req.once("close", onAbort);
            res.once("close", onAbort);
            res.once("error", onAbort);
            if (req.aborted || res.writableEnded || res.destroyed) {
              onAbort();
            }
          });
        }
      };
      let streamedDelta = false;
      let writeChain: Promise<void> = Promise.resolve();
      let turnFinished = false;
      const enqueueFrame = (frame: unknown): void => {
        writeChain = writeChain.then(() => writeFrame(frame));
      };
      const stopIfClientLeft = () => {
        if (turnFinished || res.writableEnded) return;
        void workshopChatRegistry.abortTurn(sessionId);
      };
      res.once("close", stopIfClientLeft);
      try {
        const turn = await runsGetCall(() => runWorkshopChatTurn({
          ...chatTurnBase,
          onDelta: (text) => {
            streamedDelta = true;
            enqueueFrame({ type: "delta", text });
          },
          onActivity: (update) => {
            enqueueFrame({ type: "activity", ...update });
          },
          onPointerChange: (frame) => {
            enqueueFrame({
              type: "pointer-change",
              buildId: frame.buildId,
              draft: frame.draft,
            });
          },
        }));
        turnFinished = true;
        await writeChain;
        for (const frame of iterateWorkshopChatStreamFrames(turn, {
          chunkAssistantText: !streamedDelta,
        })) {
          await writeFrame(frame);
        }
        if (!res.writableEnded && !res.destroyed) {
          res.end();
        }
      } catch (err) {
        turnFinished = true;
        await writeChain.catch(() => undefined);
        const message = err instanceof Error ? err.message : String(err);
        const errorEvent = { type: "error" as const, message };
        await writeFrame({
          type: "event",
          event: errorEvent,
        });
        await writeFrame({
          type: "done",
          sessionId: body.sessionId,
          events: [errorEvent],
          draft: draftParsed,
          pending: null,
          autoApply: chatTurnBase.autoApply,
          model: resolvedModel,
          buildId: workshopChatRegistry.getPinnedBuildId(body.sessionId),
        });
        if (!res.writableEnded && !res.destroyed) {
          res.end();
        }
      }
      return true;
    }

    let turn;
    try {
      turn = await runsGetCall(() => runWorkshopChatTurn(chatTurnBase));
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
      return true;
    }

    json(res, 200, turn);
    return true;
  }

  if (
    method === "POST" &&
    pathname === "/api/workshop/disk-change"
  ) {
    let body: unknown;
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
    if (typeof body.pipelinePath !== "string" || !body.pipelinePath.trim()) {
      json(res, 400, { error: "pipelinePath is required" });
      return true;
    }
    const draftParsed = parseDraftPackageBody(body);
    if ("ok" in draftParsed) {
      json(res, draftParsed.status, { error: draftParsed.error });
      return true;
    }
    const writeRoot =
      typeof body.project_root === "string"
        ? body.project_root
        : undefined;
    let projectRoot: string;
    try {
      const { wireRoot } = await runsGetCall(() => resolveCatalogStartInput(
        { store, bootCwd: cwd },
        writeRoot,
      ));
      const ctx = await runsGetCall(() => resolveStageflowContext(wireRoot.path));
      projectRoot = ctx.projectRoot;
    } catch (err) {
      if (err instanceof CatalogPathError) {
        json(
          res,
          err.code === "catalog_root_read_only" ? 403 : 400,
          catalogPathErrorBody(err),
        );
        return true;
      }
      throw err;
    }
    const relativePaths = draftPackageDiskRelativePaths({
      pipelinePath: body.pipelinePath,
      draft: draftParsed,
      taskPath:
        typeof body.taskPath === "string" ? body.taskPath : null,
    });
    const current = fingerprintPackageFiles(projectRoot, relativePaths);
    const baseline =
      isPlainObject(body.baseline) &&
      Object.values(body.baseline).every((v) => typeof v === "string")
        ? (body.baseline as Record<string, string>)
        : null;
    const detection = detectDiskChange({ baseline, current });
    json(res, 200, {
      fingerprints: current,
      changed: detection.changed,
      changedPaths: detection.changedPaths,
    });
    return true;
  }

  return false;
}
