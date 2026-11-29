import type { UpdateApplyState, UpdatePreflightItem, UpdateStatus } from "./updateTypes";

const IN_PROGRESS_STEPS = new Set([
  "preparing",
  "draining",
  "backing_up",
  "handing_off",
  "installing",
  "verifying",
  "restarting",
  "health_check",
  "rolling_back",
]);

export function updateApplyInProgress(status: UpdateStatus | null | undefined): boolean {
  if (!status?.apply) return false;
  return IN_PROGRESS_STEPS.has(status.apply.step);
}

export function showUpdateRailItem(status: UpdateStatus | null | undefined): boolean {
  if (!status) return false;
  if (updateApplyInProgress(status)) return true;
  if (!status.checksEnabled) return false;
  if (status.skipped) return false;
  if (!status.available) return false;
  return true;
}

export function updateRailLabel(status: UpdateStatus): string {
  if (status.apply && IN_PROGRESS_STEPS.has(status.apply.step)) {
    return `Updating… ${applyStepLabel(status.apply.step)}`;
  }
  return `Update available · v${status.latest ?? ""}`;
}

const INSTALL_METHOD_LABELS: Record<string, string> = {
  "npm-global": "npm global",
  docker: "Docker",
  source: "Source checkout",
  npx: "npx",
  "project-local": "Project-local npm",
  "pnpm-global": "pnpm global",
  "yarn-global": "yarn global",
  "bun-global": "bun global",
  "version-manager-shim": "Version manager",
  managed: "Managed console",
  unknown: "Unknown",
};

export function installMethodLabel(method: string): string {
  return INSTALL_METHOD_LABELS[method] ?? method;
}

export function kindHeadline(kind: UpdateStatus["kind"]): string {
  if (kind === "patch") return "Patch update";
  if (kind === "minor") return "Minor update";
  if (kind === "major") return "Major update";
  return "Update";
}

export const MINOR_UPDATE_WARNING =
  "This update migrates the run store forward. You can only undo it by restoring the backup.";

export function minorWarningVisible(kind: UpdateStatus["kind"]): boolean {
  return kind === "minor" || kind === "major";
}

const CHECK_ERROR_LABELS: Record<string, string> = {
  update_check_failed: "Check failed",
  update_registry_timeout: "Registry timed out",
  update_registry_error: "Registry error",
  update_check_rate_limited: "Checked too recently — wait a minute and try again.",
};

export function lastCheckErrorLabel(code: string | null): string | null {
  if (!code) return null;
  return CHECK_ERROR_LABELS[code] ?? code;
}

export function formatCheckedAt(iso: string | null): string {
  if (!iso) return "Never";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "Unknown";
  return d.toLocaleString();
}

export function skipActionLabel(skipped: boolean): string {
  return skipped ? "Unskip" : "Skip this version";
}

export function checksDisabledHeadline(reason: string | null): string {
  if (reason === "setting") return "Update checks are off in Settings.";
  if (reason === "env") return "Update checks are disabled by an environment variable.";
  if (reason === "ci") return "Update checks are off in CI.";
  if (reason === "managed") return "Update checks are managed by the host platform.";
  if (reason === "source") return "Update checks are off for source checkouts.";
  return "Update checks are disabled.";
}

export function updateChecksToggleDisabled(status: UpdateStatus): boolean {
  const reason = status.checksDisabledReason;
  return reason === "env" || reason === "ci" || reason === "managed" || reason === "source";
}

export function updateChecksToggleNotice(status: UpdateStatus): string | null {
  if (status.checksDisabledReason === "env") {
    return "Update checks are locked off by STAGEFLOW_UPDATE_CHECK=0.";
  }
  if (status.checksDisabledReason === "ci") return "Update checks stay off in CI.";
  if (status.checksDisabledReason === "managed") return "The host platform controls versions.";
  if (status.checksDisabledReason === "source") return "Source checkouts do not prompt for updates by default.";
  return null;
}

export function applyStepLabel(step: UpdateApplyState["step"]): string {
  const labels: Record<UpdateApplyState["step"], string> = {
    preparing: "Preparing",
    draining: "Draining work",
    backing_up: "Backing up",
    handing_off: "Handing off",
    installing: "Installing",
    verifying: "Verifying",
    restarting: "Restarting",
    health_check: "Checking health",
    rolling_back: "Rolling back",
    succeeded: "Succeeded",
    rolled_back: "Rolled back",
    failed_manual: "Manual recovery needed",
    interrupted: "Interrupted",
    cancelled: "Cancelled",
    failed: "Failed",
  };
  return labels[step] ?? step;
}

export const APPLY_PROGRESS_STEPS: UpdateApplyState["step"][] = [
  "preparing",
  "draining",
  "backing_up",
  "handing_off",
  "installing",
  "verifying",
  "restarting",
  "health_check",
];

