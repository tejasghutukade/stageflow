import type { UpdateJournal, UpdateLastOutcome } from "./journal.js";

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

export function manualRollbackCommands(fromVersion: string, backupPath: string | null): string[] {
  const restore =
    backupPath !== null && backupPath.trim() !== ""
      ? `sf restore ${backupPath}`
      : "sf restore <backup>";
  return [`npm install -g stageflow@${fromVersion}`, restore];
}

export function recoveryInstructionsForRolledBack(options: {
  step: string;
  code: string | null;
  fromVersion: string;
  backupPath: string | null;
}): string {
  const code = options.code ?? "unknown";
  const backup =
    options.backupPath !== null && options.backupPath.trim() !== ""
      ? ` Data was restored from ${options.backupPath}.`
      : "";
  return `The update failed at ${options.step} (${code}) and was rolled back to ${options.fromVersion}.${backup}`;
}

export function recoveryInstructionsForFailedManual(options: {
  fromVersion: string;
  backupPath: string | null;
  failedStep: string;
  failedCode: string | null;
}): string {
  const code = options.failedCode ?? "unknown";
  const commands = manualRollbackCommands(options.fromVersion, options.backupPath).join("\n");
  return `Rollback failed after ${options.failedStep} (${code}). Run these commands:\n${commands}`;
}

export function outcomeRecoveryView(journal: UpdateJournal | null): {
  step: string;
  fromVersion: string;
  toVersion: string;
  backupPath: string | null;
  recoveryInstructions: string;
  failedAt?: UpdateLastOutcome["failedAt"];
} | null {
  if (!journal?.outcome) return null;
  if (journal.outcome.status === "rolled_back") {
    return {
      step: journal.outcome.step,
      fromVersion: journal.fromVersion,
      toVersion: journal.toVersion,
      backupPath: journal.backupPath,
      recoveryInstructions: recoveryInstructionsForRolledBack({
        step: journal.outcome.step,
        code: journal.outcome.code,
        fromVersion: journal.fromVersion,
        backupPath: journal.backupPath,
      }),
    };
  }
  if (journal.outcome.status === "failed_manual") {
    const failedStep = journal.outcome.failedAt?.step ?? journal.outcome.step;
    const failedCode = journal.outcome.failedAt?.code ?? journal.outcome.code;
    return {
      step: failedStep,
      fromVersion: journal.fromVersion,
      toVersion: journal.toVersion,
      backupPath: journal.backupPath,
      recoveryInstructions: recoveryInstructionsForFailedManual({
        fromVersion: journal.fromVersion,
        backupPath: journal.backupPath,
        failedStep,
        failedCode,
      }),
      ...(journal.outcome.failedAt ? { failedAt: journal.outcome.failedAt } : {}),
    };
  }
  return null;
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