import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import type { InstallMethod } from "./types.js";
import type { UpdateLaunchSpec } from "./launchSpec.js";
import { UPDATE_DIRS_TO_KEEP, UPDATE_JOURNAL_FILE, UPDATE_LOCK_FILE, UPDATES_DIR } from "./constants.js";
import { interruptedRecoveryView, outcomeRecoveryView } from "./recovery.js";
import { isInProgressUpdateJournal } from "./journalTerminal.js";

export type UpdateApplyStep =
  | "preparing"
  | "draining"
  | "backing_up"
  | "handing_off"
  | "installing"
  | "verifying"
  | "restarting"
  | "health_check"
  | "rolling_back"
  | "succeeded"
  | "rolled_back"
  | "failed_manual"
  | "interrupted"
  | "cancelled"
  | "failed";

export type UpdateJournalOutcome = {
  status:
    | "cancelled"
    | "failed"
    | "interrupted"
    | "succeeded"
    | "rolled_back"
    | "failed_manual";
  code: string | null;
  step: string;
  /** Original failure, kept when rollback itself fails (`failed_manual`). */
  failedAt?: {
    code: string;
    step: string;
    rollbackStep?: string;
  };
};

/** `rollback` reinstalls `fromVersion` and restores the backup. Omitted means a normal apply. */
export type UpdateJournalAction = "apply" | "rollback";

export type UpdateJournal = {
  updateId: string;
  fromVersion: string;
  toVersion: string;
  installMethod: InstallMethod;
  step: UpdateApplyStep;
  launch: UpdateLaunchSpec;
  /**
   * When false, install and verify still run, and a failed install still rolls back,
   * but the updater does not restart the Host or health-check it. Omitted means true.
   */
  restart?: boolean;
  action?: UpdateJournalAction;
  backupPath: string | null;
  globalPrefix: string | null;
  updaterPid: number | null;
  startedAt: string;
  updatedAt: string;
  outcome: UpdateJournalOutcome | null;
};

export type UpdateApplyState = {
  updateId: string;
  step: UpdateApplyStep;
  fromVersion: string;
  toVersion: string;
  installMethod: InstallMethod;
  backupPath: string | null;
  startedAt: string;
  updatedAt: string;
  waitingOn?: { activeStages: number };
};

export type UpdateLastOutcome = {
  updateId: string;
  status: UpdateJournalOutcome["status"];
  code: string | null;
  step: string;
  at: string;
  fromVersion?: string;
  toVersion?: string;
  backupPath?: string | null;
  recoveryInstructions?: string;
  failedAt?: {
    code: string;
    step: string;
    rollbackStep?: string;
  };
};

export type UpdateLockBody = {
  updateId: string;
  pid: number;
  startedAt: string;
};

const IN_PROGRESS: ReadonlySet<UpdateApplyStep> = new Set([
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

export function isJournalInProgress(journal: UpdateJournal): boolean {
  return journal.outcome === null && IN_PROGRESS.has(journal.step);
}

export function newUpdateId(): string {
  return `upd_${randomBytes(8).toString("hex")}`;
}

export function updatesRoot(homeDir: string): string {
  return path.join(homeDir, UPDATES_DIR);
}

export function updateDir(homeDir: string, updateId: string): string {
  return path.join(updatesRoot(homeDir), updateId);
}

export function updateJournalPath(homeDir: string, updateId: string): string {
  return path.join(updateDir(homeDir, updateId), UPDATE_JOURNAL_FILE);
}

export function updateLockPath(homeDir: string): string {
  return path.join(homeDir, UPDATE_LOCK_FILE);
}

export function updateLockExists(homeDir: string): boolean {
  return existsSync(updateLockPath(homeDir));
}

export function tryAcquireUpdateLock(homeDir: string, body: UpdateLockBody): boolean {
  mkdirSync(homeDir, { recursive: true });
  try {
    writeFileSync(updateLockPath(homeDir), `${JSON.stringify(body)}\n`, { flag: "wx", mode: 0o600 });
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw err;
  }
}

export function releaseUpdateLock(homeDir: string, updateId: string): void {
  const file = updateLockPath(homeDir);
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<UpdateLockBody>;
    if (parsed.updateId !== updateId) return;
    unlinkSync(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw err;
  }
}

export function writeUpdateJournal(homeDir: string, journal: UpdateJournal): void {
  const file = updateJournalPath(homeDir, journal.updateId);
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  const body: UpdateJournal = {
    updateId: journal.updateId,
    fromVersion: journal.fromVersion,
    toVersion: journal.toVersion,
    installMethod: journal.installMethod,
    step: journal.step,
    launch: {
      argv: [...journal.launch.argv],
      cwd: journal.launch.cwd,
      mode: journal.launch.mode,
      ...(typeof journal.launch.hostUrl === "string" && journal.launch.hostUrl !== ""
        ? { hostUrl: journal.launch.hostUrl }
        : {}),
    },
    ...(journal.restart === false ? { restart: false as const } : {}),
    ...(journal.action === "rollback" ? { action: "rollback" as const } : {}),
    backupPath: journal.backupPath,
    globalPrefix: journal.globalPrefix ?? null,
    updaterPid: journal.updaterPid,
    startedAt: journal.startedAt,
    updatedAt: journal.updatedAt,
    outcome: journal.outcome
      ? {
          status: journal.outcome.status,
          code: journal.outcome.code,
          step: journal.outcome.step,
          ...(journal.outcome.failedAt
            ? {
                failedAt: {
                  code: journal.outcome.failedAt.code,
                  step: journal.outcome.failedAt.step,
                  ...(journal.outcome.failedAt.rollbackStep
                    ? { rollbackStep: journal.outcome.failedAt.rollbackStep }
                    : {}),
                },
              }
            : {}),
        }
      : null,
  };
  try {
    writeFileSync(tmp, `${JSON.stringify(body)}\n`, { mode: 0o600 });
    renameSync(tmp, file);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      // the rename may have consumed the temp file
    }
    throw err;
  }
}

export function readUpdateJournal(homeDir: string, updateId: string): UpdateJournal | null {
  const file = updateJournalPath(homeDir, updateId);
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, "utf8")) as UpdateJournal;
  } catch {
    return null;
  }
}

