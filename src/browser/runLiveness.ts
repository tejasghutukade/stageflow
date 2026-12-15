import type { RunStore } from "../runstore/port.js";
import type { RunLiveness } from "./profileLock.js";

/**
 * A run is live while it can still use its browser: not yet terminal. Runs
 * waiting at a gate keep status "running", so they stay live.
 */
export function createRunLiveness(source: Pick<RunStore, "readRunOwnerAllOwners" | "readRunMeta">): RunLiveness {
  return async (runId) => {
    const cli = cliRunLive(runId);
    if (cli !== undefined) return cli;
    try {
      const owner = await source.readRunOwnerAllOwners(runId);
      if (owner === undefined) return false;
      const status = (await source.readRunMeta(owner, runId)).status;
      return (
        status === undefined ||
        status === "created" ||
        status === "queued" ||
        status === "running"
      );
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
      if (/not found/i.test(String((err as Error)?.message))) return false;
      throw err;
    }
  };
}

/** `cli-<pid>-...` runs are live while that process is; undefined for other run ids. */
export function cliRunLive(runId: string): boolean | undefined {
  const match = /^cli-(\d+)-/.exec(runId);
  return match === null ? undefined : pidAlive(Number(match[1]));
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}
