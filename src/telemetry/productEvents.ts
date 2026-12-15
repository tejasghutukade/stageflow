import type { RunStore, RunTerminalEvent } from "../runstore/port.js";
import { getHostTelemetry } from "./emitter.js";
import {
  durationBucket,
  isCoarseErrorCode,
  providerKind,
  stageCountBucket,
  type TelemetryRunStatus,
} from "./registry.js";
import { isTelemetryOrigin } from "./client.js";
import type { OwnerScope } from "../owner/ownerScope.js";

export function emitProviderConnected(providerId: string): void {
  try {
    getHostTelemetry().emit("provider_connected", {
      provider_kind: providerKind(providerId),
    });
  } catch {
    // Telemetry never changes provider login.
  }
}

export function noteRunTerminal(store: RunStore, event: RunTerminalEvent): void {
  void emitRunTerminal(store, event.owner, event);
}

async function emitRunTerminal(store: RunStore, owner: OwnerScope, event: RunTerminalEvent): Promise<void> {
  try {
    const origin = await store.readRunOrigin(owner, event.runId);
    if (!isTelemetryOrigin(origin)) return;
    const meta = await store.readRunMeta(owner, event.runId);
    const failureReasons =
      event.status === "failed"
        ? await failureReasonsForRun(store, owner, event.runId, meta.pipeline_dag?.stage_ids ?? [])
        : [];
    noteTerminalRunForTelemetry({
      status: event.status,
      origin,
      createdAt: meta.created_at,
      finishedAt: event.finishedAt,
      stageCount: meta.pipeline_dag?.nodes.length ?? 0,
      failureReasons,
    });
  } catch {
    // Telemetry never changes run status.
  }
}

async function failureReasonsForRun(
  store: RunStore,
  owner: OwnerScope,
  runId: string,
  stageIds: readonly string[],
): Promise<string[]> {
  let ids = stageIds;
  if (ids.length === 0) {
    const detail = await store.readRun(owner, runId);
    ids = detail.stages.map((stage) => stage.stage_id);
  }
  const collected: Array<{ at: string; reason: string }> = [];
  for (const stageId of ids) {
    const events = await store.listStageEvents(owner, runId, stageId);
    for (const entry of events) {
      if (entry.event === "failed" && typeof entry.reason === "string") {
        collected.push({ at: entry.at ?? "", reason: entry.reason });
      }
    }
  }
  collected.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  return collected.map((entry) => entry.reason);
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
