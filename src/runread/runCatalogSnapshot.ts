import { stringify as stringifyYaml } from "yaml";
import { catalogPath, CatalogSourceError, type CatalogPath } from "../config/catalogSource.js";
import { createFileCatalogSource } from "../config/fileCatalogSource.js";
import { findCatalogRoot, resolveCatalogRoots, type CatalogRoot } from "../config/resolveCatalogRoots.js";
import type { OwnerScope } from "../owner/ownerScope.js";
import type { RevisionSources } from "../catalog/revision.js";
import {
  readPinnedRevision,
  RunRevisionMissingError,
} from "../runtime/runRevision.js";
import type { RunMeta, RunStore } from "../runstore/port.js";
import { sha256Hex } from "../util/canonicalJson.js";
import type { InlinePipelineDefinition } from "../types/pipeline.js";

/** The revision entry an inline pipeline body is stored under. Not a project file. */
const INLINE_REVISION_ENTRY = "_inline.pipeline.yaml" as CatalogPath;

/** `unchecked`: the run's project root is not one of this owner's catalog roots, or the file cannot be read. */
export type RunCatalogFileDiskStatus = "unchanged" | "modified" | "missing" | "unchecked";

export type RunCatalogSnapshotFile = {
  path: CatalogPath;
  content: string;
  sha256: string;
  disk_status: RunCatalogFileDiskStatus;
};

export type RunCatalogSavePaths = { pipeline_path: string; task_path: string };

export type RunCatalogSnapshot =
  | {
      ok: true;
      run_id: string;
      kind: "revision" | "inline";
      catalog_revision: string | null;
      entry: CatalogPath | null;
      files: RunCatalogSnapshotFile[];
      save_available: boolean;
      default_save_paths?: RunCatalogSavePaths;
    }
  | { ok: false; status: 404 | 409; error: string; code: string };

export function inlinePipelineYaml(inline: InlinePipelineDefinition): string {
  const text = stringifyYaml(inline, { indent: 2, lineWidth: 0 });
  return text.endsWith("\n") ? text : `${text}\n`;
}

export function defaultSavePaths(meta: RunMeta): RunCatalogSavePaths {
  return {
    pipeline_path: `pipelines/${meta.pipeline_id}.pipeline.yaml`,
    task_path: `tasks/${meta.task_id ?? meta.pipeline_id}.task.yaml`,
  };
}

export function runSaveToCatalogAvailable(meta: RunMeta): boolean {
  return meta.inline_pipeline !== undefined && !meta.pipeline_path?.trim();
}

async function diskStatusForFile(
  snapshotSha: string,
  filePath: string,
  root: CatalogRoot | undefined,
): Promise<RunCatalogFileDiskStatus> {
  if (root === undefined) return "unchecked";
  try {
    const content = await createFileCatalogSource(root.path).readText(catalogPath(filePath));
    return sha256Hex(content) === snapshotSha ? "unchanged" : "modified";
  } catch (err) {
    if (!(err instanceof CatalogSourceError)) throw err;
    return err.code === "CATALOG_NOT_FOUND" ? "missing" : "unchecked";
  }
}

export async function readRunCatalogSnapshot(
  store: RunStore,
  owner: OwnerScope,
  runId: string,
  options: { bootCwd: string },
): Promise<RunCatalogSnapshot> {
  const meta = await store.readRunMeta(owner, runId);
  const unavailable = {
    ok: false,
    status: 404,
    error: `Run ${runId} has no stored catalog snapshot`,
    code: "run_catalog_snapshot_unavailable",
  } as const;

  let entry: CatalogPath | null = null;
  let sources: RevisionSources = {};
  if (meta.catalog_revision) {
    try {
      const pinned = await readPinnedRevision(store, meta);
      if (!pinned) return unavailable;
      entry = pinned.revision.key.entry;
      sources = { ...pinned.sources };
    } catch (err) {
      if (err instanceof RunRevisionMissingError) {
        return { ok: false, status: 409, error: err.message, code: err.code };
      }
      throw err;
    }
  }

  const inline = meta.inline_pipeline;
  if (inline) {
    // An inline run's revision (when it has one) stores the body under a name that is no project file.
    delete sources[INLINE_REVISION_ENTRY];
    entry = defaultSavePaths(meta).pipeline_path as CatalogPath;
    sources[entry] = inlinePipelineYaml(inline);
  } else if (!meta.catalog_revision) {
    return unavailable;
  }

  const roots = await resolveCatalogRoots({ store, owner, bootCwd: options.bootCwd });
  const root = meta.project_root ? findCatalogRoot(roots, meta.project_root) : undefined;

  const files: RunCatalogSnapshotFile[] = [];
  for (const filePath of (Object.keys(sources) as CatalogPath[]).sort((a, b) => a.localeCompare(b))) {
    const content = sources[filePath] ?? "";
    const sha256 = sha256Hex(content);
    files.push({ path: filePath, content, sha256, disk_status: await diskStatusForFile(sha256, filePath, root) });
  }

  const saveAvailable = runSaveToCatalogAvailable(meta);
  return {
    ok: true,
    run_id: runId,
    kind: inline ? "inline" : "revision",
    catalog_revision: meta.catalog_revision ?? null,
    entry,
    files,
    save_available: saveAvailable,
    ...(saveAvailable ? { default_save_paths: defaultSavePaths(meta) } : {}),
  };
}
