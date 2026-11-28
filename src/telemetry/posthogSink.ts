import { TELEMETRY_SEND_TIMEOUT_MS } from "./emitter.js";
import type { TelemetryEventRecord, TelemetrySink } from "./sink.js";

export const POSTHOG_TELEMETRY_CONFIG = {
  endpoint: "https://eu.i.posthog.com/batch/",
  apiKey: "phc_PLACEHOLDER_REPLACE_WHEN_PROJECT_EXISTS",
} as const;

export const STAGEFLOW_TELEMETRY_ENDPOINT_ENV = "STAGEFLOW_TELEMETRY_ENDPOINT";
export const STAGEFLOW_TELEMETRY_KEY_ENV = "STAGEFLOW_TELEMETRY_KEY";

function resolvedEndpoint(env: NodeJS.ProcessEnv): string {
  const override = env[STAGEFLOW_TELEMETRY_ENDPOINT_ENV]?.trim();
  return override || POSTHOG_TELEMETRY_CONFIG.endpoint;
}

function resolvedApiKey(env: NodeJS.ProcessEnv): string {
  const override = env[STAGEFLOW_TELEMETRY_KEY_ENV]?.trim();
  return override || POSTHOG_TELEMETRY_CONFIG.apiKey;
}

export function isPlaceholderTelemetryKey(key: string): boolean {
  const trimmed = key.trim();
  if (!trimmed) return true;
  if (trimmed === POSTHOG_TELEMETRY_CONFIG.apiKey) return true;
  if (/placeholder/i.test(trimmed)) return true;
  return false;
}

function mergeAbortSignals(outer: AbortSignal, timeoutMs: number): AbortSignal {
  if (typeof AbortSignal.timeout === "function" && typeof AbortSignal.any === "function") {
    return AbortSignal.any([outer, AbortSignal.timeout(timeoutMs)]);
  }
  const controller = new AbortController();
  const onOuter = () => controller.abort();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  if (outer.aborted) {
    clearTimeout(timer);
    controller.abort();
    return controller.signal;
  }
  outer.addEventListener("abort", onOuter, { once: true });
  controller.signal.addEventListener(
    "abort",
    () => {
      clearTimeout(timer);
      outer.removeEventListener("abort", onOuter);
    },
    { once: true },
  );
  return controller.signal;
}

export function createPostHogTelemetrySink(options: {
  getInstallId: () => string;
  env?: NodeJS.ProcessEnv;
}): TelemetrySink {
  const env = options.env ?? process.env;

  return {
    async send(events, signal) {
      if (signal.aborted) throw new Error("telemetry send aborted");
      if (events.length === 0) return;
      const apiKey = resolvedApiKey(env);
      if (isPlaceholderTelemetryKey(apiKey)) return;

      const distinctId = options.getInstallId();
      const batch = events.map((event) => ({
        event: event.name,
        properties: {
          ...event.properties,
          $ip: null,
          $process_person_profile: false,
        },
        timestamp: new Date().toISOString(),
        distinct_id: distinctId,
      }));

      const combined = mergeAbortSignals(signal, TELEMETRY_SEND_TIMEOUT_MS);
      const response = await fetch(resolvedEndpoint(env), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ api_key: apiKey, batch }),
        signal: combined,
      });
      if (!response.ok) throw new Error("telemetry posthog response not ok");
    },
  };
}