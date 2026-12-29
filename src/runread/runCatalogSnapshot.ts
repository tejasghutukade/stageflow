import { stringify as stringifyYaml } from "yaml";
import type { CatalogPath } from "../config/catalogSource.js";
import { readCatalogFile } from "../config/catalogFile.js";
import { CatalogPathError } from "../config/catalogRelativePath.js";
import { resolveCatalogRoots } from "../config/resolveCatalogRoots.js";
import type { OwnerScope } from "../owner/ownerScope.js";
import type { RevisionSources } from "../catalog/revision.js";
import {
  readPinnedRevision,
  RunRevisionMissingError,
} from "../runtime/runRevision.js";
import type { RunMeta, RunStore } from "../runstore/port.js";
import { sha256Hex } from "../util/canonicalJson.js";
import type { InlinePipelineDefinition } from "../types/pipeline.js";

export type RunCatalogFileDiskStatus = "unchanged" | "modified" | "missing";

export type RunCatalogSnapshotFile = {
  path: CatalogPath;
  content: string;
  sha256: string;
  disk_status: RunCatalogFileDiskStatus;
};

export type RunCatalogSnapshot =
  | {
      ok: true;
      run_id: string;
      kind: "revision" | "inline";
      catalog_revision: string | null;
      entry: CatalogPath | null;
      files: RunCatalogSnapshotFile[];
      save_available: boolean;
    }
  | { ok: false; status: 404 | 409; error: string; code: string };

function inlinePipelineYaml(inline: InlinePipelineDefinition): string {
  const text = stringifyYaml(inline, { indent: 2, lineWidth: 0 });
  return text.endsWith("\n") ? text : `${text}\n`;
}

function defaultInlineEntry(pipelineId: string): CatalogPath {
  return `pipelines/${pipelineId}.pipeline.yaml` as CatalogPath;
}

function sourcesFromInline(meta: RunMeta): { entry: CatalogPath; sources: RevisionSources } {
  const inline = meta.inline_pipeline;
  if (!inline) {
    throw new Error(`Run ${meta.run_id} has no stored pipeline snapshot`);
  }
  const entry = defaultInlineEntry(inline.id);
  const content = inlinePipelineYaml(inline);
  return { entry, sources: { [entry]: content } };
}

async function diskStatusForFile(
  snapshotSha: string,
  input: { inputPath: string; projectRoot?: string; roots: Awaited<ReturnType<typeof resolveCatalogRoots>> },
): Promise<RunCatalogFileDiskStatus> {
  try {
    const read = await readCatalogFile({
      inputPath: input.inputPath,
      projectRoot: input.projectRoot,
      roots: input.roots,
    });
    if (!read.ok) {
      if (read.code === "catalog_file_not_found") return "missing";
      return "missing";
    }
    const diskSha = sha256Hex(read.content);
    return diskSha === snapshotSha ? "unchanged" : "modified";
  } catch (err) {
    if (err instanceof CatalogPathError) return "missing";
    throw err;
  }
}

function sortPaths(paths: CatalogPath[]): CatalogPath[] {
  return [...paths].sort((a, b) => a.localeCompare(b));
}

export function runSaveToCatalogAvailable(meta: RunMeta): boolean {
  return meta.pipeline_path === undefined || meta.pipeline_path.trim() === "";
}

export async function readRunCatalogSnapshot(
  store: RunStore,
  owner: OwnerScope,
  runId: string,
  options: { bootCwd: string },
): Promise<RunCatalogSnapshot> {
  const meta = await store.readRunMeta(owner, runId);
  const roots = await resolveCatalogRoots({ store, bootCwd: options.bootCwd });
  const projectRoot = meta.project_root;

  let kind: "revision" | "inline";
  let catalogRevision: string | null = null;
  let entry: CatalogPath | null = null;
  let sources: RevisionSources;

  if (meta.catalog_revision) {
    try {
      const pinned = await readPinnedRevision(store, meta);
      if (!pinned) {
        return {
          ok: false,
          status: 404,
          error: `Run ${runId} has no stored catalog snapshot`,
          code: "run_catalog_snapshot_unavailable",
        };
      }
      kind = "revision";
      catalogRevision = meta.catalog_revision;
      entry = pinned.revision.key.entry;
      sources = pinned.sources;
    } catch (err) {
      if (err instanceof RunRevisionMissingError) {
        return { ok: false, status: 409, error: err.message, code: err.code };
      }
      throw err;
    }
  } else if (meta.inline_pipeline) {
    kind = "inline";
    catalogRevision = null;
    const inline = sourcesFromInline(meta);
    entry = inline.entry;
    sources = inline.sources;
  } else {
    return {
      ok: false,
      status: 404,
      error: `Run ${runId} has no stored catalog snapshot`,
      code: "run_catalog_snapshot_unavailable",
    };
  }

  const files: RunCatalogSnapshotFile[] = [];
  for (const path of sortPaths(Object.keys(sources) as CatalogPath[])) {
    const content = sources[path] ?? "";
    const sha256 = sha256Hex(content);
    const disk_status = await diskStatusForFile(sha256, {
      inputPath: path,
      projectRoot,
      roots,
    });
    files.push({ path, content, sha256, disk_status });
  }

  return {
    ok: true,
    run_id: runId,
    kind,
    catalog_revision: catalogRevision,
    entry,
    files,
    save_available: runSaveToCatalogAvailable(meta),
  };
}