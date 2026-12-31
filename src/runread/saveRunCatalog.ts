import path from "node:path";
import type { CatalogDefinitionService } from "../catalog/definitionService.js";
import { catalogFileErrorStatus, writeCatalogFile } from "../config/catalogFile.js";
import {
  catalogPathErrorBody,
  CatalogPathError,
  resolveCatalogRelativePath,
  resolveWritableCatalogRoot,
} from "../config/catalogRelativePath.js";
import { hostPlacesFiles, kindDirectory, scanPaths } from "../config/hostPlacement.js";
import { nameInUse } from "../config/nameInUse.js";
import { findCatalogPathById } from "../runtime/triggerCatalog.js";
import { ensureCatalogScanRoot } from "../config/ensureCatalogScanRoot.js";
import type { ValidationFinding } from "../config/validateCatalog.js";
import type { OwnerScope } from "../owner/ownerScope.js";
import { parseRunManifest } from "../runstore/runManifest.js";
import type { RunMeta, RunStore } from "../runstore/port.js";
import { defaultSavePaths, inlinePipelineYaml, runSaveToCatalogAvailable } from "./runCatalogSnapshot.js";

export type SaveRunCatalogInput = {
  pipeline_path?: string;
  task_path?: string;
  project_root?: string;
};

export type SaveRunCatalogResult =
  | {
      ok: true;
      project_root: string;
      pipeline_path: string;
      task_path: string;
      pipeline: { path: string };
      task: { path: string };
      warnings: string[];
    }
  | {
      ok: false;
      status: number;
      error: string;
      code: string;
      findings?: ValidationFinding[];
    };

type Failure = Extract<SaveRunCatalogResult, { ok: false }>;

function invalidPath(error: string): Failure {
  return { ok: false, status: 400, error, code: "run_save_catalog_invalid_path" };
}

function checkPath(value: string, kind: "pipeline" | "task"): Failure | undefined {
  if (path.isAbsolute(value)) return invalidPath(`${kind}_path must be catalog-relative`);
  if (value.split(/[\\/]/).includes("..")) return invalidPath(`${kind}_path must not contain ..`);
  // Any other name is saved but never listed under Pipelines or Tasks.
  if (!new RegExp(`[^\\\\/]\\.${kind}\\.ya?ml$`, "i").test(value)) {
    return invalidPath(`${kind}_path must end with .${kind}.yaml`);
  }
  return undefined;
}

/** Skills passed to `start_run` live in the run directory, so a saved pipeline cannot find them. */
function runSkillWarnings(meta: RunMeta): string[] {
  const names = (parseRunManifest(meta.run_manifest)?.skills ?? [])
    .filter((skill) => skill.origin === "run")
    .map((skill) => skill.name);
  if (names.length === 0) return [];
  return [
    `This run was started with its own skills (${names.join(", ")}). They were not saved: install them before running the saved pipeline.`,
  ];
}

