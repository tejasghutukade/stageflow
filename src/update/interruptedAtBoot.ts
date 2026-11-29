import { readFileSync, unlinkSync } from "node:fs";
import {
  readLatestUpdateJournal,
  readUpdateJournal,
  releaseUpdateLock,
  updateLockPath,
  writeUpdateJournal,
  type UpdateJournal,
} from "./journal.js";
import { isTerminalUpdateJournal } from "./journalTerminal.js";

export function isProcessAlive(pid: number | null): boolean {
  if (pid === null || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EPERM") return true;
    return false;
  }
}

function removeStaleUpdateLockIfNeeded(
  homeDir: string,
  updateId: string,
  isPidAlive: (pid: number | null) => boolean,
): void {
  const lockFile = updateLockPath(homeDir);
  try {
    const parsed = JSON.parse(readFileSync(lockFile, "utf8")) as { updateId?: string; pid?: number };
    if (isPidAlive(parsed.pid ?? null)) return;
    if (parsed.updateId === updateId) {
      releaseUpdateLock(homeDir, updateId);
    }
    unlinkSync(lockFile);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
  }
}

export function reconcileInterruptedUpdateAtBoot(
  homeDir: string,
  options?: {
    now?: () => number;
    isPidAlive?: (pid: number | null) => boolean;
  },
): UpdateJournal | null {
  const journal = readLatestUpdateJournal(homeDir);
  if (!journal) return null;
  if (isTerminalUpdateJournal(journal)) return journal;

  const isPidAlive = options?.isPidAlive ?? isProcessAlive;
  if (isPidAlive(journal.updaterPid)) return journal;

  const reachedStep = journal.step;
  const updatedAt = new Date((options?.now ?? Date.now)()).toISOString();
  const interrupted: UpdateJournal = {
    ...journal,
    step: "interrupted",
    launch: {
      argv: [...journal.launch.argv],
      cwd: journal.launch.cwd,
      mode: journal.launch.mode,
    },
    updatedAt,
    outcome: {
      status: "interrupted",
      code: "update_interrupted",
      step: reachedStep,
    },
  };
  writeUpdateJournal(homeDir, interrupted);
  removeStaleUpdateLockIfNeeded(homeDir, journal.updateId, isPidAlive);
  return readUpdateJournal(homeDir, journal.updateId);
}