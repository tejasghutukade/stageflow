import type { IncomingMessage, ServerResponse } from "node:http";
import { hostPlacesFiles, kindDirectory, placed, placePipeline, placeStage, placeTask, type PlaceBody } from "../config/hostPlacement.js";
import type { MemoryStorePort } from "../memory/store.js";
import { createPipeline, parseCreatePipelineBody } from "../config/createPipeline.js";
import { createStage, parseCreateStageBody } from "../config/createStage.js";
import { createTask, parseCreateTaskBody } from "../config/createTask.js";
import { importTaskFromIssue, parseImportTaskBody } from "../config/importTask.js";
import { parseUpdateTaskBody, updateTask } from "../config/updateTask.js";
import { listPipelinesMultiProject, listTasksMultiProject } from "../config/multiProjectCatalog.js";
import { catalogPathErrorBody, CatalogPathError, resolveWritableCatalogRoot } from "../config/catalogRelativePath.js";
import { findTaskInCatalogMulti } from "../config/findTaskInCatalog.js";
import { resolveStageflowContext } from "../project/resolveStageflowContext.js";
import type { RunStore } from "../runstore/port.js";
import { runsGetCall, readJsonBody, HttpBodyError, type Json, decodePathSegment } from "./routeSupport.js";
import type { CatalogDefinitionService } from "../catalog/definitionService.js";
import { getRequestOwner } from "../owner/context.js";
import type { CatalogRoot } from "../config/resolveCatalogRoots.js";

async function syncCatalogRoot(service: CatalogDefinitionService | undefined, root: CatalogRoot | string): Promise<void> {
  if (!service?.enabled) return;
  await service.sync(getRequestOwner(), typeof root === "string" ? root : root.path);
}

function catalogWrite<T>(service: CatalogDefinitionService | undefined, root: string, run: () => Promise<T>): Promise<T> {
  return service ? service.write(getRequestOwner(), root, run) : run();
}

