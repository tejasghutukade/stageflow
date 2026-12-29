import { rm } from "node:fs/promises";
import path from "node:path";
import type { CatalogPath } from "../config/catalogSource.js";
import { writeCatalogFile } from "../config/catalogFile.js";
import {
  CatalogPathError,
  resolveCatalogRelativePath,
  resolveWritableCatalogRoot,
} from "../config/catalogRelativePath.js";
import type { OwnerScope } from "../owner/ownerScope.js";
import {
  readRunCatalogSnapshot,
  runSaveToCatalogAvailable,
  type RunCatalogSnapshot,
} from "./runCatalogSnapshot.js";
import { resolveCatalogRoots } from "../config/resolveCatalogRoots.js";
import type { RunMeta, RunStore } from "../runstore/port.js";

export type SaveRunCatalogInput = {
  pipeline_path?: string;
  task_path?: string;
  project_root?: string;
};

export type SaveRunCatalogResult =
  | {
      ok: true;
      pipeline_path: string;
      task_path: string;
      pipeline: { path: string };
      task: { path: string };
    }
  | { ok: false; status: number; error: string; code?: string };

type ParsedSavePaths =
  | { ok: true; pipelinePath: string; taskPath: string }
  | { ok: false; status: number; error: string };

function parseSavePaths(
  meta: RunMeta,
  snapshot: Extract<RunCatalogSnapshot, { ok: true }>,
  body: SaveRunCatalogInput,
): ParsedSavePaths {
  const pipelineDefault =
    snapshot.entry ?? (`pipelines/${meta.pipeline_id}.pipeline.yaml` as CatalogPath);
  const taskDefault = `tasks/${meta.task_id ?? meta.pipeline_id}.task.yaml`;
  const pipelinePath =
    typeof body.pipeline_path === "string" && body.pipeline_path.trim()
      ? body.pipeline_path.trim()
      : pipelineDefault;
  const taskPath =
    typeof body.task_path === "string" && body.task_path.trim()
      ? body.task_path.trim()
      : taskDefault;
  if (path.isAbsolute(pipelinePath) || path.isAbsolute(taskPath)) {
    return { ok: false, status: 400, error: "pipeline_path and task_path must be catalog-relative" };
  }
  if (pipelinePath.includes("..") || taskPath.includes("..")) {
    return { ok: false, status: 400, error: "path must not contain .." };
  }
  return { ok: true, pipelinePath, taskPath };
}

export async function saveRunCatalog(
  store: RunStore,
  owner: OwnerScope,
  runId: string,
  body: SaveRunCatalogInput,
  options: { bootCwd: string },
): Promise<SaveRunCatalogResult> {
  const meta = await store.readRunMeta(owner, runId);
  if (!runSaveToCatalogAvailable(meta)) {
    return {
      ok: false,
      status: 409,
      error: "Only runs without a catalog pipeline path can be saved to the catalog",
      code: "run_save_catalog_not_inline",
    };
  }
  const snapshot = await readRunCatalogSnapshot(store, owner, runId, options);
  if (!snapshot.ok) {
    return { ok: false, status: snapshot.status, error: snapshot.error, code: snapshot.code };
  }
  if (!snapshot.save_available) {
    return {
      ok: false,
      status: 409,
      error: "This run cannot be saved to the catalog",
      code: "run_save_catalog_not_inline",
    };
  }

  const paths = parseSavePaths(meta, snapshot, body);
  if (!paths.ok) {
    return paths;
  }
  const { pipelinePath, taskPath } = paths;

  try {
    await resolveWritableCatalogRoot({ store, bootCwd: options.bootCwd }, body.project_root);
  } catch (err) {
    if (err instanceof CatalogPathError) {
      return {
        ok: false,
        status: err.code === "catalog_root_read_only" ? 403 : 400,
        error: err.message,
        code: err.code,
      };
    }
    throw err;
  }

  const roots = await resolveCatalogRoots({ store, bootCwd: options.bootCwd });
  try {
    resolveCatalogRelativePath({
      inputPath: pipelinePath,
      projectRoot: body.project_root,
      roots,
    });
    resolveCatalogRelativePath({
      inputPath: taskPath,
      projectRoot: body.project_root,
      roots,
    });
  } catch (err) {
    if (err instanceof CatalogPathError) {
      return { ok: false, status: 400, error: err.message, code: err.code };
    }
    throw err;
  }

  const taskYaml = await store.readTaskYaml(owner, runId);
  if (taskYaml === undefined || taskYaml.trim() === "") {
    return { ok: false, status: 409, error: "Run has no stored task body", code: "run_task_missing" };
  }

  const written: string[] = [];
  const rollback = async () => {
    for (const rel of written) {
      try {
        const resolved = resolveCatalogRelativePath({
          inputPath: rel,
          projectRoot: body.project_root,
          roots,
        });
        await rm(resolved.absolutePath, { force: true });
      } catch {
        // best effort
      }
    }
  };

  const writeOne = async (rel: string, content: string): Promise<SaveRunCatalogResult | null> => {
    const result = await writeCatalogFile({
      inputPath: rel,
      projectRoot: body.project_root,
      roots,
      content,
      create: true,
    });
    if (!result.ok) {
      await rollback();
      return {
        ok: false,
        status: result.code === "catalog_file_exists" ? 409 : 400,
        error: result.error,
        code: result.code,
      };
    }
    written.push(rel);
    return null;
  };

  const pipelineFiles =
    snapshot.files.length === 1 && snapshot.kind === "inline"
      ? [{ path: pipelinePath, content: snapshot.files[0]!.content }]
      : snapshot.files.map((f) => ({ path: f.path, content: f.content }));

  for (const file of pipelineFiles) {
    const fail = await writeOne(file.path, file.content);
    if (fail) return fail;
  }

  const taskFail = await writeOne(taskPath, taskYaml.endsWith("\n") ? taskYaml : `${taskYaml}\n`);
  if (taskFail) return taskFail;

  return {
    ok: true,
    pipeline_path: pipelinePath,
    task_path: taskPath,
    pipeline: { path: pipelinePath },
    task: { path: taskPath },
  };
}