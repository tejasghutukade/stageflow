export const DEFAULT_OPENROUTER_MAX_TOKENS = 32_768;
export const OPENROUTER_MAX_TOKENS_ENV = "STAGEFLOW_OPENROUTER_MAX_TOKENS";

export function isOpenRouterModel(model: { provider?: string; baseUrl?: string } | undefined): boolean {
  return model?.provider === "openrouter" || (typeof model?.baseUrl === "string" && model.baseUrl.includes("openrouter.ai"));
}

/** `undefined` leaves the default; `0` disables capping. Other values must be a positive integer. */
export function parseOpenRouterMaxTokens(raw: string | undefined): number {
  if (raw === undefined) return DEFAULT_OPENROUTER_MAX_TOKENS;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n < 0 || String(n) !== raw.trim()) {
    throw new Error(`Invalid value for ${OPENROUTER_MAX_TOKENS_ENV}: ${JSON.stringify(raw)}`);
  }
  return n;
}

export function openRouterMaxTokensFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  return parseOpenRouterMaxTokens(env[OPENROUTER_MAX_TOKENS_ENV]);
}

type CapModel = { provider?: string; baseUrl?: string; maxTokens: number };

/**
 * Cap an OpenRouter model's `maxTokens` on the session object Pi holds. Pi fills the request from
 * `model.maxTokens` and uses the same field to decide whether a length stop is recoverable, so the
 * cap has to live on the model, not only on the payload. A lower catalog or `modelOverrides` value
 * already on the object wins (`Math.min`). `cap` `0` leaves the model unchanged.
 */
export function capOpenRouterOutput<T extends CapModel>(model: T, cap: number): T {
  if (cap === 0 || !isOpenRouterModel(model)) return model;
  const maxTokens = Math.min(model.maxTokens, cap);
  return maxTokens === model.maxTokens ? model : { ...model, maxTokens };
}

/** Pi applies `providers.<id>.modelOverrides[modelId].maxTokens` onto the model before Stageflow sees it. */
export function openRouterOverrideMaxTokens(
  // Depends on Pi's private ModelRuntime.config; see the call in sessionStep.ts.
  runtime: { config?: { getProvider?: (id: string) => { modelOverrides?: Record<string, { maxTokens?: number }> } | undefined } },
  model: { provider?: string; id?: string },
): number | undefined {
  if (typeof model.provider !== "string" || typeof model.id !== "string") return undefined;
  const value = runtime.config?.getProvider?.(model.provider)?.modelOverrides?.[model.id]?.maxTokens;
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}
