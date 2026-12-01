import { sha256Hex } from "../util/canonicalJson.js";
import type { CatalogPath, CatalogSource } from "../config/catalogSource.js";

export type RecordedRead = { path: CatalogPath; text: string; sha256: string };

export type RecordingCatalogSource = CatalogSource & {
  /** Every successfully read file, one entry per path, sorted by path. */
  recorded(): RecordedRead[];
};

export function createRecordingCatalogSource(inner: CatalogSource): RecordingCatalogSource {
  const reads = new Map<CatalogPath, RecordedRead>();
  return {
    async readText(path) {
      const text = await inner.readText(path);
      reads.set(path, { path, text, sha256: sha256Hex(text) });
      return text;
    },
    exists: (path) => inner.exists(path),
    list: (dir) => inner.list(dir),
    recorded() {
      return [...reads.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    },
  };
}
