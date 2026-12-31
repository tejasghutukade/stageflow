import { isConfinedOwner } from "../owner/context.js";
import { mayUseWorkshopRoot } from "../workshop/access.js";
import type { IncomingMessage, ServerResponse } from "node:http";
import { clearWorkshopAutosave, parseWorkshopAutosaveRecord, readWorkshopAutosave, resolveWorkshopAutosaveStoreRoot, workshopAutosaveSlotKey, writeWorkshopAutosave, type WorkshopAutosaveRecord } from "../workshop/autosave.js";
import { catalogPathErrorBody, CatalogPathError, resolveDefaultWriteRoot } from "../config/catalogRelativePath.js";
import type { RunStore } from "../runstore/port.js";
import { runsGetCall, readJsonBody, isPlainObject, HttpBodyError, type Json } from "./routeSupport.js";

function notOwned(res: ServerResponse, json: Json): boolean {
  json(res, 400, { error: "This autosave is not this owner's to change", code: "project_root_not_owned" });
  return true;
}

export async function handleWorkshopAutosaveRoutes(
  req: IncomingMessage,
  method: string,
  pathname: string,
  url: URL,
  deps: { store: RunStore; cwd: string },
  res: ServerResponse,
  json: Json,
): Promise<boolean> {
  const { store, cwd } = deps;
  if (
    method === "GET" &&
    pathname === "/api/workshop/autosave"
  ) {
    const keyParam = url.searchParams.get("key");
    const key = workshopAutosaveSlotKey(keyParam);
    const writeRoot =
      url.searchParams.get("project_root") ?? undefined;
    try {
      await runsGetCall(() => resolveDefaultWriteRoot({ store, bootCwd: cwd }, writeRoot));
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
    const storeRoot = resolveWorkshopAutosaveStoreRoot();
    const record = readWorkshopAutosave(storeRoot, key);
    json(res, 200, { key, autosave: record && mayUseWorkshopRoot(record.projectRoot) ? record : null });
    return true;
  }

  if (
    method === "PUT" &&
    pathname === "/api/workshop/autosave"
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
    const key = workshopAutosaveSlotKey(
      typeof body.key === "string" ? body.key : undefined,
    );
    const writeRoot =
      typeof body.project_root === "string"
        ? body.project_root
        : undefined;
    let writeTo: string;
    try {
      writeTo = (await runsGetCall(() => resolveDefaultWriteRoot({ store, bootCwd: cwd }, writeRoot))).wireRoot.path;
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
    const storeRoot = resolveWorkshopAutosaveStoreRoot();
    const candidate: WorkshopAutosaveRecord = {
      version: 1,
      key,
      updatedAt:
        typeof body.updatedAt === "string" && body.updatedAt
          ? body.updatedAt
          : new Date().toISOString(),
      draft: body.draft as WorkshopAutosaveRecord["draft"],
      messages:
        body.messages as WorkshopAutosaveRecord["messages"],
      autoApply: Boolean(body.autoApply),
      ...(body.sessionModelOverride === null ||
      typeof body.sessionModelOverride === "string"
        ? { sessionModelOverride: body.sessionModelOverride }
        : {}),
      ...(body.destination !== undefined
        ? {
            destination:
              body.destination as WorkshopAutosaveRecord["destination"],
          }
        : {}),
      ...(body.savedPath === null || typeof body.savedPath === "string"
        ? { savedPath: body.savedPath }
        : {}),
      ...(body.savedTaskPath === null ||
      typeof body.savedTaskPath === "string"
        ? { savedTaskPath: body.savedTaskPath }
        : {}),
      ...(isPlainObject(body.diskFingerprints)
        ? {
            diskFingerprints:
              body.diskFingerprints as Record<string, string>,
          }
        : {}),
      ...(body.projectRoot === null || typeof body.projectRoot === "string"
        ? { projectRoot: body.projectRoot }
        : {}),
    };
    const parsed = parseWorkshopAutosaveRecord(candidate);
    if (!parsed) {
      json(res, 400, { error: "Invalid workshop autosave payload" });
      return true;
    }
    // An owner held to its roots keeps its autosave under one of them, and writes over none of another's.
    if (isConfinedOwner()) {
      parsed.projectRoot ??= writeTo;
      const existing = readWorkshopAutosave(storeRoot, key);
      if (!mayUseWorkshopRoot(parsed.projectRoot) || (existing && !mayUseWorkshopRoot(existing.projectRoot))) {
        return notOwned(res, json);
      }
    }
    const written = writeWorkshopAutosave(storeRoot, parsed);
    json(res, 200, { autosave: written });
    return true;
  }

  if (
    method === "DELETE" &&
    pathname === "/api/workshop/autosave"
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
    const key = workshopAutosaveSlotKey(
      typeof body.key === "string" ? body.key : undefined,
    );
    const writeRoot =
      typeof body.project_root === "string"
        ? body.project_root
        : undefined;
    try {
      await runsGetCall(() => resolveDefaultWriteRoot({ store, bootCwd: cwd }, writeRoot));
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
    const storeRoot = resolveWorkshopAutosaveStoreRoot();
    const existing = readWorkshopAutosave(storeRoot, key);
    if (existing && !mayUseWorkshopRoot(existing.projectRoot)) return notOwned(res, json);
    const cleared = clearWorkshopAutosave(storeRoot, key);
    json(res, 200, { key, cleared });
    return true;
  }

  return false;
}
