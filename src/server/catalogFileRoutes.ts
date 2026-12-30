import { isConfinedOwner } from "../owner/confinement.js";
import { contentHash } from "../config/atomicWrite.js";
import type { MemoryStorePort } from "../memory/store.js";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { readCatalogFile, writeCatalogFile, catalogFileErrorStatus } from "../config/catalogFile.js";
import { catalogPathErrorBody, CatalogPathError, resolveCatalogRelativePath, resolveCatalogStartInput, resolveWritableCatalogRoot } from "../config/catalogRelativePath.js";
import { validateCatalog } from "../config/validateCatalog.js";
import type { RunStore } from "../runstore/port.js";
import { isListableExtension, listCatalogFiles } from "../config/listCatalogFiles.js";
import { listCatalogRootsForApi } from "./healthSurfaces.js";
import { runsGetCall, readJsonBody, HttpBodyError, type Json } from "./routeSupport.js";
import type { WorkspaceCatalogState } from "../project/workspaceCatalog.js";
import type { CatalogDefinitionService } from "../catalog/definitionService.js";
import { getRequestOwner } from "../owner/context.js";

async function syncCatalogRoot(service: CatalogDefinitionService | undefined, root: string): Promise<void> {
  if (!service?.enabled) return;
  await service.sync(getRequestOwner(), root);
}

function catalogWrite<T>(service: CatalogDefinitionService | undefined, root: string, run: () => Promise<T>): Promise<T> {
  return service ? service.write(getRequestOwner(), root, run) : run();
}

