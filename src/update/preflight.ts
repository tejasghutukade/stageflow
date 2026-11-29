import { otherInstallProcesses } from "./processList.js";
import type { UpdateCapability } from "./types.js";
import type { UpdatePreflightOutcome, UpdatePreflightResult } from "./preflightTypes.js";
import {
  UPDATE_DISK_MULTIPLIER,
  UPDATE_PACKAGE_ALLOWANCE_BYTES,
  UPDATE_PREFLIGHT_TRIGGER_WINDOW_MS,
} from "./constants.js";

export type UpdatePreflightSignals = {
  activeStageCount: () => number;
  activeStages?: () => Array<{ runId: string; stageId: string }>;
  evalRunsBusy: () => boolean;
  agentTurnsInFlight: () => number;
  authorTurnsInFlight: () => number;
  updateInProgress: () => boolean;
  hitlGatesWaitingCount: () => Promise<number>;
  triggersDueSoonCount: () => Promise<number>;
  inboundChannelsOrPublicChat: () => Promise<boolean>;
};

export type UpdatePreflightReaders = {
  readFreeBytes: (homeDir: string) => Promise<number>;
  readDatabaseBytes: (homeDir: string) => number;
  readProcessList: () =>
    | { ok: true; processes: Array<{ pid: number; ppid: number; command: string }> }
    | { ok: false };
  hostPid?: number;
  installPaths?: readonly string[];
};

export type RunUpdatePreflightInput = {
  version: string;
  cachedLatest: string | null;
  capability: UpdateCapability;
  nodeOk: boolean;
  nodeUnsupportedReason: string | null;
  homeDir: string;
  signals: UpdatePreflightSignals;
  readers: UpdatePreflightReaders;
  now?: () => number;
};

export async function runUpdatePreflight(
  input: RunUpdatePreflightInput,
): Promise<UpdatePreflightOutcome> {
  if (input.cachedLatest === null || input.version !== input.cachedLatest) {
    return { status: 409, code: "update_version_mismatch" };
  }

  const estimatedBytes = input.readers.readDatabaseBytes(input.homeDir);
  const freeBytes = await input.readers.readFreeBytes(input.homeDir);
  const requiredBytes =
    estimatedBytes * UPDATE_DISK_MULTIPLIER + UPDATE_PACKAGE_ALLOWANCE_BYTES;

  const blockers: UpdatePreflightResult["blockers"] = [];
  const warnings: UpdatePreflightResult["warnings"] = [];

  const stageCount = input.signals.activeStageCount();
  if (stageCount > 0) {
    const stages = input.signals.activeStages?.() ?? [];
    blockers.push({
      code: "update_active_stages",
      count: stageCount,
      ...(stages.length > 0 ? { stages } : {}),
    });
  }

  if (input.signals.evalRunsBusy()) {
    blockers.push({ code: "update_eval_running" });
  }

  const agentTurns = input.signals.agentTurnsInFlight();
  if (agentTurns > 0) {
    blockers.push({ code: "update_agent_turns", count: agentTurns });
  }

  const authorTurns = input.signals.authorTurnsInFlight();
  if (authorTurns > 0) {
    blockers.push({ code: "update_author_turns", count: authorTurns });
  }

  if (input.signals.updateInProgress()) {
    blockers.push({ code: "update_in_progress" });
  }

  if (!input.nodeOk && input.nodeUnsupportedReason === "node_engine_unsupported") {
    blockers.push({ code: "node_engine_unsupported" });
  }

  if (input.capability.kind !== "auto") {
    const reason =
      input.capability.kind === "command" || input.capability.kind === "notify"
        ? input.capability.reason
        : "checks_disabled";
    blockers.push({ code: "update_not_allowed", reason });
  }

  if (freeBytes < requiredBytes) {
    blockers.push({
      code: "update_disk_low",
      freeBytes,
      requiredBytes,
      estimatedBytes,
    });
  }

  const installPaths = input.readers.installPaths ?? [];
  const hostPid = input.readers.hostPid ?? process.pid;
  if (installPaths.length > 0) {
    const listed = input.readers.readProcessList();
    if (!listed.ok) {
      warnings.push({ code: "update_process_list_unreadable" });
    } else {
      const others = otherInstallProcesses({
        installPaths,
        hostPid,
        processes: listed.processes,
      });
      if (others.length > 0) {
        blockers.push({ code: "update_other_processes", processes: others });
      }
    }
  }

  const gates = await input.signals.hitlGatesWaitingCount();
  if (gates > 0) {
    warnings.push({ code: "update_hitl_gates_waiting", count: gates });
  }

  const triggers = await input.signals.triggersDueSoonCount();
  if (triggers > 0) {
    warnings.push({
      code: "update_triggers_due_soon",
      count: triggers,
      withinMs: UPDATE_PREFLIGHT_TRIGGER_WINDOW_MS,
    });
  }

  if (await input.signals.inboundChannelsOrPublicChat()) {
    warnings.push({ code: "update_inbound_active" });
  }

  const body: UpdatePreflightResult = {
    version: input.version,
    ok: blockers.length === 0,
    blockers,
    warnings,
    backup: { estimatedBytes, freeBytes, requiredBytes },
  };
  return { status: 200, body };
}