import type { UpdateStatus } from "./updateTypes";

export function showUpdateRailItem(status: UpdateStatus | null | undefined): boolean {
  if (!status) return false;
  if (!status.checksEnabled) return false;
  if (status.skipped) return false;
  if (!status.available) return false;
  return true;
}

export function updateRailLabel(status: UpdateStatus): string {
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
  "A minor update migrates the run store forward. You can only undo it by restoring the backup.";

export function minorWarningVisible(kind: UpdateStatus["kind"]): boolean {
  return kind === "minor";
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