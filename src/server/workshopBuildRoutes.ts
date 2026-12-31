import { mayUseWorkshopRoot } from "../workshop/access.js";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { parseDraftPackageBody, type DraftPackage } from "../config/draftPackage.js";
import { createWorkshopBuild, focusUnboundWorkshopBuild, getWorkshopBuild, listWorkshopBuilds, listWorkshopPickerRows, resolvePickerCatalogPipelines, updateWorkshopBuild, WorkshopBuildStoreError } from "../workshop/buildStore.js";
import { listPipelinesMultiProject } from "../config/multiProjectCatalog.js";
import { CatalogPathError, resolveCatalogStartInput } from "../config/catalogRelativePath.js";
import type { RunStore } from "../runstore/port.js";
import { runsGetCall, readJsonBody, isPlainObject, HttpBodyError, type Json, decodePathSegment } from "./routeSupport.js";

function readBuildTieField(
  body: Record<string, unknown>,
  field: "projectRoot" | "relativePath",
):
  | { ok: true; present: false }
  | { ok: true; present: true; value: string | null }
  | { ok: false; error: string } {
  if (!Object.prototype.hasOwnProperty.call(body, field)) {
    return { ok: true, present: false };
  }
  const value = body[field];
  if (value === null) return { ok: true, present: true, value: null };
  if (typeof value === "string") return { ok: true, present: true, value };
  return { ok: false, error: `${field} must be a string or null` };
}

export async function handleWorkshopBuildRoutes(
  req: IncomingMessage,
  method: string,
  pathname: string,
  url: URL,
  deps: { store: RunStore; cwd: string; workshopBuildStoreRoot: () => string },
  res: ServerResponse,
  json: Json,
): Promise<boolean> {
  const { store, cwd, workshopBuildStoreRoot } = deps;
  if (method === "GET" && pathname === "/api/workshop/picker") {
    const filter = url.searchParams.get("project_root") ?? undefined;
    const result = await runsGetCall(() => listPipelinesMultiProject({
      store,
      bootCwd: cwd,
      projectRootFilter: filter,
    }));
    if (
      result.root_errors.some((e) => e.code === "unknown_project_root") &&
      result.items.length === 0
    ) {
      json(res, 400, {
        error: result.root_errors[0]!.message,
        code: "unknown_project_root",
        root_errors: result.root_errors,
      });
      return true;
    }
    json(res, 200, {
      rows: listWorkshopPickerRows(
        workshopBuildStoreRoot(),
        resolvePickerCatalogPipelines(result.items, result.roots),
        result.roots,
      ),
      root_errors: result.root_errors,
      ...(result.tip !== undefined ? { tip: result.tip } : {}),
    });
    return true;
  }

  if (method === "POST" && pathname === "/api/workshop/focus") {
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
    if (
      typeof body.projectRoot !== "string" ||
      typeof body.relativePath !== "string"
    ) {
      json(res, 400, { error: "project root and path are required" });
      return true;
    }
    let projectRoot = body.projectRoot as string;
    const relativePath = body.relativePath as string;
    try {
      const { wireRoot } = await runsGetCall(() =>
        resolveCatalogStartInput({ store, bootCwd: cwd }, projectRoot),
      );
      projectRoot = wireRoot.path;
      if (!mayUseWorkshopRoot(projectRoot)) {
        json(res, 400, { error: "A build needs a project root this owner owns", code: "project_root_not_owned" });
        return true;
      }
    } catch (err) {
      if (err instanceof CatalogPathError) {
        json(res, 400, { error: err.message });
        return true;
      }
      throw err;
    }
    const focused = await runsGetCall(() =>
      focusUnboundWorkshopBuild(workshopBuildStoreRoot(), {
        projectRoot,
        relativePath,
      }),
    );
    if (!focused.ok) {
      json(res, focused.status, { error: focused.error });
      return true;
    }
    json(res, focused.created ? 201 : 200, { build: focused.build });
    return true;
  }

  if (
    method === "GET" &&
    pathname === "/api/workshop/builds"
  ) {
    json(res, 200, {
      builds: listWorkshopBuilds(workshopBuildStoreRoot()),
    });
    return true;
  }

  if (
    method === "POST" &&
    pathname === "/api/workshop/builds"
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
    const draftParsed = parseDraftPackageBody(body);
    if ("ok" in draftParsed) {
      json(res, draftParsed.status, { error: draftParsed.error });
      return true;
    }
    const projectRoot = readBuildTieField(body, "projectRoot");
    if (!projectRoot.ok) {
      json(res, 400, { error: projectRoot.error });
      return true;
    }
    const relativePath = readBuildTieField(body, "relativePath");
    if (!relativePath.ok) {
      json(res, 400, { error: relativePath.error });
      return true;
    }
    let build;
    try {
      build = createWorkshopBuild(workshopBuildStoreRoot(), {
        draft: draftParsed,
        ...(typeof body.id === "string" ? { id: body.id } : {}),
        ...(projectRoot.present ? { projectRoot: projectRoot.value } : {}),
        ...(relativePath.present
          ? { relativePath: relativePath.value }
          : {}),
      });
    } catch (err) {
      if (!(err instanceof WorkshopBuildStoreError)) throw err;
      json(res, 400, { error: err.message, code: err.code });
      return true;
    }
    json(res, 201, { build });
    return true;
  }

  const workshopBuildMatch = pathname.match(
    /^\/api\/workshop\/builds\/([^/]+)$/,
  );
  if (method === "GET" && workshopBuildMatch) {
    const buildId = decodePathSegment(workshopBuildMatch[1] ?? "");
    try {
      const build = getWorkshopBuild(workshopBuildStoreRoot(), buildId);
      json(res, 200, { build });
    } catch (err) {
      if (
        err instanceof WorkshopBuildStoreError &&
        err.code === "workshop_build_not_found"
      ) {
        json(res, 404, {
          error: err.message,
          code: err.code,
          buildId: err.buildId,
        });
        return true;
      }
      throw err;
    }
    return true;
  }

  if (method === "PUT" && workshopBuildMatch) {
    const buildId = decodePathSegment(workshopBuildMatch[1] ?? "");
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
    let draft: DraftPackage | undefined;
    if (body.draft !== undefined) {
      const draftParsed = parseDraftPackageBody({ draft: body.draft });
      if ("ok" in draftParsed) {
        json(res, draftParsed.status, { error: draftParsed.error });
        return true;
      }
      draft = draftParsed;
    }
    const projectRoot = readBuildTieField(body, "projectRoot");
    if (!projectRoot.ok) {
      json(res, 400, { error: projectRoot.error });
      return true;
    }
    const relativePath = readBuildTieField(body, "relativePath");
    if (!relativePath.ok) {
      json(res, 400, { error: relativePath.error });
      return true;
    }
    try {
      const build = updateWorkshopBuild(workshopBuildStoreRoot(), buildId, {
        ...(draft ? { draft } : {}),
        ...(projectRoot.present
          ? { projectRoot: projectRoot.value }
          : {}),
        ...(relativePath.present
          ? { relativePath: relativePath.value }
          : {}),
      });
      json(res, 200, { build });
    } catch (err) {
      if (
        err instanceof WorkshopBuildStoreError &&
        err.code === "workshop_build_not_found"
      ) {
        json(res, 404, {
          error: err.message,
          code: err.code,
          buildId: err.buildId,
        });
        return true;
      }
      if (err instanceof WorkshopBuildStoreError) {
        json(res, 400, { error: err.message, code: err.code });
        return true;
      }
      throw err;
    }
    return true;
  }

  return false;
}
