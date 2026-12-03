import { Effect } from "effect";
import { parse as parseYaml } from "yaml";
import { runEffect } from "../effect/runEffect.js";
import type { CatalogPath, CatalogSource } from "./catalogSource.js";
import { CatalogSourceService, catalogSourceFromInstance } from "./catalogSourceEffect.js";

export async function yamlObjectFromSource(
  source: CatalogSource,
  catalog: CatalogPath,
): Promise<Record<string, unknown>> {
  const text = await runEffect(
    Effect.gen(function* () {
      const catalogSource = yield* CatalogSourceService;
      return yield* catalogSource.readText(catalog);
    }).pipe(Effect.provide(catalogSourceFromInstance(source))),
  );
  return parseYaml(text) as Record<string, unknown>;
}
