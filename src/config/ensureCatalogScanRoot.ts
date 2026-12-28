import { readFile } from "node:fs/promises";
import { Effect } from "effect";
import { toUntypedFailure } from "../effect/errorTag.js";
import { KeyedMutex } from "../effect/keyedMutex.js";
import { runEffect } from "../effect/runEffect.js";
import { isMap, isSeq, parseDocument } from "yaml";
import { writeFileAtomic } from "./atomicWrite.js";
import { manifestPathForProject } from "./loadStageflowManifest.js";
import type { CatalogRootKind } from "./resolveCatalogRoots.js";
import type { ValidationFinding } from "./validateCatalog.js";

/** Directory scanned for workshop-authored pipelines and tasks. */
export const WORKSHOP_PACKAGE_ROOT = "workshop";

/** Directory the Guide always uses for pipeline packages and their stage files. */
export const GUIDE_PIPELINES_ROOT = "pipelines";

export const DEFAULT_TRIGGER_SAVE_DIRECTORY = "triggers";

const manifestLocks = new KeyedMutex();

export function resetManifestLocksForTests(): void {
  manifestLocks.clear();
}

export function normalizeCatalogDir(directory: string): string {
  return directory.replace(/\\/g, "/").replace(/^\.\/+/, "").replace(/\/+$/, "");
}

