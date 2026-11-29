import type { UpdateJournal } from "./journal.js";

const POST_HANDOFF_STEPS = new Set([
  "installing",
  "verifying",
  "restarting",
  "health_check",
  "rolling_back",
]);

export function recoveryInstructionsForInterruptedStep(options: {
  reachedStep: string;
  fromVersion: string;
  toVersion: string;
  backupPath: string | null;
}): string {
  const { reachedStep, fromVersion, toVersion, backupPath } = options;
  const restore =
    backupPath !== null && backupPath.trim() !== ""
      ? `, then run \`sf restore ${backupPath}\``
      : "";
  if (POST_HANDOFF_STEPS.has(reachedStep)) {
    return `The install may be incomplete: run \`npm install -g stageflow@${toVersion}\`${restore} if the Host will not start. To return to the previous version, run \`npm install -g stageflow@${fromVersion}\`${restore}.`;
  }
  if (reachedStep === "backing_up") {
    const backupNote =
      backupPath !== null && backupPath.trim() !== ""
        ? ` A backup may exist at ${backupPath}.`
        : "";
    return `The update stopped during backup; the install was not changed.${backupNote} Start the Host normally or run \`sf update\` when ready.`;
  }
  if (reachedStep === "preparing" || reachedStep === "draining" || reachedStep === "handing_off") {
    return "The update stopped before install; the running version was not changed. Start the Host normally or run `sf update` when ready.";
  }
  return `The update stopped at step ${reachedStep}. If the Host will not start, run \`npm install -g stageflow@${toVersion}\`${restore}.`;
}

export function interruptedRecoveryView(journal: UpdateJournal | null): {
  step: string;
  fromVersion: string;
  toVersion: string;
  backupPath: string | null;
  recoveryInstructions: string;
} | null {
  if (!journal) return null;
  if (journal.outcome?.status !== "interrupted" && journal.step !== "interrupted") return null;
  const reachedStep = journal.outcome?.step ?? journal.step;
  return {
    step: reachedStep,
    fromVersion: journal.fromVersion,
    toVersion: journal.toVersion,
    backupPath: journal.backupPath,
    recoveryInstructions: recoveryInstructionsForInterruptedStep({
      reachedStep,
      fromVersion: journal.fromVersion,
      toVersion: journal.toVersion,
      backupPath: journal.backupPath,
    }),
  };
}