import { getHostTelemetry } from "./emitter.js";
import {
  durationBucket,
  isCoarseErrorCode,
  providerKind,
  stageCountBucket,
  type TelemetryRunStatus,
} from "./registry.js";
import { isTelemetryOrigin } from "./client.js";

export function emitProviderConnected(providerId: string): void {
  try {
    getHostTelemetry().emit("provider_connected", {
      provider_kind: providerKind(providerId),
    });
  } catch {
    // Telemetry never changes provider login.
  }
}

export function noteTerminalRunForTelemetry(input: {
  status: TelemetryRunStatus;
  origin: string | null;
  createdAt: string;
  finishedAt: string;
  stageCount: number;
  failureReasons: readonly string[];
}): void {
  try {
    if (!isTelemetryOrigin(input.origin)) return;
    const started = Date.parse(input.createdAt);
    const finished = Date.parse(input.finishedAt);
    const durationMs =
      Number.isFinite(started) && Number.isFinite(finished)
        ? Math.max(0, finished - started)
        : 0;
    const errorCode =
      input.status === "failed" ? coarseFailureCode(input.failureReasons) : undefined;
    getHostTelemetry().emit("run_finished", {
      status: input.status,
      duration_bucket: durationBucket(durationMs),
      stage_count_bucket: stageCountBucket(input.stageCount),
      origin: input.origin,
      ...(errorCode !== undefined ? { error_code: errorCode } : {}),
    });
  } catch {
    // Telemetry never changes run status.
  }
}

function coarseFailureCode(reasons: readonly string[]) {
  for (const reason of reasons) {
    if (isCoarseErrorCode(reason)) return reason;
  }
  return undefined;
}
