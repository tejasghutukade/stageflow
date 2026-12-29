import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { catalogPath, type CatalogPath } from "../config/catalogSource.js";

const SKIPPED_DIRECTORIES = new Set(["node_modules", ".git", "agents", "functions"]);

export type CatalogDefinitionKinds = {
  pipelines: boolean;
  tasks: boolean;
};

export function isTaskCatalogFile(catalog: string): boolean {
  const base = catalog.split("/").pop() ?? catalog;
  return base.endsWith(".task.yaml") || base.endsWith(".task.yml");
}

export function isYamlCatalogFile(catalog: string): boolean {
  return catalog.endsWith(".yaml") || catalog.endsWith(".yml");
}

export function isManagedCatalogFile(catalog: string, kinds: CatalogDefinitionKinds): boolean {
  if (catalog === "stageflow.yaml" || catalog === "stageflow.yml") return kinds.pipelines || kinds.tasks;
  if (!isYamlCatalogFile(catalog)) return false;
  if (isTaskCatalogFile(catalog)) return kinds.tasks;
  return kinds.pipelines;
}

export async function walkCatalogYamlFiles(projectRoot: string): Promise<CatalogPath[]> {
  const found: CatalogPath[] = [];
  const walk = async (absDir: string, relDir: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(absDir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (SKIPPED_DIRECTORIES.has(entry.name)) continue;
        const nextRel = relDir === "" ? entry.name : `${relDir}/${entry.name}`;
        await walk(path.join(absDir, entry.name), nextRel);
        continue;
      }
      if (!entry.isFile()) continue;
      const rel = relDir === "" ? entry.name : `${relDir}/${entry.name}`;
      if (!isYamlCatalogFile(rel) && rel !== "stageflow.yaml" && rel !== "stageflow.yml") continue;
      found.push(catalogPath(rel.split(path.sep).join("/")));
    }
  };
  await walk(projectRoot, "");
  return found.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

export async function readProjectCatalogFile(projectRoot: string, catalog: CatalogPath): Promise<string | undefined> {
  try {
    return await readFile(path.join(projectRoot, ...catalog.split("/")), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export async function writeProjectCatalogFile(projectRoot: string, catalog: CatalogPath, text: string): Promise<void> {
  const abs = path.join(projectRoot, ...catalog.split("/"));
  await mkdir(path.dirname(abs), { recursive: true });
  await writeFile(abs, text, "utf8");
}

export async function removeProjectCatalogFile(projectRoot: string, catalog: CatalogPath): Promise<void> {
  await rm(path.join(projectRoot, ...catalog.split("/")), { force: true });
}