/** Untitled workshop saves land here so Run can see them without a new catalog edit. */
export function defaultWorkshopPackageDirectory(
  pipelineId: string | undefined,
  catalogRootKind?: CatalogRootKind,
): string {
  const slug = (pipelineId ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  const id = slug || "untitled";
  if (catalogRootKind === "workspace") {
    return id;
  }
  return `${WORKSHOP_PACKAGE_ROOT}/${id}`;
}

/**
 * Catalog root that covers this package directory.
 * Packages under `workshop/` share one root. Any other folder is listed itself
 * so a named save still shows up without scanning a whole parent tree.
 */
export function catalogScanRootForDirectory(directory: string): string {
  const normalized = normalizeCatalogDir(directory);
  if (
    normalized === WORKSHOP_PACKAGE_ROOT ||
    normalized.startsWith(`${WORKSHOP_PACKAGE_ROOT}/`)
  ) {
    return WORKSHOP_PACKAGE_ROOT;
  }
  if (
    normalized === GUIDE_PIPELINES_ROOT ||
    normalized.startsWith(`${GUIDE_PIPELINES_ROOT}/`)
  ) {
    return GUIDE_PIPELINES_ROOT;
  }
  return normalized;
}

function isCovered(entries: readonly string[], root: string): boolean {
  return entries.some((entry) => {
    const normalized = normalizeCatalogDir(entry);
    return root === normalized || root.startsWith(`${normalized}/`);
  });
}

export function triggerDirectoryRejected(
  relDir: string,
  triggerRoots: readonly string[] | undefined,
): string | null {
  const normalized = normalizeCatalogDir(relDir);
  if (normalized !== "" && normalized !== ".") return null;
  const roots = triggerRoots ?? [];
  if (isCovered(roots, ".")) return null;
  return 'directory cannot be the project root (.); choose a subfolder such as "triggers"';
}

export type CatalogScanKey = "pipelines" | "tasks" | "evals" | "datasets" | "triggers";

export type EnsureCatalogScanRootResult = {
  changed: boolean;
  warning?: ValidationFinding;
  /** True only when a manifest update was attempted and `writeFileAtomic` failed. */
  manifestWriteFailed?: boolean;
};

function implicitDefaultEntries(key: CatalogScanKey): string[] {
  if (key === "evals") return ["evals"];
  if (key === "datasets") return ["datasets"];
  return [];
}

function entriesFromSeq(seq: { toJSON: () => unknown }): string[] {
  const values = seq.toJSON();
  return Array.isArray(values)
    ? values.filter((item): item is string => typeof item === "string")
    : [];
}

function initialEntriesForKey(key: CatalogScanKey, root: string): string[] {
  const entries = [...implicitDefaultEntries(key)];
  if (!isCovered(entries, root) && !entries.includes(root)) {
    entries.push(root);
  }
  return entries;
}

function scanEntryRoot(keys: readonly CatalogScanKey[], directory: string): string | null {
  const normalized = normalizeCatalogDir(directory);
  if (!normalized || normalized.split("/").includes("..")) return null;
  const mapsLikePipeline =
    keys.length > 0 && keys.every((key) => key === "pipelines" || key === "tasks");
  return mapsLikePipeline ? catalogScanRootForDirectory(directory) : normalized;
}

function warningForKey(key: CatalogScanKey, directory: string): ValidationFinding {
  const rel = normalizeCatalogDir(directory);
  if (key === "triggers") {
    return {
      severity: "warning",
      code: "trigger.outside_trigger_root",
      path: rel,
      message: `Could not add ${rel || "."} to catalog.triggers in stageflow.yaml, so it may not be listed or fired. Add its folder to catalog.triggers.`,
      category: "catalog",
    };
  }
  if (key === "evals") {
    return {
      severity: "warning",
      code: "eval.outside_eval_root",
      path: rel,
      message: `Could not add ${rel} to catalog.evals in stageflow.yaml, so it may not be listed. Add its folder to catalog.evals.`,
      category: "catalog",
    };
  }
  if (key === "datasets") {
    return {
      severity: "warning",
      code: "dataset.outside_dataset_root",
      path: rel,
      message: `Could not add ${rel} to catalog.datasets in stageflow.yaml, so it may not be listed. Add its folder to catalog.datasets.`,
      category: "catalog",
    };
  }
  if (key === "pipelines") {
    return {
      severity: "warning",
      code: "pipeline.outside_pipeline_root",
      path: rel,
      message: `Could not add ${rel} to catalog.pipelines in stageflow.yaml, so it may not be listed. Add its folder to catalog.pipelines.`,
      category: "catalog",
    };
  }
  return {
    severity: "warning",
    code: "task.outside_task_root",
    path: rel,
    message: `Could not add ${rel} to catalog.tasks in stageflow.yaml, so it may not be listed. Add its folder to catalog.tasks.`,
    category: "catalog",
  };
}

function warningForKeys(keys: readonly CatalogScanKey[], directory: string): ValidationFinding {
  const key =
    keys.includes("triggers")
      ? "triggers"
      : keys.includes("evals")
        ? "evals"
        : keys.includes("datasets")
          ? "datasets"
          : keys.includes("pipelines")
            ? "pipelines"
            : "tasks";
  return warningForKey(key, directory);
}

function fsCode(error: unknown): string | undefined {
  if (error !== null && typeof error === "object" && "code" in error && typeof error.code === "string") {
    return error.code;
  }
  return undefined;
}

async function ensureCatalogScanRootWork(
  projectRoot: string,
  directory: string,
  keys: readonly CatalogScanKey[],
): Promise<EnsureCatalogScanRootResult> {
  const root = scanEntryRoot(keys, directory);
  if (!root) return { changed: false };

  const manifestPath = manifestPathForProject(projectRoot);
  let text: string;
  try {
    text = await readFile(manifestPath, "utf8");
  } catch (err) {
    if (fsCode(err) === "ENOENT") {
      if (keys.every((key) => isCovered(implicitDefaultEntries(key), root))) {
        return { changed: false };
      }
      const pipelineTaskOnly = keys.every((key) => key === "pipelines" || key === "tasks");
      if (pipelineTaskOnly) {
        return { changed: false };
      }
      if (keys.length === 1 && keys[0] === "triggers") {
        return {
          changed: false,
          warning: {
            severity: "warning",
            code: "trigger.outside_trigger_root",
            path: normalizeCatalogDir(directory),
            message: `No stageflow.yaml found. Add catalog.triggers (for example "${root}") so this trigger can be listed and fired.`,
            category: "catalog",
          },
        };
      }
      return { changed: false, warning: warningForKeys(keys, directory) };
    }
    return { changed: false, warning: warningForKeys(keys, directory) };
  }

  const doc = parseDocument(text);
  let changed = false;
  for (const key of keys) {
    if (!isMap(doc.get("catalog"))) {
      doc.set("catalog", doc.createNode({}));
    }
    let seq = doc.getIn(["catalog", key]);
    if (!isSeq(seq)) {
      if (isCovered(implicitDefaultEntries(key), root)) continue;
      doc.setIn(["catalog", key], doc.createNode(initialEntriesForKey(key, root)));
      changed = true;
      continue;
    }
    const entries = entriesFromSeq(seq);
    if (isCovered(entries, root)) continue;
    seq.add(root);
    changed = true;
  }
  if (!changed) return { changed: false };
  const next = String(doc);
  try {
    await writeFileAtomic(
      manifestPath,
      next.endsWith("\n") ? next : `${next}\n`,
    );
  } catch {
    return {
      changed: false,
      warning: warningForKeys(keys, directory),
      manifestWriteFailed: true,
    };
  }
  return { changed: true };
}

export function withManifestFileLock<T>(manifestPath: string, fn: () => Promise<T>): Promise<T> {
  return runEffect(
    manifestLocks.withLock(
      manifestPath,
      Effect.tryPromise({
        try: fn,
        catch: (cause) => toUntypedFailure(cause),
      }),
    ),
  );
}

/**
 * Make sure `stageflow.yaml` scans `directory` for the given catalog kinds.
 * Pipeline/task saves map workshop and pipelines subtrees to shared roots; other kinds use the exact folder.
 */
export async function ensureCatalogScanRoot(
  projectRoot: string,
  directory: string,
  keys: readonly CatalogScanKey[] = ["pipelines", "tasks"],
): Promise<EnsureCatalogScanRootResult> {
  const manifestPath = manifestPathForProject(projectRoot);
  return withManifestFileLock(manifestPath, () => ensureCatalogScanRootWork(projectRoot, directory, keys));
}