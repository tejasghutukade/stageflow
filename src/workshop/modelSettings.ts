import { LAST_RESORT_MODEL, type ModelCatalog } from "../models/catalog.js";
import { workshopAwait } from "./workshopEffect.js";

export type ResolveWorkshopModelInput = {
  sessionOverride?: string | null;
  settingsDefault?: string | null;
  profileDefault?: string | null;
  /** Host-owned catalog; used when nothing else is set. */
  catalog?: Pick<ModelCatalog, "peekDefault">;
};

/**
 * Effective Workshop chat model: session override → Settings default → profile fallback → the
 * model catalog's default.
 * Credentials stay on the shared Stageflow provider auth stack; this only picks a model id.
 */
export function resolveWorkshopModel(
  input: ResolveWorkshopModelInput = {},
): string {
  const session = normalizeModelId(input.sessionOverride);
  if (session) return session;
  const settings = normalizeModelId(input.settingsDefault);
  if (settings) return settings;
  const profile = normalizeModelId(input.profileDefault);
  if (profile) return profile;
  return input.catalog?.peekDefault() ?? LAST_RESORT_MODEL;
}

export function parseWorkshopModel(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Model selected when Workshop chat opens.
 * stageflow.yaml `model` wins; a saved Settings workshop model is used only
 * when the manifest has none.
 */
export function readWorkshopOpenModel(
  catalog: Pick<ModelCatalog, "defaultModel">,
): Promise<string> {
  return workshopAwait(() => catalog.defaultModel());
}

function normalizeModelId(value: string | null | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}
