/** Pi 1.0.3 renamed this provider to `azure`. auth.json, models.json, YAML and paused runs may still name the old id. */
export const LEGACY_AZURE_PROVIDER = "azure-openai-responses";
export const AZURE_PROVIDER = "azure";

/** The ref to look up: an old Azure ref becomes an `azure/` ref unless the runtime still has the old provider. */
export function currentModelRef(modelRef: string, hasProvider: (providerId: string) => boolean): string {
  const prefix = `${LEGACY_AZURE_PROVIDER}/`;
  if (!modelRef.startsWith(prefix) || hasProvider(LEGACY_AZURE_PROVIDER)) return modelRef;
  return `${AZURE_PROVIDER}/${modelRef.slice(prefix.length)}`;
}

/**
 * Models Pi 0.99 listed for a provider and no longer does, where a gateway may list the same `provider/id` as an id of
 * its own. A saved ref to one meant the provider itself, not the gateway.
 */
const RETIRED_MODELS: Record<string, readonly string[]> = {
  anthropic: ["claude-sonnet-4-5", "claude-sonnet-4-5-20250929"],
  google: [
    "gemini-2.5-computer-use-preview-10-2025", "gemini-3.1-flash-lite-image", "gemini-3.1-flash-lite-preview",
    "gemini-3.1-flash-live-preview",
  ],
  meta: ["muse-spark-1.2-contributor", "muse-spark-1.3-contributor"],
  mistral: [
    "devstral-2512", "devstral-latest", "devstral-medium-2507", "devstral-medium-latest", "devstral-small-2505",
    "devstral-small-2507", "labs-devstral-small-2512", "mistral-large-2411", "mistral-medium-2505",
    "mistral-medium-2508", "mistral-medium-3.5", "mistral-nemo", "mistral-small-2506", "open-mistral-7b",
    "open-mistral-nemo", "open-mixtral-8x22b", "open-mixtral-8x7b", "pixtral-12b", "pixtral-large-latest", "zai-glm-5-2",
  ],
  openai: [
    "gpt-4", "gpt-4-turbo", "gpt-4.1-nano", "gpt-4o-2024-05-13", "gpt-5", "gpt-5-chat-latest", "gpt-5-mini",
    "gpt-5-nano", "gpt-5-pro", "gpt-5.2-chat-latest", "gpt-5.3-chat-latest", "gpt-5.3-codex-spark", "gpt-realtime-2.1",
    "o1", "o1-pro", "o3", "o3-mini", "o3-pro", "o4-mini",
  ],
  xiaomi: ["mimo-v2.5", "mimo-v2.5-pro", "mimo-v2.5-pro-ultraspeed"],
  zai: ["glm-4.7", "glm-5-turbo", "glm-5.2", "glm-5.2-highspeed", "glm-5.3-highspeed"],
};

/** `modelId` may end in a thinking level, as in `gpt-5-mini:high`. */
export function isRetiredModel(provider: string, modelId: string): boolean {
  const id = modelId.replace(/:(off|minimal|low|medium|high|xhigh|max)$/, "");
  return RETIRED_MODELS[provider]?.includes(id) ?? false;
}