export async function saveRunCatalog(
  store: RunStore,
  owner: OwnerScope,
  runId: string,
  body: SaveRunCatalogInput,
  options: { bootCwd: string; catalogDefinitions?: CatalogDefinitionService },
): Promise<SaveRunCatalogResult> {
  const meta = await store.readRunMeta(owner, runId);
  if (!runSaveToCatalogAvailable(meta)) {
    return {
      ok: false,
      status: 409,
      error: "Only runs started with an inline pipeline can be saved to the catalog",
      code: "run_save_catalog_not_inline",
    };
  }

  const defaults = defaultSavePaths(meta);
  let pipelinePath = body.pipeline_path?.trim() || defaults.pipeline_path;
  let taskPath = body.task_path?.trim() || defaults.task_path;
  const badPath = checkPath(pipelinePath, "pipeline") ?? checkPath(taskPath, "task");
  if (badPath) return badPath;

  const taskYaml = await store.readTaskYaml(owner, runId);
  if (taskYaml.trim() === "") {
    return { ok: false, status: 409, error: "Run has no stored task body", code: "run_task_missing" };
  }

  const undo: Array<() => Promise<void>> = [];
  const rollback = async () => {
    for (const remove of undo.reverse()) await remove().catch(() => undefined);
  };

  try {
    const { roots, wireRoot } = await resolveWritableCatalogRoot(
      { store, owner, bootCwd: options.bootCwd },
      body.project_root ?? meta.project_root,
    );
    if (wireRoot.available === false) {
      return {
        ok: false,
        status: 409,
        error: wireRoot.unavailable_reason ?? "The catalog root is not available",
        code: "catalog_root_unavailable",
      };
    }
    const projectRoot = wireRoot.project_root;

    // A Host that picks file names picks the folders too, and a taken name is reported as a name.
    const picks = hostPlacesFiles(store);
    const names = [
      { kind: "Pipeline", id: meta.pipeline_id, given: body.pipeline_path },
      { kind: "Task", id: meta.task_id ?? meta.pipeline_id, given: body.task_path },
    ] as const;
    if (picks) {
      if (!body.pipeline_path?.trim()) {
        pipelinePath = `${await kindDirectory(wireRoot.path, "pipelines", "pipelines")}/${names[0].id}.pipeline.yaml`;
      }
      if (!body.task_path?.trim()) taskPath = `${await kindDirectory(wireRoot.path, "tasks", "tasks")}/${names[1].id}.task.yaml`;
    }

    const write = async (): Promise<SaveRunCatalogResult> => {
      const files = [
        { inputPath: pipelinePath, content: inlinePipelineYaml(meta.inline_pipeline!) },
        { inputPath: taskPath, content: taskYaml.endsWith("\n") ? taskYaml : `${taskYaml}\n` },
      ];
      if (picks) {
        const scanned = await scanPaths(wireRoot.path);
        for (const [index, listed] of [scanned?.pipelinePaths, scanned?.taskPaths].entries()) {
          const name = names[index]!;
          if (!name.given?.trim() && listed && (await findCatalogPathById(listed, name.id))) {
            return { ok: false, status: 409, error: nameInUse(name.kind, name.id), code: "catalog_file_exists" };
          }
        }
      }
      for (const file of files) resolveCatalogRelativePath({ inputPath: file.inputPath, projectRoot, roots });

      const written: string[] = [];
      for (const file of files) {
        const result = await writeCatalogFile({
          ...file,
          projectRoot,
          roots,
          create: true,
          onCreated: (remove) => undo.push(remove),
        });
        if (!result.ok) {
          await rollback();
          const name = names[written.length]!;
          if (picks && !name.given?.trim() && result.code === "catalog_file_exists") {
            return { ok: false, status: 409, error: nameInUse(name.kind, name.id), code: result.code };
          }
          return {
            ok: false,
            status: catalogFileErrorStatus(result.code),
            error: `${file.inputPath}: ${result.error}`,
            code: result.code,
            ...(result.findings !== undefined ? { findings: result.findings } : {}),
          };
        }
        written.push(result.path);
      }

      const warnings = runSkillWarnings(meta);
      for (const [index, key] of (["pipelines", "tasks"] as const).entries()) {
        const scan = await ensureCatalogScanRoot(wireRoot.path, path.posix.dirname(written[index]!), [key]);
        if (scan.warning) warnings.push(scan.warning.message);
      }

      return {
        ok: true,
        project_root: projectRoot,
        pipeline_path: written[0]!,
        task_path: written[1]!,
        pipeline: { path: written[0]! },
        task: { path: written[1]! },
        warnings,
      };
    };
    // In store mode the store is the source, so the new files have to reach it too.
    return options.catalogDefinitions
      ? await options.catalogDefinitions.write(owner, wireRoot.path, write)
      : await write();
  } catch (err) {
    await rollback();
    if (err instanceof CatalogPathError) {
      return { ok: false, status: err.code === "catalog_root_read_only" ? 403 : 400, ...catalogPathErrorBody(err) };
    }
    // A filesystem error names Host paths; the response does not.
    return {
      ok: false,
      status: 409,
      error: "Could not write the catalog files; nothing was saved",
      code: "run_save_catalog_write_failed",
    };
  }
}
