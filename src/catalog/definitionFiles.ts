import { lstat, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { writeFileAtomic } from "../config/atomicWrite.js";
import { catalogPath, CatalogSourceError, type CatalogPath } from "../config/catalogSource.js";

const SKIPPED_DIRECTORIES = new Set(["node_modules", ".git"]);
const UNREADABLE = new Set(["ENOENT", "ENOTDIR", "EACCES", "EPERM"]);
const OTHER_YAML_KINDS = /(^|\/)connections\.ya?ml$|\.(dataset|agent|function)\.ya?ml$/;

export type CatalogDefinitionKinds = {
  pipelines: boolean;
  tasks: boolean;
  triggers: boolean;
  /** Evals and their datasets. */
  evals: boolean;
};

export function isManifestCatalogFile(catalog: string): boolean {
  return catalog === "stageflow.yaml" || catalog === "stageflow.yml";
}

export function isTaskCatalogFile(catalog: string): boolean {
  return /\.task\.ya?ml$/.test(catalog);
}

export function isPipelineCatalogFile(catalog: string): boolean {
  return /\.pipeline\.ya?ml$/.test(catalog);
}

export function isTriggerCatalogFile(catalog: string): boolean {
  return /\.trigger\.ya?ml$/.test(catalog);
}

export function isEvalCatalogFile(catalog: string): boolean {
  return /\.eval\.ya?ml$/.test(catalog);
}

export function isDatasetCatalogFile(catalog: string): boolean {
  return /\.dataset\.(jsonl|json|csv)$/.test(catalog);
}

/** Whether a file the Host wrote, or already stores, is kept for these kinds. Connections, agents and functions never are. */
export function isManagedCatalogFile(catalog: string, kinds: CatalogDefinitionKinds): boolean {
  if (isManifestCatalogFile(catalog)) return kinds.pipelines || kinds.tasks || kinds.triggers || kinds.evals;
  if (isTriggerCatalogFile(catalog)) return kinds.triggers;
  if (isEvalCatalogFile(catalog) || isDatasetCatalogFile(catalog)) return kinds.evals;
  if (!/\.ya?ml$/.test(catalog) || OTHER_YAML_KINDS.test(catalog)) return false;
  if (isTaskCatalogFile(catalog)) return kinds.tasks;
  return kinds.pipelines;
}

/** Every regular YAML and dataset file under the root. Symbolic links are not followed. */
export async function walkCatalogFiles(projectRoot: string): Promise<CatalogPath[]> {
  const found: CatalogPath[] = [];
  const walk = async (absDir: string, relDir: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(absDir, { withFileTypes: true });
    } catch (error) {
      if (UNREADABLE.has((error as NodeJS.ErrnoException).code ?? "")) return;
      throw error;
    }
    for (const entry of entries) {
      const rel = relDir === "" ? entry.name : `${relDir}/${entry.name}`;
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRECTORIES.has(entry.name)) await walk(path.join(absDir, entry.name), rel);
      } else if (entry.isFile() && (/\.ya?ml$/.test(entry.name) || isDatasetCatalogFile(entry.name)) && !rel.includes("\\")) {
        found.push(catalogPath(rel));
      }
    }
  };
  await walk(projectRoot, "");
  return found.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * The absolute path of a catalog file, or `undefined` when the file or a directory above it (below the root)
 * is a symbolic link: nothing is read or written through one.
 */
async function unlinkedPath(projectRoot: string, catalog: CatalogPath): Promise<string | undefined> {
  const normalized = catalogPath(catalog);
  if (normalized === ".") throw new CatalogSourceError("CATALOG_PATH_INVALID", catalog);
  let current = projectRoot;
  for (const segment of normalized.split("/")) {
    current = path.join(current, segment);
    try {
      if ((await lstat(current)).isSymbolicLink()) return undefined;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return current;
}

export async function readProjectCatalogFile(projectRoot: string, catalog: CatalogPath): Promise<string | undefined> {
  const abs = await unlinkedPath(projectRoot, catalog);
  if (abs === undefined) return undefined;
  try {
    return await readFile(abs, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export async function writeProjectCatalogFile(projectRoot: string, catalog: CatalogPath, text: string): Promise<void> {
  const abs = await unlinkedPath(projectRoot, catalog);
  if (abs === undefined) throw new CatalogSourceError("CATALOG_PATH_OUTSIDE_ROOT", catalog);
  await writeFileAtomic(abs, text);
}

export type CatalogFileStamp = { stamp: string; size: number };

async function stampFile(abs: string): Promise<CatalogFileStamp | undefined> {
  try {
    const info = await lstat(abs, { bigint: true });
    return info.isFile() ? { stamp: `${info.ino}:${info.size}:${info.mtimeNs}`, size: Number(info.size) } : undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** A stamp that changes when the file does, without reading it. `undefined`: no regular file there, or one behind a symbolic link. */
export async function stampProjectCatalogFile(projectRoot: string, catalog: CatalogPath): Promise<CatalogFileStamp | undefined> {
  const abs = await unlinkedPath(projectRoot, catalog);
  return abs === undefined ? undefined : stampFile(abs);
}

/** Path to a change stamp for every catalog file under the root, to tell which files a write touched. */
export async function stampCatalogFiles(projectRoot: string): Promise<Map<CatalogPath, string>> {
  const stamps = new Map<CatalogPath, string>();
  for (const catalog of await walkCatalogFiles(projectRoot)) {
    const stamped = await stampFile(path.join(projectRoot, ...catalog.split("/")));
    if (stamped !== undefined) stamps.set(catalog, stamped.stamp);
  }
  return stamps;
}
