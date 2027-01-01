import { isConfinedOwner } from "../owner/context.js";
import type { ModelCatalog } from "../models/catalog.js";
import type { Drafts } from "../drafts/drafts.js";
import { workshopAwait } from "./workshopEffect.js";

/**
 * The Settings Workshop model of an owner other than the Host owner. The Host owner's is the Host-wide setting in
 * `settings.json`, which this never reads or writes.
 */
export async function readOwnerWorkshopPreference(drafts: Drafts): Promise<string | undefined> {
  if (!isConfinedOwner(drafts.owner)) return undefined;
  const saved = await drafts.store.get(drafts.owner, "preference", "workshop");
  return typeof saved?.workshopModel === "string" ? saved.workshopModel : undefined;
}

export async function writeOwnerWorkshopPreference(drafts: Drafts, workshopModel: string): Promise<void> {
  await drafts.store.put(drafts.owner, "preference", "workshop", { workshopModel });
}

/** `readWorkshopOpenModel` for `drafts.owner`: stageflow.yaml `model`, then their own Workshop model, then the Host's. */
export function readOwnerWorkshopModel(
  catalog: Pick<ModelCatalog, "defaultModel">,
  drafts: Drafts,
): Promise<string> {
  return workshopAwait(async () => catalog.defaultModel(await readOwnerWorkshopPreference(drafts)));
}
