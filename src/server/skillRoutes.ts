import { isConfinedOwner } from "../owner/confinement.js";
import { runInstalledSkillDoctor } from "../cli/skillsCommand.js";
import type { IncomingMessage, ServerResponse } from "node:http";
import { catalogPathErrorBody, CatalogPathError, resolveCatalogStartInput, resolveWritableCatalogRoot } from "../config/catalogRelativePath.js";
import { listExtensions } from "../config/listExtensions.js";
import { listSkills } from "../config/listSkills.js";
import { buildSkillUsageIndex } from "../config/skillUsageIndex.js";
import { installSkillFromCommand, parseInstallSkillBody } from "../config/installSkillRequest.js";
import { resolveStageflowContext } from "../project/resolveStageflowContext.js";
import type { RunStore } from "../runstore/port.js";
import { runsGetCall, readJsonBody, HttpBodyError, type Json, decodePathSegment } from "./routeSupport.js";

export async function handleSkillRoutes(
  req: IncomingMessage,
  method: string,
  pathname: string,
  url: URL,
  deps: { store: RunStore; cwd: string; agentDir: string },
  res: ServerResponse,
  json: Json,
): Promise<boolean> {
  const { store, cwd, agentDir } = deps;
  if (method === "GET" && pathname === "/api/skills/usage") {
    const projectRoot = url.searchParams.get("project_root") ?? undefined;
    let usageRoot: string;
    try {
      const { wireRoot } =
        projectRoot === undefined && !isConfinedOwner()
          ? await runsGetCall(() =>
              resolveWritableCatalogRoot({ store, bootCwd: cwd }, undefined),
            )
          : await runsGetCall(() =>
              resolveCatalogStartInput({ store, bootCwd: cwd }, projectRoot),
            );
      usageRoot = wireRoot.path;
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
    const usages = await runsGetCall(() => buildSkillUsageIndex(usageRoot));
    if (usages === null) {
      json(res, 404, { error: "No Stageflow catalog found" });
      return true;
    }
    json(res, 200, { usages });
    return true;
  }

  if (method === "GET" && pathname === "/api/skills") {
    const projectRoot = url.searchParams.get("project_root") ?? undefined;
    try {
      const { wireRoot } =
        projectRoot === undefined && !isConfinedOwner()
          ? await runsGetCall(() =>
              resolveWritableCatalogRoot({ store, bootCwd: cwd }, undefined),
            )
          : await runsGetCall(() =>
              resolveCatalogStartInput({ store, bootCwd: cwd }, projectRoot),
            );
      json(res, 200, await runsGetCall(() => listSkills({ cwd: wireRoot.path, agentDir })));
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
    return true;
  }

  const doctorMatch = /^\/api\/skills\/([^/]+)\/doctor$/.exec(pathname);
  if (method === "POST" && doctorMatch) {
    let skillWriteRoot: string;
    try {
      const { wireRoot: selected } = await runsGetCall(() => resolveWritableCatalogRoot({ store, bootCwd: cwd }, undefined));
      skillWriteRoot = selected.path;
    } catch (err) {
      if (err instanceof CatalogPathError) {
        json(res, err.code === "catalog_root_read_only" ? 403 : 400, catalogPathErrorBody(err));
        return true;
      }
      throw err;
    }
    const doctorCtx = await runsGetCall(() => resolveStageflowContext(skillWriteRoot));
    if (doctorCtx.manifestStatus !== "ok") {
      json(res, 400, { error: "Project root not found; initialize stageflow.yaml" });
      return true;
    }
    const ran = await runsGetCall(() => runInstalledSkillDoctor({
      projectRoot: doctorCtx.projectRoot,
      skillName: decodePathSegment(doctorMatch[1]!),
    }));
    if (!ran.ok) {
      json(res, ran.status, { error: ran.error });
      return true;
    }
    json(res, 200, { ok: true, doctor_script: ran.script });
    return true;
  }

  if (method === "POST" && pathname === "/api/skills/install") {
    let body: unknown;
    try {
      body = await runsGetCall(() => readJsonBody(req));
    } catch (err) {
      if (err instanceof HttpBodyError && err.status === 413) throw err;
      json(res, 400, { error: "Invalid JSON body" });
      return true;
    }
    const parsed = parseInstallSkillBody(body);
    if ("ok" in parsed) {
      json(res, parsed.status, { error: parsed.error });
      return true;
    }
    let skillWriteRoot: string;
    try {
      const { wireRoot: selected } = await runsGetCall(() => resolveWritableCatalogRoot(
        { store, bootCwd: cwd },
        undefined,
      ));
      skillWriteRoot = selected.path;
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
    const stageflowCtx = await runsGetCall(() => resolveStageflowContext(skillWriteRoot));
    if (stageflowCtx.manifestStatus !== "ok") {
      json(res, 400, {
        error: "Project root not found; initialize stageflow.yaml",
      });
      return true;
    }
    const result = await runsGetCall(() => installSkillFromCommand({
      projectRoot: stageflowCtx.projectRoot,
      command: parsed.command,
      runDoctor: parsed.runDoctor,
    }));
    if (!result.ok) {
      json(res, result.status ?? 400, { error: result.error });
      return true;
    }
    json(res, 201, {
      ok: true,
      skill_name: result.skill_name,
      dest_path: result.dest_path,
      project_root: result.project_root,
      ...(result.doctor !== undefined
        ? {
            doctor_available: true,
            doctor_script: result.doctor.script,
          }
        : {}),
    });
    return true;
  }

  if (method === "GET" && pathname === "/api/extensions") {
    json(res, 200, await runsGetCall(() => listExtensions({ cwd, agentDir })));
    return true;
  }
  return false;
}
