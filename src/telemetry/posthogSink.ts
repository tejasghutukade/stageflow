import { TELEMETRY_SEND_TIMEOUT_MS } from "./emitter.js";
import type { TelemetryEventRecord, TelemetrySink } from "./sink.js";

/**
 * Stageflow's telemetry relay. It validates each event against the registry, adds the
 * PostHog project key from its own secret and forwards to PostHog Cloud (EU), so no key ships here.
 * Self-hosters can point the endpoint at their own relay or straight at PostHog with a key.
 */
export const TELEMETRY_DESTINATION = {
  endpoint: "https://telemetry.stage-flow.dev/batch",
} as const;

export const STAGEFLOW_TELEMETRY_ENDPOINT_ENV = "STAGEFLOW_TELEMETRY_ENDPOINT";
export const STAGEFLOW_TELEMETRY_KEY_ENV = "STAGEFLOW_TELEMETRY_KEY";

function resolvedEndpoint(env: NodeJS.ProcessEnv): string {
  const override = env[STAGEFLOW_TELEMETRY_ENDPOINT_ENV]?.trim();
  return override || TELEMETRY_DESTINATION.endpoint;
}

function resolvedApiKey(env: NodeJS.ProcessEnv): string | undefined {
  if (!env[STAGEFLOW_TELEMETRY_ENDPOINT_ENV]?.trim()) return undefined;
  const key = env[STAGEFLOW_TELEMETRY_KEY_ENV]?.trim();
  return key || undefined;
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
        body: JSON.stringify(apiKey ? { api_key: apiKey, batch } : { batch }),
        signal: combined,
      });
      if (!response.ok) throw new Error("telemetry posthog response not ok");
    },
  };
}
