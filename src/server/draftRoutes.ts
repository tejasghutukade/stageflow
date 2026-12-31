import type { IncomingMessage, ServerResponse } from "node:http";
import { placed, placeDraftBody, type Placement } from "../config/hostPlacement.js";
import type { MemoryStorePort } from "../memory/store.js";
import type { CatalogDefinitionService } from "../catalog/definitionService.js";
import { getRequestOwner } from "../owner/context.js";
import path from "node:path";
import { loadDraftPackage, loadTaskArtifact, parseAttachTaskBody, parseCreateDraftPackageBody, parseDraftPackageBody, parseOpenDraftPackageBody, parseOverwriteDraftPackageBody, parsePlanDraftPackageBody, planDraftPackage, validateDraftPackage } from "../config/draftPackage.js";
import { publishDraftPackage } from "../config/publishDraftPackage.js";
import { listPipelinesForContext } from "../config/browseCatalog.js";
import { catalogContextFromStageflow } from "../config/resolveCatalogContext.js";
import { catalogPathErrorBody, CatalogPathError, resolveCatalogRelativePath, resolveCatalogStartInput, resolveDefaultWriteRoot, resolveWritableCatalogRoot } from "../config/catalogRelativePath.js";
import type { CatalogRoot } from "../config/resolveCatalogRoots.js";
import { resolveStageflowContext } from "../project/resolveStageflowContext.js";
import type { RunStore } from "../runstore/port.js";
import { runsGetCall, readJsonBody, HttpBodyError, type Json } from "./routeSupport.js";

function draftCatalogRootWire(root: CatalogRoot): {
  project_root: string;
  root_kind: CatalogRoot["kind"];
  read_only: boolean;
} {
  return {
    project_root: root.project_root,
    root_kind: root.kind,
    read_only: root.read_only,
  };
}

