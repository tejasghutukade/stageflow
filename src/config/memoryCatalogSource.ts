import {
  CatalogSourceError,
  catalogPath,
  type CatalogEntry,
  type CatalogPath,
  type CatalogSource,
} from "./catalogSource.js";

export function createMemoryCatalogSource(files: Record<string, string>): CatalogSource {
  const texts = new Map<string, string>();
  const dirs = new Set<string>(["."]);
  for (const [key, text] of Object.entries(files)) {
    const normalized = catalogPath(key);
    texts.set(normalized, text);
    const segments = normalized.split("/");
    for (let end = 1; end < segments.length; end += 1) {
      dirs.add(segments.slice(0, end).join("/"));
    }
  }

  return {
    async readText(p: CatalogPath) {
      const text = texts.get(p);
      if (text === undefined) throw new CatalogSourceError("CATALOG_NOT_FOUND", p);
      return text;
    },
    async exists(p: CatalogPath) {
      return texts.has(p) || dirs.has(p);
    },
    async list(dir: CatalogPath) {
      if (!dirs.has(dir)) throw new CatalogSourceError("CATALOG_NOT_FOUND", dir);
      const prefix = dir === "." ? "" : `${dir}/`;
      const children = new Map<string, CatalogEntry>();
      for (const key of [...texts.keys(), ...dirs]) {
        if (key === "." || !key.startsWith(prefix)) continue;
        const rest = key.slice(prefix.length);
        if (rest === "") continue;
        const slash = rest.indexOf("/");
        if (slash === -1) {
          children.set(rest, { name: rest, kind: dirs.has(key) ? "dir" : "file" });
        } else {
          const name = rest.slice(0, slash);
          children.set(name, { name, kind: "dir" });
        }
      }
      return [...children.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    },
  };
}
