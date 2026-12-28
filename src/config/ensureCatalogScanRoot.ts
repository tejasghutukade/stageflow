import { readFile, writeFile } from "node:fs/promises";
import { isMap, isSeq, parseDocument } from "yaml";
import { manifestPathForProject } from "./loadStageflowManifest.js";
import type { CatalogRootKind } from "./resolveCatalogRoots.js";

/** Directory scanned for workshop-authored pipelines and tasks. */
export const WORKSHOP_PACKAGE_ROOT = "workshop";

/** Directory the Guide always uses for pipeline packages and their stage files. */
export const GUIDE_PIPELINES_ROOT = "pipelines";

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

/**
 * Make sure `stageflow.yaml` scans `directory` for both pipelines and tasks.
 * Returns true when the manifest changed. Missing or unreadable manifests are left alone.
 */
export type CatalogScanKey = "pipelines" | "tasks" | "evals" | "datasets" | "triggers";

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

export async function ensureCatalogScanRoot(
  projectRoot: string,
  directory: string,
  keys: readonly CatalogScanKey[] = ["pipelines", "tasks"],
): Promise<boolean> {
  const root = catalogScanRootForDirectory(directory);
  if (!root || root.split("/").includes("..")) return false;

  const manifestPath = manifestPathForProject(projectRoot);
  let text: string;
  try {
    text = await readFile(manifestPath, "utf8");
  } catch {
    return false;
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
  if (!changed) return false;
  const next = String(doc);
  await writeFile(
    manifestPath,
    next.endsWith("\n") ? next : `${next}\n`,
    "utf8",
  );
  return true;
}