export function applyStepIndex(step: UpdateApplyState["step"]): number {
  const idx = APPLY_PROGRESS_STEPS.indexOf(step);
  return idx < 0 ? APPLY_PROGRESS_STEPS.length - 1 : idx;
}

export function drainWaitingCopy(apply: UpdateApplyState): string | null {
  if (apply.step !== "draining") return null;
  const n = apply.waitingOn?.activeStages;
  if (n === undefined) return "Waiting for active stages to finish.";
  if (n === 0) return "Waiting for work to finish.";
  return `Waiting on ${n} running stage${n === 1 ? "" : "s"}.`;
}

export function formatByteCount(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
}

export function preflightBlockerLabel(item: UpdatePreflightItem): string {
  switch (item.code) {
    case "update_active_stages": {
      const count = typeof item.count === "number" ? item.count : 0;
      return `${count} stage${count === 1 ? "" : "s"} still running`;
    }
    case "update_eval_running":
      return "An eval run is in progress";
    case "update_agent_turns": {
      const count = typeof item.count === "number" ? item.count : 0;
      return `${count} agent turn${count === 1 ? "" : "s"} in flight`;
    }
    case "update_author_turns": {
      const count = typeof item.count === "number" ? item.count : 0;
      return `${count} Workshop turn${count === 1 ? "" : "s"} in flight`;
    }
    case "update_in_progress":
      return "Another update is already in progress";
    case "node_engine_unsupported":
      return "This Host's Node.js is too old for the release";
    case "update_not_allowed":
      return "One-click update is not available for this install";
    case "update_disk_low":
      return "Not enough free disk space for backup and install";
    case "update_other_processes":
      return "Other processes are using this install";
    default:
      return item.code;
  }
}

export function preflightWarningLabel(item: UpdatePreflightItem): string {
  switch (item.code) {
    case "update_hitl_gates_waiting": {
      const count = typeof item.count === "number" ? item.count : 0;
      return `${count} run${count === 1 ? "" : "s"} at HITL gates (will resume after restart)`;
    }
    case "update_triggers_due_soon": {
      const count = typeof item.count === "number" ? item.count : 0;
      return `${count} scheduled trigger${count === 1 ? "" : "s"} due within 15 minutes`;
    }
    case "update_inbound_active":
      return "Inbound channels or public chat are active (offline during restart)";
    case "update_process_list_unreadable":
      return "Could not read the process list (other processes not checked)";
    default:
      return item.code;
  }
}

const APPLY_ERROR_LABELS: Record<string, string> = {
  update_not_allowed: "One-click update is not allowed for this install.",
  update_version_mismatch: "The target version no longer matches. Check again and confirm the latest version.",
  update_in_progress: "An update is already in progress.",
  update_preflight_failed: "Preflight reported blockers. Resolve them and try again.",
};

export function updateApplyErrorMessage(code: string, status: number): string {
  if (APPLY_ERROR_LABELS[code]) return APPLY_ERROR_LABELS[code];
  if (status === 403) return "You need full control to start an update.";
  if (status === 409) return "The update could not start because of a version or concurrency conflict.";
  if (status === 412) return "Preflight failed.";
  return code;
}

export function updateConfirmDisabled(preflight: { blockers: UpdatePreflightItem[] } | null): boolean {
  if (!preflight) return true;
  return preflight.blockers.length > 0;
}

export function updatePrimaryDisabled(status: UpdateStatus): boolean {
  if (updateApplyInProgress(status)) return true;
  if (!status.available || !status.latest) return true;
  if (status.capability.kind !== "auto") return true;
  if (!status.nodeOk) return true;
  return false;
}

export function showUpdateCancel(apply: UpdateApplyState | null): boolean {
  return apply?.step === "draining";
}

export function lastOutcomeHeadline(outcome: UpdateStatus["lastOutcome"]): string | null {
  if (!outcome) return null;
  if (outcome.status === "succeeded") {
    return `Updated to v${outcome.toVersion ?? "new version"}`;
  }
  if (outcome.status === "cancelled") {
    return outcome.code === "update_drain_timeout"
      ? "Update cancelled — drain timed out"
      : "Update cancelled";
  }
  if (outcome.status === "rolled_back") {
    return `Update rolled back at ${applyStepLabel(outcome.step as UpdateApplyState["step"])}`;
  }
  if (outcome.status === "failed_manual") return "Update failed — manual recovery required";
  if (outcome.status === "interrupted") return "Update interrupted";
  if (outcome.status === "failed") return "Update failed";
  return null;
}

export function releaseNotesUrl(status: UpdateStatus, version: string): string | null {
  const hit = status.releases.find((r) => r.version === version);
  return hit?.url ?? null;
}