export async function handleDraftRoutes(
  req: IncomingMessage,
  method: string,
  pathname: string,
  deps: { store: RunStore; cwd: string; memories?: MemoryStorePort; catalogDefinitions?: CatalogDefinitionService },
  res: ServerResponse,
  json: Json,
): Promise<boolean> {
  const { store, cwd } = deps;
  const place = async (root: string, body: unknown, mode: "create" | "overwrite"): Promise<Placement> => {
    const result = await runsGetCall(() => placed(store, root, body, (projectRoot, given) => placeDraftBody(projectRoot, given, mode)));
    if (!result.ok) json(res, result.status, { error: result.error });
    return result;
  };
  if (method === "POST" && pathname === "/api/drafts/validate") {
    let body: unknown;
    try {
      body = await runsGetCall(() => readJsonBody(req));
    } catch (err) {
      if (err instanceof HttpBodyError && err.status === 413) throw err;
      json(res, 400, { error: "Invalid JSON body" });
      return true;
    }
    const draftParsed = parseDraftPackageBody(body);
    if ("ok" in draftParsed) {
      json(res, draftParsed.status, { error: draftParsed.error });
      return true;
    }
    const writeRoot =
      body !== null &&
      typeof body === "object" &&
      !Array.isArray(body) &&
      typeof (body as { project_root?: unknown }).project_root === "string"
        ? (body as { project_root: string }).project_root
        : undefined;
    let validateRoot: string;
    try {
      const { wireRoot: selected } = await runsGetCall(() => resolveDefaultWriteRoot(
        { store, bootCwd: cwd },
        writeRoot,
      ));
      validateRoot = selected.path;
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
    const ctx = await runsGetCall(() => resolveStageflowContext(validateRoot));
    const result = await runsGetCall(() => validateDraftPackage(draftParsed, {
      cwd: ctx.projectRoot,
      projectRoot: ctx.projectRoot,
      strict: true,
      ...(deps.memories ? { memories: deps.memories } : {}),
    }));
    json(res, 200, result);
    return true;
  }

  if (method === "POST" && pathname === "/api/drafts/create") {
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
    let draftWriteRoot: string;
    let draftWriteWireRoot: CatalogRoot;
    try {
      const { wireRoot: selected } = await runsGetCall(() => resolveWritableCatalogRoot(
        { store, bootCwd: cwd },
        writeRoot,
      ));
      draftWriteRoot = selected.path;
      draftWriteWireRoot = selected;
    } catch (err) {
      if (err instanceof CatalogPathError) {
        json(res, err.code === "catalog_root_read_only" ? 403 : 400, catalogPathErrorBody(err));
        return true;
      }
      throw err;
    }
    const filled = await place(draftWriteRoot, body, "create");
    if (!filled.ok) return true;
    const parsed = parseCreateDraftPackageBody(filled.body);
    if ("ok" in parsed) {
      json(res, parsed.status, { error: parsed.error });
      return true;
    }
    const ctx = await runsGetCall(() => resolveStageflowContext(draftWriteRoot));
    if (ctx.manifestStatus !== "ok") {
      json(res, 400, {
        error: "Project root not found; initialize stageflow.yaml",
      });
      return true;
    }
    const publish = async () => {
      const published = await publishDraftPackage(ctx.projectRoot, parsed, "create", {
        catalogRootKind: draftWriteWireRoot.kind,
        ...(deps.memories ? { memories: deps.memories } : {}),
      });
      return await published.write;
    };
    const result = await runsGetCall(() =>
      deps.catalogDefinitions ? deps.catalogDefinitions.write(getRequestOwner(), ctx.projectRoot, publish) : publish(),
    );
    if (!result.ok) {
      json(res, result.status, {
        error: result.error,
        ...(result.code ? { code: result.code } : {}),
        ...(result.fileHashes ? { fileHashes: result.fileHashes } : {}),
        ...(result.findings ? { findings: result.findings } : {}),
      });
      return true;
    }
    json(res, 201, {
      pipeline: result.pipeline,
      pipelinePath: result.pipelinePath,
      stagePaths: result.stagePaths,
      fileHashes: result.fileHashes,
      catalog_root_path: ctx.projectRoot,
      ...draftCatalogRootWire(draftWriteWireRoot),
      ...(result.taskPath !== undefined ? { taskPath: result.taskPath } : {}),
    });
    return true;
  }

  if (method === "POST" && pathname === "/api/drafts/overwrite") {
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
    let draftWriteRoot: string;
    let draftWriteWireRoot: CatalogRoot;
    try {
      const { wireRoot: selected } = await runsGetCall(() => resolveWritableCatalogRoot(
        { store, bootCwd: cwd },
        writeRoot,
      ));
      draftWriteRoot = selected.path;
      draftWriteWireRoot = selected;
    } catch (err) {
      if (err instanceof CatalogPathError) {
        json(res, err.code === "catalog_root_read_only" ? 403 : 400, catalogPathErrorBody(err));
        return true;
      }
      throw err;
    }
    const filled = await place(draftWriteRoot, body, "overwrite");
    if (!filled.ok) return true;
    const parsed = parseOverwriteDraftPackageBody(filled.body);
    if ("ok" in parsed) {
      json(res, parsed.status, { error: parsed.error });
      return true;
    }
    const ctx = await runsGetCall(() => resolveStageflowContext(draftWriteRoot));
    if (ctx.manifestStatus !== "ok") {
      json(res, 400, {
        error: "Project root not found; initialize stageflow.yaml",
      });
      return true;
    }
    const publish = async () => {
      const published = await publishDraftPackage(ctx.projectRoot, parsed, "overwrite", {
        catalogRootKind: draftWriteWireRoot.kind,
        ...(deps.memories ? { memories: deps.memories } : {}),
      });
      return await published.write;
    };
    const result = await runsGetCall(() =>
      deps.catalogDefinitions ? deps.catalogDefinitions.write(getRequestOwner(), ctx.projectRoot, publish) : publish(),
    );
    if (!result.ok) {
      json(res, result.status, {
        error: result.error,
        ...(result.code ? { code: result.code } : {}),
        ...(result.fileHashes ? { fileHashes: result.fileHashes } : {}),
        ...(result.findings ? { findings: result.findings } : {}),
      });
      return true;
    }
    json(res, 200, {
      pipeline: result.pipeline,
      pipelinePath: result.pipelinePath,
      stagePaths: result.stagePaths,
      fileHashes: result.fileHashes,
      catalog_root_path: ctx.projectRoot,
      ...draftCatalogRootWire(draftWriteWireRoot),
      ...(result.taskPath !== undefined ? { taskPath: result.taskPath } : {}),
    });
    return true;
  }

  if (method === "POST" && pathname === "/api/drafts/plan") {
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
    let draftWriteRoot: string;
    try {
      const { wireRoot: selected } = await runsGetCall(() => resolveWritableCatalogRoot(
        { store, bootCwd: cwd },
        writeRoot,
      ));
      draftWriteRoot = selected.path;
    } catch (err) {
      if (err instanceof CatalogPathError) {
        json(res, err.code === "catalog_root_read_only" ? 403 : 400, catalogPathErrorBody(err));
        return true;
      }
      throw err;
    }
    const mode = (body as { mode?: unknown } | null)?.mode === "overwrite" ? "overwrite" : "create";
    const filled = await place(draftWriteRoot, body, mode);
    if (!filled.ok) return true;
    const parsed = parsePlanDraftPackageBody(filled.body);
    if ("ok" in parsed) {
      json(res, parsed.status, { error: parsed.error });
      return true;
    }
    const ctx = await runsGetCall(() => resolveStageflowContext(draftWriteRoot));
    if (ctx.manifestStatus !== "ok") {
      json(res, 400, {
        error: "Project root not found; initialize stageflow.yaml",
      });
      return true;
    }
    const catalogPipelines =
      parsed.mode === "create"
        ? await runsGetCall(() =>
            listPipelinesForContext(catalogContextFromStageflow(ctx)),
          )
        : [];
    const plan = await runsGetCall(() => planDraftPackage(ctx.projectRoot, parsed, {
      mode: parsed.mode,
      catalogPipelines,
    }));
    if (!plan.ok) {
      json(res, plan.status, { error: plan.error });
      return true;
    }
    json(res, 200, {
      pipelinePath: plan.pipelinePath,
      directory: plan.directory,
      files: plan.files,
      pipelineIdTaken: plan.pipelineIdTaken,
    });
    return true;
  }

  if (method === "POST" && pathname === "/api/drafts/open") {
    let body: unknown;
    try {
      body = await runsGetCall(() => readJsonBody(req));
    } catch (err) {
      if (err instanceof HttpBodyError && err.status === 413) throw err;
      json(res, 400, { error: "Invalid JSON body" });
      return true;
    }
    const parsed = parseOpenDraftPackageBody(body);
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
    let wireRoot;
    let roots;
    try {
      ({ wireRoot, roots } = await runsGetCall(() => resolveCatalogStartInput(
        { store, bootCwd: cwd },
        writeRoot,
      )));
    } catch (err) {
      if (err instanceof CatalogPathError) {
        json(res, err.code === "catalog_root_read_only" ? 403 : 400, catalogPathErrorBody(err));
        return true;
      }
      throw err;
    }
    let pipelineRel: string;
    let taskRel: string | undefined;
    try {
      pipelineRel = resolveCatalogRelativePath({
        inputPath: parsed.path,
        projectRoot: writeRoot,
        roots,
        fieldName: "path",
      }).relativePath;
      if (parsed.taskPath) {
        taskRel = resolveCatalogRelativePath({
          inputPath: parsed.taskPath,
          projectRoot: writeRoot,
          roots,
          fieldName: "task",
        }).relativePath;
      }
    } catch (err) {
      if (err instanceof CatalogPathError) {
        json(res, 400, catalogPathErrorBody(err));
        return true;
      }
      throw err;
    }
    const ctx = await runsGetCall(() => resolveStageflowContext(wireRoot.path));
    const result = await runsGetCall(() => loadDraftPackage(ctx.projectRoot, pipelineRel, {
      ...(taskRel !== undefined ? { taskPath: taskRel } : {}),
    }));
    if (!result.ok) {
      json(res, result.status, { error: result.error });
      return true;
    }
    json(res, 200, {
      draft: result.draft,
      destination: result.destination,
      pipelinePath: result.pipelinePath,
      fileHashes: result.fileHashes,
      hasInclude: result.hasInclude,
      ...draftCatalogRootWire(wireRoot),
      ...(result.taskPath !== undefined ? { taskPath: result.taskPath } : {}),
    });
    return true;
  }

  if (method === "POST" && pathname === "/api/drafts/attach-task") {
    let body: unknown;
    try {
      body = await runsGetCall(() => readJsonBody(req));
    } catch (err) {
      if (err instanceof HttpBodyError && err.status === 413) throw err;
      json(res, 400, { error: "Invalid JSON body" });
      return true;
    }
    const parsed = parseAttachTaskBody(body);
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
    let wireRoot;
    let roots;
    try {
      ({ wireRoot, roots } = await runsGetCall(() => resolveCatalogStartInput(
        { store, bootCwd: cwd },
        writeRoot,
      )));
    } catch (err) {
      if (err instanceof CatalogPathError) {
        json(res, err.code === "catalog_root_read_only" ? 403 : 400, catalogPathErrorBody(err));
        return true;
      }
      throw err;
    }
    let taskRel: string;
    try {
      taskRel = resolveCatalogRelativePath({
        inputPath: parsed.taskPath,
        projectRoot: writeRoot,
        roots,
        fieldName: "task",
      }).relativePath;
    } catch (err) {
      if (err instanceof CatalogPathError) {
        json(res, 400, catalogPathErrorBody(err));
        return true;
      }
      throw err;
    }
    const ctx = await runsGetCall(() => resolveStageflowContext(wireRoot.path));
    const result = await runsGetCall(() => loadTaskArtifact(ctx.projectRoot, taskRel));
    if (!result.ok) {
      json(res, result.status, { error: result.error });
      return true;
    }
    json(res, 200, {
      task: result.task,
      taskPath: result.taskPath,
    });
    return true;
  }

  return false;
}
