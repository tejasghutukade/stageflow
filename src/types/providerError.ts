/** The closed set of provider failure classes (`docs/providers.md`, Provider errors). */
export const PROVIDER_ERROR_CLASSES = [
  "network_reset",
  "network_timeout",
  "dns",
  "tls",
  "auth",
  "rate_limit",
  "model_not_found",
  "quota_or_budget",
  "provider_5xx",
  "bad_request",
  "stream_interrupted",
  "unknown",
] as const;

export type ProviderErrorClass = (typeof PROVIDER_ERROR_CLASSES)[number];

/** Why a model turn failed. Codes and ids only: never a prompt, a response body or a header. */
export type ProviderErrorDetail = {
  class: ProviderErrorClass;
  status?: number;
  code?: string;
  cause_codes?: string[];
  request_id?: string;
  provider: string;
  model: string;
  retries_used?: number;
  zero_usage: boolean;
};

/** `rate_limit · HTTP 429 · rate_limit_exceeded · 3 retries` */
export function providerErrorSummary(error: ProviderErrorDetail): string {
  return [
    error.class,
    ...(error.status !== undefined ? [`HTTP ${error.status}`] : []),
    ...(error.code !== undefined ? [error.code] : []),
    ...(error.retries_used !== undefined
      ? [`${error.retries_used} ${error.retries_used === 1 ? "retry" : "retries"}`]
      : []),
  ].join(" · ");
}
