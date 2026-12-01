import { parse as parseYaml } from "yaml";
import type { CatalogPath, CatalogSource } from "./catalogSource.js";

export async function yamlObjectFromSource(
  source: CatalogSource,
  catalog: CatalogPath,
): Promise<Record<string, unknown>> {
  return parseYaml(await source.readText(catalog)) as Record<string, unknown>;
}
