import { Context, Effect, Layer } from "effect";
import {
  CatalogSourceError,
  type CatalogEntry,
  type CatalogPath,
  type CatalogSource,
} from "./catalogSource.js";

export class CatalogSourceService extends Context.Service<
  CatalogSourceService,
  {
    readonly readText: (path: CatalogPath) => Effect.Effect<string, CatalogSourceError>;
    readonly exists: (path: CatalogPath) => Effect.Effect<boolean, CatalogSourceError>;
    readonly list: (dir: CatalogPath) => Effect.Effect<CatalogEntry[], CatalogSourceError>;
  }
>()("stageflow/CatalogSource") {}

function attempt<A>(path: CatalogPath, run: () => Promise<A>): Effect.Effect<A, CatalogSourceError> {
  return Effect.tryPromise({
    try: run,
    catch: (cause): CatalogSourceError =>
      cause instanceof CatalogSourceError
        ? cause
        : new CatalogSourceError("CATALOG_READ_FAILED", path, { cause }),
  });
}

export function catalogSourceFromInstance(source: CatalogSource) {
  return Layer.succeed(CatalogSourceService, {
    readText: (path) => attempt(path, () => source.readText(path)),
    exists: (path) => attempt(path, () => source.exists(path)),
    list: (dir) => attempt(dir, () => source.list(dir)),
  });
}
