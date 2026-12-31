import { TELEMETRY_ORIGINS, type TelemetryOrigin } from "./registry.js";

/** Sent by the CLI (`cli`) and the console (`console`) when they call the Host. Audit records keep it, unverified. */
export const STAGEFLOW_CLIENT_HEADER = "x-stageflow-client";
export const STAGEFLOW_CLI_CLIENT = "cli";

const ORIGINS = new Set<string>(TELEMETRY_ORIGINS);

export function isTelemetryOrigin(value: string | null | undefined): value is TelemetryOrigin {
  return value !== undefined && value !== null && ORIGINS.has(value);
}

/** HTTP starts are the console unless the CLI identified itself. Other header values are ignored. */
export function telemetryOriginFromClientHeader(
  value: string | string[] | undefined,
): TelemetryOrigin {
  const raw = Array.isArray(value) ? value[0] : value;
  return raw === STAGEFLOW_CLI_CLIENT ? "cli" : "ui";
}
