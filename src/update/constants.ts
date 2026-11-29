export const UPDATE_CHECK_ENV = "STAGEFLOW_UPDATE_CHECK";
export const UPDATE_NPM_REGISTRY_ENV = "STAGEFLOW_NPM_REGISTRY";

export const UPDATE_CACHE_FILE = "update-cache.json";
export const UPDATE_SKIP_FILE = "update-skip.json";

export const GITHUB_REPO = "tejasghutukade/stageflow";
export const DOCKER_IMAGE = "ghcr.io/tejasghutukade/stageflow";
export const DOCKER_IMAGE_REPO = "tejasghutukade/stageflow";

export const UPDATE_FETCH_TIMEOUT_MS = 5_000;
export const UPDATE_FIRST_CHECK_DELAY_MS = 60_000;
export const UPDATE_CHECK_INTERVAL_MS = 12 * 60 * 60 * 1000;
export const UPDATE_CHECK_JITTER_MS = 30 * 60 * 1000;
export const UPDATE_MANUAL_CHECK_COOLDOWN_MS = 60_000;

export const UPDATE_FETCH_USER_AGENT = "StageflowUpdateCheck/1";

export const UPDATE_CHECK_ERROR_CODES = [
  "update_check_failed",
  "update_registry_timeout",
  "update_registry_error",
  "update_check_rate_limited",
] as const;

export type UpdateCheckErrorCode = (typeof UPDATE_CHECK_ERROR_CODES)[number];

export const CHECKS_DISABLED_REASONS = [
  "env",
  "setting",
  "ci",
  "managed",
  "source",
] as const;

export type ChecksDisabledReason = (typeof CHECKS_DISABLED_REASONS)[number];

export const UPDATE_PACKAGE_ALLOWANCE_BYTES = 200 * 1024 * 1024;
export const UPDATE_DISK_MULTIPLIER = 2;
export const UPDATE_PREFLIGHT_TRIGGER_WINDOW_MS = 15 * 60 * 1000;

export const UPDATE_DRAIN_DEADLINE_ENV = "STAGEFLOW_UPDATE_DRAIN_MS";
export const DEFAULT_UPDATE_DRAIN_MS = 30 * 60 * 1000;
export const UPDATE_DRAIN_POLL_MS = 25;
export const UPDATE_LOCK_FILE = "update.lock";
export const UPDATES_DIR = "updates";
export const UPDATE_JOURNAL_FILE = "journal.json";
export const UPDATE_DIRS_TO_KEEP = 3;

export function updateDrainDeadlineMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[UPDATE_DRAIN_DEADLINE_ENV];
  if (raw === undefined || raw.trim() === "") return DEFAULT_UPDATE_DRAIN_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_UPDATE_DRAIN_MS;
  return parsed;
}