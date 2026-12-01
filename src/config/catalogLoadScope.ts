import path from "node:path";
import {
  CATALOG_ROOT,
  CatalogSourceError,
  RELATIVE_PATH_DISPLAY,
  catalogPath,
  resolveCatalogPath,
  type CatalogPath,
  type CatalogPathDisplay,
  type CatalogSource,
} from "./catalogSource.js";
import { createFileCatalogSource, isInsideRoot } from "./fileCatalogSource.js";

/** What the source-based loaders need besides the source itself. */
export type CatalogLoadScope = {
  source: CatalogSource;
  /** Where the project folder (functions/, stageflow.yaml) sits in the source. */
  projectDir: CatalogPath;
  display: CatalogPathDisplay;
};

export function sourceLoadScope(
  source: CatalogSource,
  options: { projectDir?: CatalogPath; display?: CatalogPathDisplay } = {},
): CatalogLoadScope {
  return {
    source,
    projectDir: options.projectDir ?? CATALOG_ROOT,
    display: options.display ?? RELATIVE_PATH_DISPLAY,
  };
}

export function resolveScopedReference(
  scope: CatalogLoadScope,
  fromFile: CatalogPath,
  reference: string,
): CatalogPath {
  if (path.isAbsolute(reference)) return scope.display.toCatalog(reference);
  return resolveCatalogPath(fromFile, reference);
}

function toPosix(relative: string): string {
  return relative.split(path.sep).join("/");
}

/**
 * Scope for the path-based loaders. The source is rooted at the project; a pipeline that sits
 * outside it keeps loading as before, so the source is rooted at the filesystem root then.
 */
export function fileLoadScope(
  projectRoot: string,
  anchorFile: string,
): { scope: CatalogLoadScope; anchor: CatalogPath } {
  const absRoot = path.resolve(projectRoot);
  const absAnchor = path.normalize(path.resolve(anchorFile));
  const sourceRoot = isInsideRoot(absRoot, absAnchor) ? absRoot : path.parse(absAnchor).root;
  const display: CatalogPathDisplay = {
    toDisplay: (p) => (p === "." ? sourceRoot : path.join(sourceRoot, ...p.split("/"))),
    toCatalog: (shown) => {
      const relative = toPosix(path.relative(sourceRoot, path.resolve(sourceRoot, shown)));
      if (relative === "") return CATALOG_ROOT;
      if (relative === ".." || relative.startsWith("../")) throw new CatalogSourceError("CATALOG_PATH_OUTSIDE_ROOT", shown);
      return catalogPath(relative);
    },
  };
  const projectRelative = toPosix(path.relative(sourceRoot, absRoot));
  const scope: CatalogLoadScope = {
    source: createFileCatalogSource(sourceRoot),
    projectDir: projectRelative === "" ? CATALOG_ROOT : catalogPath(projectRelative),
    display,
  };
  return { scope, anchor: display.toCatalog(absAnchor) };
}

/** Scope rooted at a single file's folder, for loaders that read only that file. */
export function folderLoadScope(filePath: string): { scope: CatalogLoadScope; anchor: CatalogPath } {
  const absFile = path.normalize(path.resolve(filePath));
  return fileLoadScope(path.dirname(absFile), absFile);
}