export async function handleCatalogAuthoringRoutes(
  req: IncomingMessage,
  method: string,
  pathname: string,
  url: URL,
  deps: { store: RunStore; cwd: string; memories?: MemoryStorePort; catalogDefinitions?: CatalogDefinitionService },
  res: ServerResponse,
  json: Json,
): Promise<boolean> {
  const { store, cwd } = deps;
  const place = async (root: string, body: unknown, how: PlaceBody) => {
    const result = await runsGetCall(() => placed(store, root, body, how));
    if (!result.ok) json(res, result.status, { error: result.error });
    return result;
  };
  if (method === "POST" && pathname === "/api/tasks/import") {
    let body: unknown;
    try {
      body = await runsGetCall(() => readJsonBody(req));
    } catch (err) {
      if (err instanceof HttpBodyError && err.status === 413) throw err;
      json(res, 400, { error: "Invalid JSON body" });
      return true;
    }
    const leftOut = hostPlacesFiles(store) && body !== null && typeof body === "object" && !(body as { directory?: unknown }).directory;
    const parsed = parseImportTaskBody(leftOut ? { ...(body as object), directory: "tasks" } : body);
    if ("ok" in parsed) {
      json(res, parsed.status, { error: parsed.error });
      return true;
    }
    const writeRoot =
      body !== null &&
      typeof body === "object" &&
      !Array.isArray(body) &&
      typeof (body as { project_root?: unknown }).project_root === "string"
        ? (body as { project_root: string }).project_root
        : undefined;
    let taskWriteRoot: string;
    try {
      const { wireRoot: selected } = await runsGetCall(() => resolveWritableCatalogRoot(
        { store, bootCwd: cwd },
        writeRoot,
      ));
      taskWriteRoot = selected.path;
    } catch (err) {
      if (err instanceof CatalogPathError) {
        json(res, err.code === "catalog_root_read_only" ? 403 : 400, catalogPathErrorBody(err));
        return true;
      }
      throw err;
    }
    const stageflowCtx = await runsGetCall(() => resolveStageflowContext(taskWriteRoot));
    if (stageflowCtx.manifestStatus !== "ok") {
      json(res, 400, {
        error: "Project root not found; initialize stageflow.yaml",
      });
      return true;
    }
    if (leftOut) parsed.directory = await runsGetCall(() => kindDirectory(stageflowCtx.projectRoot, "tasks", "tasks"));
    const result = await runsGetCall(() => catalogWrite(deps.catalogDefinitions, stageflowCtx.projectRoot, () => importTaskFromIssue(stageflowCtx.projectRoot, parsed)));
    if (!result.ok) {
      json(res, result.status, { error: result.error });
      return true;
    }
    json(res, 201, { task: result.task });
    return true;
  }

  if (method === "POST" && pathname === "/api/tasks") {
    let body: unknown;
    try {
      body = await runsGetCall(() => readJsonBody(req));
    } catch (err) {
      if (err instanceof HttpBodyError && err.status === 413) throw err;
      json(res, 400, { error: "Invalid JSON body" });
      return true;
    }
    const writeRoot =
      body !== null &&
      typeof body === "object" &&
      !Array.isArray(body) &&
      typeof (body as { project_root?: unknown }).project_root === "string"
        ? (body as { project_root: string }).project_root
        : undefined;
    let taskWriteRoot: string;
    try {
      const { wireRoot: selected } = await runsGetCall(() => resolveWritableCatalogRoot(
        { store, bootCwd: cwd },
        writeRoot,
      ));
      taskWriteRoot = selected.path;
    } catch (err) {
      if (err instanceof CatalogPathError) {
        json(res, err.code === "catalog_root_read_only" ? 403 : 400, catalogPathErrorBody(err));
        return true;
      }
      throw err;
    }
    const filled = await place(taskWriteRoot, body, placeTask);
    if (!filled.ok) return true;
    const parsed = parseCreateTaskBody(filled.body);
    if ("ok" in parsed) {
      json(res, parsed.status, { error: parsed.error });
      return true;
    }
    const stageflowCtx = await runsGetCall(() => resolveStageflowContext(taskWriteRoot));
    if (stageflowCtx.manifestStatus !== "ok") {
      json(res, 400, {
        error: "Project root not found; initialize stageflow.yaml",
      });
      return true;
    }
    const result = await runsGetCall(() => catalogWrite(deps.catalogDefinitions, stageflowCtx.projectRoot, () => createTask(stageflowCtx.projectRoot, parsed)));
    if (!result.ok) {
      json(res, result.status, { error: result.error });
      return true;
    }
    json(res, 201, { task: result.task });
    return true;
  }

  const taskDetailMatch = pathname.match(/^\/api\/tasks\/([^/]+)$/);
  if (method === "GET" && taskDetailMatch) {
    const taskId = decodePathSegment(taskDetailMatch[1] ?? "");
    const projectRootFilter =
      url.searchParams.get("project_root") ?? undefined;
    const lookup = await runsGetCall(() => findTaskInCatalogMulti({
      store,
      bootCwd: cwd,
      taskId,
      projectRootFilter,
    }));
    if (!lookup.ok) {
      if (lookup.status === 409) {
        json(res, 409, {
          error: lookup.error,
          code: lookup.code,
          project_roots: lookup.project_roots,
        });
        return true;
      }
      if (lookup.status === 400) {
        json(res, 400, {
          error: lookup.error,
          code: lookup.code,
        });
        return true;
      }
      json(res, 404, { error: lookup.error });
      return true;
    }
    json(res, 200, { task: lookup.task });
    return true;
  }

  if (method === "PUT" && taskDetailMatch) {
    const taskId = decodePathSegment(taskDetailMatch[1] ?? "");
    const projectRootFilter =
      url.searchParams.get("project_root") ?? undefined;
    let body: unknown;
    try {
      body = await runsGetCall(() => readJsonBody(req));
    } catch (err) {
      if (err instanceof HttpBodyError && err.status === 413) throw err;
      json(res, 400, { error: "Invalid JSON body" });
      return true;
    }
    const parsed = parseUpdateTaskBody(body);
    if ("ok" in parsed) {
      json(res, parsed.status, { error: parsed.error });
      return true;
    }
    const update = () => updateTask({
      store,
      bootCwd: cwd,
      taskId,
      input: parsed,
      projectRootFilter,
    });
    let writeRoot = projectRootFilter;
    if (writeRoot === undefined && deps.catalogDefinitions?.enabled) {
      const lookup = await runsGetCall(() => findTaskInCatalogMulti({ store, bootCwd: cwd, taskId }));
      if (lookup.ok) writeRoot = lookup.task.project_root;
    }
    const result = await runsGetCall(() =>
      writeRoot === undefined ? update() : catalogWrite(deps.catalogDefinitions, writeRoot, update),
    );
    if (!result.ok) {
      json(res, result.status, {
        error: result.error,
        ...(result.code !== undefined ? { code: result.code } : {}),
        ...(result.project_roots !== undefined
          ? { project_roots: result.project_roots }
          : {}),
      });
      return true;
    }
    json(res, 200, { task: result.task });
    return true;
  }

  if (method === "GET" && pathname === "/api/tasks") {
    const filter = url.searchParams.get("project_root") ?? undefined;
    const result = await runsGetCall(() => listTasksMultiProject({
      store,
      bootCwd: cwd,
      projectRootFilter: filter,
      beforeRoot: (root) => syncCatalogRoot(deps.catalogDefinitions, root),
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
      tasks: result.items,
      root_errors: result.root_errors,
      ...(result.tip !== undefined ? { tip: result.tip } : {}),
    });
    return true;
  }

  if (method === "GET" && pathname === "/api/pipelines") {
    const filter = url.searchParams.get("project_root") ?? undefined;
    const result = await runsGetCall(() => listPipelinesMultiProject({
      store,
      bootCwd: cwd,
      projectRootFilter: filter,
      beforeRoot: (root) => syncCatalogRoot(deps.catalogDefinitions, root),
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
      pipelines: result.items,
      root_errors: result.root_errors,
      ...(result.tip !== undefined ? { tip: result.tip } : {}),
    });
    return true;
  }

  if (method === "GET" && pathname === "/api/stages") {
    json(res, 404, {
      error: "Global stage library removed; stages are pipeline-scoped",
    });
    return true;
  }

  if (method === "POST" && pathname === "/api/stages") {
    let body: unknown;
    try {
      body = await runsGetCall(() => readJsonBody(req));
    } catch (err) {
      if (err instanceof HttpBodyError && err.status === 413) throw err;
      json(res, 400, { error: "Invalid JSON body" });
      return true;
    }
    const writeRoot =
      body !== null &&
      typeof body === "object" &&
      !Array.isArray(body) &&
      typeof (body as { project_root?: unknown }).project_root === "string"
        ? (body as { project_root: string }).project_root
        : undefined;
    let stageWriteRoot: string;
    try {
      const { wireRoot: selected } = await runsGetCall(() => resolveWritableCatalogRoot(
        { store, bootCwd: cwd },
        writeRoot,
      ));
      stageWriteRoot = selected.path;
    } catch (err) {
      if (err instanceof CatalogPathError) {
        json(res, err.code === "catalog_root_read_only" ? 403 : 400, catalogPathErrorBody(err));
        return true;
      }
      throw err;
    }
    const filled = await place(stageWriteRoot, body, placeStage);
    if (!filled.ok) return true;
    const parsed = parseCreateStageBody(filled.body);
    if ("ok" in parsed) {
      json(res, parsed.status, { error: parsed.error });
      return true;
    }
    const ctx = await runsGetCall(() => resolveStageflowContext(stageWriteRoot));
    if (ctx.manifestStatus !== "ok") {
      json(res, 400, {
        error: "Project root not found; initialize stageflow.yaml",
      });
      return true;
    }
    const result = await runsGetCall(() => catalogWrite(deps.catalogDefinitions, ctx.projectRoot, () => createStage(ctx.projectRoot, parsed)));
    if (!result.ok) {
      json(res, result.status, { error: result.error });
      return true;
    }
    json(res, 201, result.stage);
    return true;
  }

  if (method === "POST" && pathname === "/api/pipelines") {
    let body: unknown;
    try {
      body = await runsGetCall(() => readJsonBody(req));
    } catch (err) {
      if (err instanceof HttpBodyError && err.status === 413) throw err;
      json(res, 400, { error: "Invalid JSON body" });
      return true;
    }
    const writeRoot =
      body !== null &&
      typeof body === "object" &&
      !Array.isArray(body) &&
      typeof (body as { project_root?: unknown }).project_root === "string"
        ? (body as { project_root: string }).project_root
        : undefined;
    let pipelineWriteRoot: string;
    try {
      const { wireRoot: selected } = await runsGetCall(() => resolveWritableCatalogRoot(
        { store, bootCwd: cwd },
        writeRoot,
      ));
      pipelineWriteRoot = selected.path;
    } catch (err) {
      if (err instanceof CatalogPathError) {
        json(res, err.code === "catalog_root_read_only" ? 403 : 400, catalogPathErrorBody(err));
        return true;
      }
      throw err;
    }
    const filled = await place(pipelineWriteRoot, body, placePipeline);
    if (!filled.ok) return true;
    const parsed = parseCreatePipelineBody(filled.body);
    if ("ok" in parsed) {
      json(res, parsed.status, { error: parsed.error });
      return true;
    }
    const ctx = await runsGetCall(() => resolveStageflowContext(pipelineWriteRoot));
    if (ctx.manifestStatus !== "ok") {
      json(res, 400, {
        error: "Project root not found; initialize stageflow.yaml",
      });
      return true;
    }
    const result = await runsGetCall(() => catalogWrite(deps.catalogDefinitions, ctx.projectRoot, () => createPipeline(ctx.projectRoot, parsed, deps.memories ? { memories: deps.memories } : {})));
    if (!result.ok) {
      json(res, result.status, { error: result.error });
      return true;
    }
    json(res, 201, result.pipeline);
    return true;
  }

  return false;
}
