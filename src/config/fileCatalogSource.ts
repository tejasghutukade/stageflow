import { access, readFile, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import {
  CatalogSourceError,
  type CatalogEntry,
  type CatalogPath,
  type CatalogSource,
} from "./catalogSource.js";

function isMissing(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

export function isInsideRoot(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

export function createFileCatalogSource(projectRoot: string): CatalogSource {
  const root = path.resolve(projectRoot);
  let realRoot: Promise<string> | undefined;

  const absolute = (catalog: CatalogPath): string =>
    catalog === "." ? root : path.join(root, ...catalog.split("/"));

  const guard = async (catalog: CatalogPath, abs: string): Promise<void> => {
    realRoot ??= realpath(root).catch(() => root);
    let real: string;
    try {
      real = await realpath(abs);
    } catch (err) {
      if (isMissing(err)) return;
      throw new CatalogSourceError("CATALOG_READ_FAILED", catalog, { cause: err });
    }
    if (!isInsideRoot(await realRoot, real)) {
      throw new CatalogSourceError("CATALOG_PATH_OUTSIDE_ROOT", catalog);
    }
  };

  const fail = (catalog: CatalogPath, err: unknown): never => {
    if (err instanceof CatalogSourceError) throw err;
    if (isMissing(err)) throw new CatalogSourceError("CATALOG_NOT_FOUND", catalog, { cause: err });
    throw new CatalogSourceError("CATALOG_READ_FAILED", catalog, { cause: err });
  };

  return {
    async readText(catalog) {
      const abs = absolute(catalog);
      try {
        await guard(catalog, abs);
        return await readFile(abs, "utf8");
      } catch (err) {
        return fail(catalog, err);
      }
    },
    async exists(catalog) {
      const abs = absolute(catalog);
      await guard(catalog, abs);
      try {
        await access(abs);
        return true;
      } catch (err) {
        if (isMissing(err)) return false;
        return fail(catalog, err);
      }
    },
    async list(dir) {
      const abs = absolute(dir);
      try {
        await guard(dir, abs);
        const dirents = await readdir(abs, { withFileTypes: true });
        const entries: CatalogEntry[] = dirents.map((dirent) => ({
          name: dirent.name,
          kind: dirent.isDirectory() ? "dir" : "file",
        }));
        return entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      } catch (err) {
        return fail(dir, err);
      }
    },
  };
}
