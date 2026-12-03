import { defineErrorTag } from "../effect/errorTag.js";
/** Project-relative POSIX path: no leading "/", no "..", no backslashes, no empty segments. "." is the root. */
export type CatalogPath = string & { readonly __catalogPath: true };

export type CatalogEntry = { name: string; kind: "file" | "dir" };

export interface CatalogSource {
  /** Throws CatalogSourceError("CATALOG_NOT_FOUND") when missing. UTF-8 text. */
  readText(path: CatalogPath): Promise<string>;
  exists(path: CatalogPath): Promise<boolean>;
  /** Direct children only, sorted by name. Throws CATALOG_NOT_FOUND for a missing dir. */
  list(dir: CatalogPath): Promise<CatalogEntry[]>;
}

export type CatalogSourceErrorCode =
  | "CATALOG_NOT_FOUND"
  | "CATALOG_PATH_INVALID"
  | "CATALOG_PATH_OUTSIDE_ROOT"
  | "CATALOG_READ_FAILED";

export class CatalogSourceError extends Error {
  declare readonly _tag: "CatalogSourceError";
  constructor(
    readonly code: CatalogSourceErrorCode,
    readonly path: CatalogPath | string,
    options?: { cause?: unknown },
  ) {
    super(code, options);
    this.name = "CatalogSourceError";
  }
}

defineErrorTag(CatalogSourceError, "CatalogSourceError");

export const CATALOG_ROOT = "." as CatalogPath;

export function catalogPath(raw: string): CatalogPath {
  if (
    raw === "" ||
    raw.startsWith("/") ||
    raw.includes("\\") ||
    raw.includes("\0")
  ) {
    throw new CatalogSourceError("CATALOG_PATH_INVALID", raw);
  }
  if (raw === ".") return CATALOG_ROOT;
  const segments = raw.split("/");
  for (const segment of segments) {
    if (segment === "" || segment === "." ) {
      throw new CatalogSourceError("CATALOG_PATH_INVALID", raw);
    }
  }
  const stack: string[] = [];
  for (const segment of segments) {
    if (segment === "..") {
      if (stack.length === 0) {
        throw new CatalogSourceError("CATALOG_PATH_INVALID", raw);
      }
      stack.pop();
    } else {
      stack.push(segment);
    }
  }
  return (stack.length === 0 ? "." : stack.join("/")) as CatalogPath;
}

function directoryOf(file: CatalogPath): string[] {
  if (file === ".") return [];
  const segments = file.split("/");
  segments.pop();
  return segments;
}

/** Resolves "./x" or "../x" against the directory of `fromFile`. */
export function resolveCatalogPath(fromFile: CatalogPath, relative: string): CatalogPath {
  if (relative === "" || relative.startsWith("/") || relative.includes("\\") || relative.includes("\0")) {
    throw new CatalogSourceError("CATALOG_PATH_INVALID", relative);
  }
  const stack = directoryOf(fromFile);
  for (const segment of relative.split("/")) {
    if (segment === "" ) throw new CatalogSourceError("CATALOG_PATH_INVALID", relative);
    if (segment === ".") continue;
    if (segment === "..") {
      if (stack.length === 0) {
        throw new CatalogSourceError("CATALOG_PATH_OUTSIDE_ROOT", relative);
      }
      stack.pop();
      continue;
    }
    stack.push(segment);
  }
  return (stack.length === 0 ? "." : stack.join("/")) as CatalogPath;
}

export function joinCatalogPath(dir: CatalogPath, name: string): CatalogPath {
  return catalogPath(dir === "." ? name : `${dir}/${name}`);
}

export function catalogDirname(file: CatalogPath): CatalogPath {
  const segments = directoryOf(file);
  return (segments.length === 0 ? "." : segments.join("/")) as CatalogPath;
}

export function catalogBasename(file: CatalogPath): string {
  return file.split("/").pop() ?? file;
}

/** How a catalog path is shown in messages and results, and how a shown path maps back. */
export type CatalogPathDisplay = {
  toDisplay(path: CatalogPath): string;
  toCatalog(display: string): CatalogPath;
};

export const RELATIVE_PATH_DISPLAY: CatalogPathDisplay = {
  toDisplay: (p) => p,
  toCatalog: (d) => catalogPath(d),
};

/** Message text for a failed read; matches the wording Node's fs gave before sources existed. */
export function catalogReadErrorMessage(err: unknown, display: string): string {
  if (err instanceof CatalogSourceError) {
    if (err.code === "CATALOG_NOT_FOUND") {
      return `ENOENT: no such file or directory, open '${display}'`;
    }
    if (err.code === "CATALOG_PATH_OUTSIDE_ROOT") {
      return `Path is outside the project folder: ${display}`;
    }
    if (err.code === "CATALOG_PATH_INVALID") {
      return `Invalid catalog path: ${display}`;
    }
    if (err.cause instanceof Error) return err.cause.message;
    return `Could not read ${display}`;
  }
  return err instanceof Error ? err.message : String(err);
}