export async function handleCatalogFileRoutes(
  req: IncomingMessage,
  method: string,
  pathname: string,
  url: URL,
  deps: { store: RunStore; cwd: string; workspaceCatalogState: WorkspaceCatalogState; memories?: MemoryStorePort; catalogDefinitions?: CatalogDefinitionService },
  res: ServerResponse,
  json: Json,
): Promise<boolean> {
  const { store, cwd, workspaceCatalogState } = deps;
  if (method === "GET" && pathname === "/api/catalog/roots") {
    const roots = await runsGetCall(() => listCatalogRootsForApi({ store, bootCwd: cwd, workspace: workspaceCatalogState }));
    json(res, 200, { roots });
    return true;
  }

  if (method === "POST" && pathname === "/api/catalog/validate") {
    let body: unknown;
    try {
      body = await runsGetCall(() => readJsonBody(req));
    } catch (err) {
      if (err instanceof HttpBodyError && err.status === 413) throw err;
      json(res, 400, { error: "Invalid JSON body" });
      return true;
    }
    if (body !== null && typeof body === "object" && !Array.isArray(body)) {
      const record = body as Record<string, unknown>;
      let pipeline =
        typeof record.pipeline === "string" ? record.pipeline : undefined;
      let task = typeof record.task === "string" ? record.task : undefined;
      let stage =
        typeof record.stage === "string" ? record.stage : undefined;
      const strict = record.strict === true;
      const projectRoot =
        typeof record.project_root === "string" && record.project_root.trim()
          ? record.project_root.trim()
          : undefined;
      const scopedCount = [pipeline, task, stage].filter(
        (v) => v !== undefined,
      ).length;
      if (scopedCount > 1) {
        json(res, 400, {
          error: "Use at most one of pipeline, task, or stage",
        });
        return true;
      }
      // With nothing scoped, the whole project is validated: the Host's for its owner, another owner's own root.
      let validateCwd = cwd;
      if (isConfinedOwner() && pipeline === undefined && task === undefined && stage === undefined) {
        try {
          validateCwd = (await runsGetCall(() => resolveCatalogStartInput({ store, bootCwd: cwd }, projectRoot))).wireRoot.path;
        } catch (err) {
          if (!(err instanceof CatalogPathError)) throw err;
          json(res, 400, catalogPathErrorBody(err));
          return true;
        }
      }
      if (pipeline !== undefined || task !== undefined || stage !== undefined) {
        try {
          const { wireRoot, roots } = await runsGetCall(() => resolveCatalogStartInput(
            { store, bootCwd: cwd },
            projectRoot,
          ));
          validateCwd = wireRoot.path;
          if (pipeline !== undefined) {
            pipeline = resolveCatalogRelativePath({
              inputPath: pipeline.trim(),
              projectRoot: wireRoot.project_root,
              roots,
              fieldName: "pipeline",
            }).absolutePath;
          }
          if (task !== undefined) {
            task = resolveCatalogRelativePath({
              inputPath: task.trim(),
              projectRoot: wireRoot.project_root,
              roots,
              fieldName: "task",
            }).absolutePath;
          }
          if (stage !== undefined) {
            stage = resolveCatalogRelativePath({
              inputPath: stage.trim(),
              projectRoot: wireRoot.project_root,
              roots,
              fieldName: "stage",
            }).absolutePath;
          }
        } catch (err) {
          if (err instanceof CatalogPathError) {
            json(res, 400, catalogPathErrorBody(err));
            return true;
          }
          throw err;
        }
      }
      const scope = pipeline
        ? "pipeline"
        : task
          ? "task"
          : stage
            ? "stage"
            : "full";
      const stageContent =
        typeof record.content === "string" ? record.content : undefined;
      if (stageContent !== undefined && stage === undefined) {
        json(res, 400, {
          error: "content is only supported with stage",
        });
        return true;
      }
      await runsGetCall(() => syncCatalogRoot(deps.catalogDefinitions, validateCwd));
      const result = await runsGetCall(() => validateCatalog({
        scope,
        cwd: validateCwd,
        ...(pipeline !== undefined ||
        task !== undefined ||
        stage !== undefined
          ? { projectRoot: validateCwd }
          : {}),
        pipeline,
        task,
        stage,
        ...(stageContent !== undefined ? { stageContent } : {}),
        strict,
        ...(deps.memories ? { memories: deps.memories } : {}),
      }));
      json(res, 200, result);
      return true;
    }
    json(res, 400, { error: "Request body must be an object" });
    return true;
  }

  if (method === "GET" && pathname === "/api/catalog/file") {
    const relPath = url.searchParams.get("path");
    if (relPath === null || relPath.length === 0) {
      json(res, 400, { error: "path query parameter is required" });
      return true;
    }
    const projectRoot = url.searchParams.get("project_root") ?? undefined;
    try {
      const { roots, wireRoot } = await runsGetCall(() => resolveCatalogStartInput({ store, bootCwd: cwd }, projectRoot));
      await runsGetCall(() => syncCatalogRoot(deps.catalogDefinitions, wireRoot.path));
      const result = await runsGetCall(() => readCatalogFile({
        inputPath: relPath,
        projectRoot,
        roots,
        fieldName: "path",
      }));
      if (!result.ok) {
        json(res, catalogFileErrorStatus(result.code), { error: result.error, code: result.code });
        return true;
      }
      json(res, 200, { path: result.path, content: result.content, hash: contentHash(result.content) });
      return true;
    } catch (err) {
      if (err instanceof CatalogPathError) {
        json(res, 400, catalogPathErrorBody(err));
        return true;
      }
      throw err;
    }
  }

  if (method === "GET" && pathname === "/api/catalog/files") {
    const ext = url.searchParams.get("ext") ?? "";
    if (!isListableExtension(ext)) {
      json(res, 400, { error: "ext must be a file extension such as .json", code: "invalid_extension" });
      return true;
    }
    try {
      const { wireRoot } = await runsGetCall(() => resolveCatalogStartInput(
        { store, bootCwd: cwd },
        url.searchParams.get("project_root") ?? undefined,
      ));
      await runsGetCall(() => syncCatalogRoot(deps.catalogDefinitions, wireRoot.path));
      const listed = await runsGetCall(() => listCatalogFiles(wireRoot.path, ext));
      json(res, 200, { project_root: wireRoot.project_root, ext, files: listed.files, truncated: listed.truncated });
      return true;
    } catch (err) {
      if (err instanceof CatalogPathError) {
        json(res, 400, catalogPathErrorBody(err));
        return true;
      }
      throw err;
    }
  }

  if (method === "PUT" && pathname === "/api/catalog/file") {
    let body: unknown;
    try {
      body = await runsGetCall(() => readJsonBody(req));
    } catch (err) {
      if (err instanceof HttpBodyError && err.status === 413) throw err;
      json(res, 400, { error: "Invalid JSON body" });
      return true;
    }
    if (body === null || typeof body !== "object" || Array.isArray(body)) {
      json(res, 400, { error: "Request body must be an object" });
      return true;
    }
    const record = body as Record<string, unknown>;
    const relPath =
      typeof record.path === "string" ? record.path.trim() : "";
    if (!relPath) {
      json(res, 400, { error: "path is required" });
      return true;
    }
    if (typeof record.content !== "string") {
      json(res, 400, { error: "content must be a string" });
      return true;
    }
    const catalogContent = record.content;
    const writeRoot =
      typeof record.project_root === "string"
        ? record.project_root
        : undefined;
    try {
      const { wireRoot, roots } = await runsGetCall(() => resolveWritableCatalogRoot(
        { store, bootCwd: cwd },
        writeRoot,
      ));
      const result = await runsGetCall(() => catalogWrite(deps.catalogDefinitions, wireRoot.path, () => writeCatalogFile({
        inputPath: relPath,
        content: catalogContent,
        ...(record.create === true ? { create: true } : {}),
        ...(typeof record.base_hash === "string" ? { baseHash: record.base_hash } : {}),
        ...(record.preserve_formatting === true ? { preserveFormatting: true } : {}),
        projectRoot: wireRoot.project_root,
        roots,
        fieldName: "path",
      })));
      if (!result.ok) {
        json(res, catalogFileErrorStatus(result.code), {
          error: result.error,
          code: result.code,
          ...(result.findings !== undefined
            ? { findings: result.findings }
            : {}),
        });
        return true;
      }
      json(res, 200, {
        path: result.path,
        content: result.content,
        hash: result.hash,
        ...(result.warnings !== undefined ? { warnings: result.warnings } : {}),
      });
      return true;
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

  return false;
}
