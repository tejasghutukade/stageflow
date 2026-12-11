import { mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import type { CheckoutSnapshot } from "./completionCheckRunner.js";
import { attemptWorkspaceDir } from "../runstore/workspaceLayout.js";
import { stageDir } from "../runstore/paths.js";

const BASELINE_FILENAME = "completion-checkout-before.json";
const STAGE_BASELINE_FILENAME = "completion-checkout-baseline.json";

export type StageCheckoutBaseline = {
  snapshot: CheckoutSnapshot;
  /** The attempt that captured this baseline. */
  attempt: number;
};

function baselinePath(
  workspaceDir: string,
  stageId: string,
  attempt: number,
): string {
  return path.join(
    attemptWorkspaceDir(workspaceDir, stageId, attempt),
    BASELINE_FILENAME,
  );
}

function stageBaselinePath(workspaceDir: string, stageId: string): string {
  return path.join(stageDir(workspaceDir, stageId), STAGE_BASELINE_FILENAME);
}

function parseSnapshot(value: unknown): CheckoutSnapshot | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const entries = (value as { entries?: unknown }).entries;
  if (!Array.isArray(entries)) return undefined;
  if (!entries.every((entry) =>
    entry !== null &&
    typeof entry === "object" &&
    typeof (entry as { path?: unknown }).path === "string" &&
    typeof (entry as { fingerprint?: unknown }).fingerprint === "string",
  )) {
    return undefined;
  }
  return {
    entries: entries.map((entry) => ({
      path: (entry as { path: string }).path,
      fingerprint: (entry as { fingerprint: string }).fingerprint,
    })),
  };
}

async function writeJsonAtomic(target: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(target), { recursive: true });
  const temporary = `${target}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value)}\n`, "utf8");
  await rename(temporary, target);
}

export async function readCompletionCheckoutBaseline(
  workspaceDir: string,
  stageId: string,
  attempt: number,
): Promise<CheckoutSnapshot | undefined> {
  try {
    const raw = await readFile(baselinePath(workspaceDir, stageId, attempt), "utf8");
    return parseSnapshot(JSON.parse(raw));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error("completion checkout baseline is unreadable");
  }
}

export async function writeCompletionCheckoutBaseline(
  workspaceDir: string,
  stageId: string,
  attempt: number,
  snapshot: CheckoutSnapshot,
): Promise<void> {
  await writeJsonAtomic(baselinePath(workspaceDir, stageId, attempt), snapshot);
}

export async function readStageCheckoutBaseline(
  workspaceDir: string,
  stageId: string,
): Promise<StageCheckoutBaseline | undefined> {
  try {
    const raw = JSON.parse(
      await readFile(stageBaselinePath(workspaceDir, stageId), "utf8"),
    ) as { attempt?: unknown };
    const snapshot = parseSnapshot(raw);
    if (
      snapshot === undefined ||
      typeof raw.attempt !== "number" ||
      !Number.isInteger(raw.attempt)
    ) {
      throw new Error("invalid");
    }
    return { snapshot, attempt: raw.attempt };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error("completion checkout baseline is unreadable");
  }
}

export async function writeStageCheckoutBaseline(
  workspaceDir: string,
  stageId: string,
  baseline: StageCheckoutBaseline,
): Promise<void> {
  await writeJsonAtomic(stageBaselinePath(workspaceDir, stageId), {
    entries: baseline.snapshot.entries,
    attempt: baseline.attempt,
  });
}

/** Runs stored before the stage-level file existed: the earliest attempt's own baseline. */
async function readEarliestAttemptBaseline(
  workspaceDir: string,
  stageId: string,
  beforeOrAt: number,
): Promise<StageCheckoutBaseline | undefined> {
  let names: string[];
  try {
    names = await readdir(path.join(stageDir(workspaceDir, stageId), "attempts"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  const attempts = names
    .map(Number)
    .filter((n) => Number.isInteger(n) && n >= 1 && n <= beforeOrAt)
    .sort((a, b) => a - b);
  for (const attempt of attempts) {
    const snapshot = await readCompletionCheckoutBaseline(workspaceDir, stageId, attempt);
    if (snapshot !== undefined) return { snapshot, attempt };
  }
  return undefined;
}

/**
 * The baseline a stage's attempts are judged against: captured by the first
 * attempt and kept across retries, resumes and repairs. A feedback-loop replay
 * launch (`replayLaunch`) is new work and starts from a fresh baseline.
 */
export async function resolveStageCheckoutBaseline(options: {
  workspaceDir: string;
  stageId: string;
  attempt: number;
  replayLaunch: boolean;
  capture: () => Promise<CheckoutSnapshot>;
}): Promise<StageCheckoutBaseline> {
  const { workspaceDir, stageId, attempt, replayLaunch, capture } = options;
  const own = await readCompletionCheckoutBaseline(workspaceDir, stageId, attempt);
  const stageLevel = await readStageCheckoutBaseline(workspaceDir, stageId);
  if (own !== undefined) {
    return stageLevel !== undefined && stageLevel.attempt <= attempt
      ? stageLevel
      : { snapshot: own, attempt };
  }
  const existing =
    stageLevel ??
    (await readEarliestAttemptBaseline(workspaceDir, stageId, attempt));
  let baseline: StageCheckoutBaseline;
  if (existing !== undefined && !(replayLaunch && existing.attempt < attempt)) {
    baseline = existing;
  } else {
    baseline = { snapshot: await capture(), attempt };
  }
  if (stageLevel === undefined || stageLevel.attempt !== baseline.attempt) {
    await writeStageCheckoutBaseline(workspaceDir, stageId, baseline);
  }
  await writeCompletionCheckoutBaseline(
    workspaceDir,
    stageId,
    attempt,
    baseline.snapshot,
  );
  return baseline;
}