export function listUpdateJournals(homeDir: string): UpdateJournal[] {
  const root = updatesRoot(homeDir);
  if (!existsSync(root)) return [];
  const journals: UpdateJournal[] = [];
  for (const name of readdirSync(root)) {
    const journal = readUpdateJournal(homeDir, name);
    if (!journal || typeof journal.updatedAt !== "string") continue;
    journals.push(journal);
  }
  journals.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0));
  return journals;
}

export function readLatestUpdateJournal(homeDir: string): UpdateJournal | null {
  return listUpdateJournals(homeDir)[0] ?? null;
}

/** A finished forward update whose backup sf update --rollback can restore. */
export function isRollbackSource(journal: UpdateJournal | null): boolean {
  return journal !== null && journal.outcome?.status === "succeeded" && journal.action !== "rollback" && journal.backupPath !== null;
}

export function pruneUpdateDirectories(homeDir: string, currentId: string, keep = UPDATE_DIRS_TO_KEEP): void {
  const root = updatesRoot(homeDir);
  if (!existsSync(root)) return;
  const dirs = readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => {
      const full = path.join(root, entry.name);
      let stamp = 0;
      try {
        stamp = statSync(full).mtimeMs;
      } catch {
        stamp = 0;
      }
      const journal = readUpdateJournal(homeDir, entry.name);
      const started = journal ? Date.parse(journal.startedAt) : NaN;
      if (Number.isFinite(started)) stamp = started;
      const rollbackSource = isRollbackSource(journal);
      return { name: entry.name, full, stamp, rollbackSource };
    })
    .sort((a, b) => b.stamp - a.stamp);
  const keepNames = new Set([
    ...dirs.filter((entry) => entry.rollbackSource).slice(0, keep).map((entry) => entry.name),
    ...dirs.filter((entry) => !entry.rollbackSource).slice(0, keep).map((entry) => entry.name),
  ]);
  keepNames.add(currentId);
  for (const entry of dirs) {
    if (keepNames.has(entry.name)) continue;
    rmSync(entry.full, { recursive: true, force: true });
  }
}

export function viewsFromJournal(journal: UpdateJournal | null): {
  apply: UpdateApplyState | null;
  lastOutcome: UpdateLastOutcome | null;
} {
  if (!journal) return { apply: null, lastOutcome: null };
  if (isInProgressUpdateJournal(journal)) {
    return {
      apply: {
        updateId: journal.updateId,
        step: journal.step,
        fromVersion: journal.fromVersion,
        toVersion: journal.toVersion,
        installMethod: journal.installMethod,
        backupPath: journal.backupPath,
        startedAt: journal.startedAt,
        updatedAt: journal.updatedAt,
      },
      lastOutcome: null,
    };
  }
  const interrupted = interruptedRecoveryView(journal);
  const outcomeRecovery = interrupted ? null : outcomeRecoveryView(journal);
  const recovery = interrupted ?? outcomeRecovery;
  const failedAt = outcomeRecovery?.failedAt;
  return {
    apply: null,
    lastOutcome: {
      updateId: journal.updateId,
      status: journal.outcome?.status ?? (
        journal.step === "cancelled" ? "cancelled" : journal.step === "succeeded" ? "succeeded" : "failed"
      ),
      code: journal.outcome?.code ?? null,
      step: journal.outcome?.step ?? journal.step,
      at: journal.updatedAt,
      ...(recovery
        ? {
            fromVersion: recovery.fromVersion,
            toVersion: recovery.toVersion,
            backupPath: recovery.backupPath,
            recoveryInstructions: recovery.recoveryInstructions,
          }
        : {}),
      ...(failedAt ? { failedAt } : {}),
    },
  };
}
