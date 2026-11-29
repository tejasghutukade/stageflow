import allowlist from "./allowlist.json";
import { MAX_BODY_BYTES, sanitizeBatch, type RelayAllowlist } from "./relay";

type RateLimiter = { limit(options: { key: string }): Promise<{ success: boolean }> };

export interface Env {
  POSTHOG_PROJECT_KEY?: string;
  POSTHOG_BATCH_URL?: string;
  RATE_LIMITER?: RateLimiter;
  UPSTREAM_TIMEOUT_MS?: string;
}

const DEFAULT_POSTHOG_BATCH_URL = "https://eu.i.posthog.com/batch/";
const DEFAULT_UPSTREAM_TIMEOUT_MS = 5_000;

function upstreamTimeoutMs(env: Env): number {
  const raw = env.UPSTREAM_TIMEOUT_MS?.trim();
  if (raw === undefined || raw === "") return DEFAULT_UPSTREAM_TIMEOUT_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_UPSTREAM_TIMEOUT_MS;
  return parsed;
}

function empty(status: number): Response {
  return new Response(null, { status });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname !== "/batch" && url.pathname !== "/batch/") return empty(404);
    if (request.method !== "POST") return empty(405);
    if (!env.POSTHOG_PROJECT_KEY) return empty(503);

    if (env.RATE_LIMITER) {
      const { success } = await env.RATE_LIMITER.limit({ key: request.headers.get("cf-connecting-ip") ?? "unknown" });
      if (!success) return empty(429);
    }

    if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) return empty(413);
    const text = await request.text();
    if (new TextEncoder().encode(text).length > MAX_BODY_BYTES) return empty(413);

    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return empty(400);
    }
    const batch = sanitizeBatch(body, allowlist as RelayAllowlist, Date.now());
    if (batch === null) return empty(400);
    if (batch.length === 0) return empty(204);

    try {
      const upstream = await fetch(env.POSTHOG_BATCH_URL ?? DEFAULT_POSTHOG_BATCH_URL, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ api_key: env.POSTHOG_PROJECT_KEY, batch }),
        signal: AbortSignal.timeout(upstreamTimeoutMs(env)),
      });
      return empty(upstream.ok ? 204 : 502);
    } catch {
      return empty(502);
    }
  },
};
