import { access, readFile, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import { Effect } from "effect";
import { runEffect } from "../effect/runEffect.js";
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

function catalogFail(catalog: CatalogPath, err: unknown): CatalogSourceError {
  if (err instanceof CatalogSourceError) return err;
  if (isMissing(err)) return new CatalogSourceError("CATALOG_NOT_FOUND", catalog, { cause: err });
  return new CatalogSourceError("CATALOG_READ_FAILED", catalog, { cause: err });
}

function catalogAttempt<A>(
  catalog: CatalogPath,
  run: () => Promise<A>,
): Effect.Effect<A, CatalogSourceError> {
  return Effect.tryPromise({
    try: run,
    catch: (cause) => catalogFail(catalog, cause),
  });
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

  const guardEffect = (catalog: CatalogPath, abs: string): Effect.Effect<void, CatalogSourceError> =>
    catalogAttempt(catalog, async () => {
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
    });

  const readTextEffect = (catalog: CatalogPath): Effect.Effect<string, CatalogSourceError> =>
    Effect.gen(function* () {
      const abs = absolute(catalog);
      yield* guardEffect(catalog, abs);
      return yield* catalogAttempt(catalog, () => readFile(abs, "utf8"));
    });

  const existsEffect = (catalog: CatalogPath): Effect.Effect<boolean, CatalogSourceError> =>
    Effect.gen(function* () {
      const abs = absolute(catalog);
      yield* guardEffect(catalog, abs);
      return yield* catalogAttempt(catalog, async () => {
        try {
          await access(abs);
          return true;
        } catch (err) {
          if (isMissing(err)) return false;
          throw err;
        }
      });
    });

  const listEffect = (dir: CatalogPath): Effect.Effect<CatalogEntry[], CatalogSourceError> =>
    Effect.gen(function* () {
      const abs = absolute(dir);
      yield* guardEffect(dir, abs);
      const dirents = yield* catalogAttempt(dir, () => readdir(abs, { withFileTypes: true }));
      const entries: CatalogEntry[] = dirents.map((dirent) => ({
        name: dirent.name,
        kind: dirent.isDirectory() ? "dir" : "file",
      }));
      return entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    });

  return {
    readText(catalog) {
      return runEffect(readTextEffect(catalog));
    },
    exists(catalog) {
      return runEffect(existsEffect(catalog));
    },
    list(dir) {
      return runEffect(listEffect(dir));
    },
  };
}