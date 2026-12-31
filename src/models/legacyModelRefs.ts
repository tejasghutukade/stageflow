/** Pi 1.0.3 renamed this provider to `azure`. auth.json, models.json, YAML and paused runs may still name the old id. */
export const LEGACY_AZURE_PROVIDER = "azure-openai-responses";
export const AZURE_PROVIDER = "azure";

/** The ref to look up: an old Azure ref becomes an `azure/` ref unless the runtime still has the old provider. */
export function currentModelRef(modelRef: string, hasProvider: (providerId: string) => boolean): string {
  const prefix = `${LEGACY_AZURE_PROVIDER}/`;
  if (!modelRef.startsWith(prefix) || hasProvider(LEGACY_AZURE_PROVIDER)) return modelRef;
  return `${AZURE_PROVIDER}/${modelRef.slice(prefix.length)}`;
}
