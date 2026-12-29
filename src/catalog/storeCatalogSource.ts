import {
  CatalogSourceError,
  type CatalogEntry,
  type CatalogPath,
  type CatalogSource,
} from "../config/catalogSource.js";
import type { OwnerScope } from "../owner/ownerScope.js";
import type { CatalogDefinitionStore } from "./definitionStore.js";

/** A `CatalogSource` that reads one owner's project files from a `CatalogDefinitionStore`. */
export function createStoreCatalogSource(
  store: CatalogDefinitionStore,
  owner: OwnerScope,
  projectKey: string,
): CatalogSource {
  const files = async (): Promise<CatalogPath[]> => store.listFiles(owner, projectKey);

  const directories = (paths: CatalogPath[]): Set<string> => {
    const dirs = new Set<string>(["."]);
    for (const file of paths) {
      const segments = file.split("/");
      for (let end = 1; end < segments.length; end += 1) {
        dirs.add(segments.slice(0, end).join("/"));
      }
    }
    return dirs;
  };

  return {
    async readText(path: CatalogPath) {
      const text = await store.getFile(owner, projectKey, path);
      if (text === undefined) throw new CatalogSourceError("CATALOG_NOT_FOUND", path);
      return text;
    },
    async exists(path: CatalogPath) {
      if ((await store.getFile(owner, projectKey, path)) !== undefined) return true;
      return directories(await files()).has(path);
    },
    async list(dir: CatalogPath) {
      const paths = await files();
      const dirs = directories(paths);
      if (!dirs.has(dir)) throw new CatalogSourceError("CATALOG_NOT_FOUND", dir);
      const prefix = dir === "." ? "" : `${dir}/`;
      const children = new Map<string, CatalogEntry>();
      const consider = (full: string, kind: "file" | "dir") => {
        if (full === "." || full === dir) return;
        if (dir !== "." && !full.startsWith(prefix)) return;
        const rest = dir === "." ? full : full.slice(prefix.length);
        if (rest === "") return;
        const slash = rest.indexOf("/");
        if (slash === -1) children.set(rest, { name: rest, kind });
        else children.set(rest.slice(0, slash), { name: rest.slice(0, slash), kind: "dir" });
      };
      for (const file of paths) consider(file, "file");
      for (const nested of dirs) consider(nested, "dir");
      return [...children.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    },
  };
}
